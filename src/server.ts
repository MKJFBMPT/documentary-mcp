import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { discoverAssetCandidates, type AssetProvider, type AssetMediaType } from "./asset-research";
import { AssetAcquisitionError, prepareCandidateMediaStream } from "./asset-acquisition";
import { evaluateAssetAcquisitionPreflight } from "./asset-acquisition-preflight.js";
import { getMaxAcquisitionBytes } from "./asset-acquisition-policy.js";
import {
  MAX_BATCH_CANDIDATES,
  validateBatchCandidateIds,
  isAssetAcquisitionBatchStale,
  summarizeAssetAcquisitionBatch,
  getAssetAcquisitionBatchStatus
} from "./asset-acquisition-batch.js";
import { evaluateAcquisitionRightsGate, hasRightsMetadataChanged, type AcquisitionGateFailure } from "./asset-rights-policy.js";
import { fetchWithRetry } from "./retry-fetch.js";

const SERVER_VERSION = "0.3.0";
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const UPLOAD_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

type JobStatus =
  | "queued"
  | "running"
  | "waiting_for_review"
  | "completed"
  | "failed"
  | "cancelled";

function textResult(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }]
  };
}

async function appendJobEvent(
  jobId: string,
  eventType: string,
  payload: Record<string, unknown> = {}
) {
  await env.DB.prepare(
    "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, ?, ?)"
  )
    .bind(jobId, eventType, JSON.stringify(payload))
    .run();
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function issueVoiceoverUploadLink(jobId: string) {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = new Date(Date.now() + UPLOAD_TOKEN_TTL_MS).toISOString();

  await env.DB.prepare(
    "INSERT INTO upload_tokens (token_hash, job_id, expires_at) VALUES (?, ?, ?)"
  )
    .bind(tokenHash, jobId, expiresAt)
    .run();

  return {
    uploadUrl: `${env.MCP_BASE_URL}/upload/${token}`,
    expiresAt,
    maxFileSizeBytes: MAX_UPLOAD_BYTES,
    note: "This one-time upload link expires in 24 hours."
  };
}

async function acquireSingleAssetCandidate(
  jobId: string,
  candidateId: string,
  intendedUse: "commercial_video" | "noncommercial_video"
) {
      const candidate = await env.DB.prepare(
        "SELECT id, job_id, provider, title, asset_type, source_page_url, media_url, creator, license_name, license_url, rights_statement, attribution_text, rights_status, review_status, width, height, mime_type, downloaded_object_key FROM asset_candidates WHERE id = ? AND job_id = ?"
      ).bind(candidateId, jobId).first<Record<string, unknown>>();
      if (!candidate) return textResult({ ok: false, error: "Candidate not found for this job." });

      const activeReview = await env.DB.prepare(
        "SELECT id, outcome, intended_use, evidence_url, evidence_summary, user_confirmation_note, user_confirmed, source_page_url_snapshot, license_name_snapshot, license_url_snapshot, rights_statement_snapshot, creator_snapshot, attribution_snapshot FROM asset_rights_reviews WHERE candidate_id = ? AND job_id = ? AND superseded_at IS NULL ORDER BY reviewed_at DESC LIMIT 1"
      ).bind(candidateId, jobId).first<Record<string, unknown>>();

      const attemptId = crypto.randomUUID();
      const now = new Date().toISOString();
      const attemptNumberRow = await env.DB.prepare(
        "SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next_attempt FROM asset_acquisitions WHERE candidate_id = ?"
      ).bind(candidateId).first<{ next_attempt: number }>();
      const attemptNumber = attemptNumberRow?.next_attempt ?? 1;
      const objectKey = `jobs/${jobId}/assets/${candidateId}/${attemptId}`;
      const mediaUrl = typeof candidate.media_url === "string" ? candidate.media_url : null;
      const reviewId = typeof activeReview?.id === "string" ? activeReview.id : null;

      const recordAttempt = async (status: "blocked" | "failed", code: string, message: string) => {
        await env.DB.prepare(
          "INSERT INTO asset_acquisitions (id, candidate_id, job_id, rights_review_id, attempt_number, intended_use, status, provider, media_url_snapshot, object_key, failure_code, failure_message, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          attemptId, candidateId, jobId, reviewId, attemptNumber, intendedUse, status,
          String(candidate.provider), mediaUrl, objectKey, code, message.slice(0, 500),
          now, new Date().toISOString()
        ).run();
        await env.DB.prepare(
          "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, ?, ?)"
        ).bind(jobId, status === "blocked" ? "asset_acquisition_blocked" : "asset_acquisition_failed", JSON.stringify({
          acquisitionId: attemptId, candidateId, status, failureCode: code
        })).run();
        return textResult({ ok: false, status, acquisitionId: attemptId, candidateId, failureCode: code, message });
      };

      const rightsGateFailure = evaluateAcquisitionRightsGate(
        candidate,
        activeReview,
        intendedUse
      );
      if (rightsGateFailure) {
        const gateMessages: Record<AcquisitionGateFailure, string> = {
          visual_review_not_approved: "Candidate must be visually approved before acquisition.",
          rights_not_verified: "A current, explicitly user-confirmed verified rights review is required.",
          intended_use_mismatch: "The active rights review does not authorize this intended use.",
          rights_review_stale: "Candidate rights metadata changed after the recorded review; review it again."
        };
        return recordAttempt("blocked", rightsGateFailure, gateMessages[rightsGateFailure]);
      }
      if (!mediaUrl) {
        return recordAttempt("blocked", "media_url_missing", "Candidate does not have a direct media URL.");
      }

      const existingAcquisition = await env.DB.prepare(
        "SELECT id, status, object_key, byte_count, content_type, r2_etag, updated_at FROM asset_acquisitions WHERE candidate_id = ? AND media_url_snapshot = ? AND rights_review_id = ? AND status IN ('requested','fetching','validating','stored') ORDER BY created_at DESC LIMIT 1"
      ).bind(candidateId, mediaUrl, reviewId).first<Record<string, unknown>>();
      if (existingAcquisition?.status === "stored" && typeof existingAcquisition.object_key === "string") {
        const existingObject = await env.ASSETS.head(existingAcquisition.object_key);
        if (
          existingObject &&
          existingObject.size === existingAcquisition.byte_count &&
          (existingObject.httpMetadata?.contentType ?? null) === existingAcquisition.content_type
        ) {
          return textResult({
            ok: true, alreadyStored: true, acquisitionId: existingAcquisition.id,
            candidateId, objectKey: existingAcquisition.object_key,
            sizeBytes: existingObject.size, contentType: existingObject.httpMetadata?.contentType ?? null,
            etag: existingObject.etag
          });
        }
        const recoveryAt = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE asset_acquisitions SET status = 'failed', failure_code = 'stored_object_missing_or_mismatch', failure_message = 'Previously stored object failed verification.', updated_at = ? WHERE id = ?"
          ).bind(recoveryAt, existingAcquisition.id),
          env.DB.prepare(
            "UPDATE asset_candidates SET downloaded_object_key = NULL, updated_at = ? WHERE id = ? AND downloaded_object_key = ?"
          ).bind(recoveryAt, candidateId, existingAcquisition.object_key)
        ]);
      } else if (existingAcquisition) {
        const previousUpdatedAt = Date.parse(String(existingAcquisition.updated_at ?? ""));
        const stale = Number.isFinite(previousUpdatedAt) && Date.now() - previousUpdatedAt > 5 * 60 * 1000;
        if (!stale) {
          return textResult({
            ok: false, status: "in_progress", acquisitionId: existingAcquisition.id,
            message: "An acquisition attempt for this candidate and rights review is already in progress."
          });
        }
        const recoveryAt = new Date().toISOString();
        await env.DB.prepare(
          "UPDATE asset_acquisitions SET status = 'failed', failure_code = 'stale_attempt_recovered', failure_message = 'Previous attempt did not complete; retry is now permitted.', finished_at = ?, updated_at = ? WHERE id = ? AND status IN ('requested','fetching','validating')"
        ).bind(recoveryAt, recoveryAt, existingAcquisition.id).run();
      }

      await env.DB.prepare(
        "INSERT INTO asset_acquisitions (id, candidate_id, job_id, rights_review_id, attempt_number, intended_use, status, provider, media_url_snapshot, object_key, started_at) VALUES (?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?)"
      ).bind(attemptId, candidateId, jobId, reviewId, attemptNumber, intendedUse, candidate.provider, mediaUrl, objectKey, now).run();
      await env.DB.prepare(
        "UPDATE asset_acquisitions SET status = 'fetching', updated_at = ? WHERE id = ?"
      ).bind(new Date().toISOString(), attemptId).run();
      await env.DB.prepare(
        "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, 'asset_acquisition_requested', ?)"
      ).bind(jobId, JSON.stringify({ acquisitionId: attemptId, candidateId, intendedUse })).run();

      let objectWritten = false;
      try {
        const maxBytes = getMaxAcquisitionBytes(candidate.asset_type);
        if (!maxBytes) {
          throw new AssetAcquisitionError("Unknown media type cannot be acquired.", "unsupported_media_type", true);
        }
        const prepared = await prepareCandidateMediaStream({
          provider: candidate.provider as "openverse" | "wikimedia_commons" | "library_of_congress",
          mediaUrl,
          assetType: candidate.asset_type as "image" | "video" | "unknown",
          declaredMimeType: typeof candidate.mime_type === "string" ? candidate.mime_type : null,
          maxBytes
        });
        await env.DB.prepare(
          "UPDATE asset_acquisitions SET status = 'validating', final_media_url = ?, content_type = ?, updated_at = ? WHERE id = ?"
        ).bind(prepared.finalUrl, prepared.contentType, new Date().toISOString(), attemptId).run();

        await env.ASSETS.put(objectKey, prepared.stream, {
          httpMetadata: { contentType: prepared.contentType },
          customMetadata: { jobId, candidateId, acquisitionId: attemptId, rightsReviewId: reviewId }
        });
        objectWritten = true;

        const storedObject = await env.ASSETS.head(objectKey);
        const actualBytes = prepared.getByteCount();
        if (!storedObject || storedObject.size !== actualBytes ||
            (storedObject.httpMetadata?.contentType ?? null) !== prepared.contentType) {
          throw new AssetAcquisitionError("R2 object failed post-upload metadata verification.", "r2_head_verification_failed", false);
        }

        const metadata = {
          candidateId, acquisitionId: attemptId, rightsReviewId: reviewId, intendedUse,
          provider: candidate.provider, sourcePageUrl: candidate.source_page_url,
          originalMediaUrl: mediaUrl, finalMediaUrl: prepared.finalUrl,
          rightsEvidenceUrl: activeReview.evidence_url,
          rightsEvidenceSummary: activeReview.evidence_summary,
          userConfirmationNote: activeReview.user_confirmation_note,
          creator: candidate.creator, licenseName: candidate.license_name,
          licenseUrl: candidate.license_url, rightsStatement: candidate.rights_statement,
          attributionText: candidate.attribution_text, width: candidate.width,
          height: candidate.height, contentType: prepared.contentType,
          sizeBytes: actualBytes, r2Etag: storedObject.etag
        };
        const finishedAt = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE asset_acquisitions SET status = 'stored', byte_count = ?, r2_etag = ?, finished_at = ?, updated_at = ? WHERE id = ?"
          ).bind(actualBytes, storedObject.etag, finishedAt, finishedAt, attemptId),
          env.DB.prepare(
            "UPDATE asset_candidates SET downloaded_object_key = ?, updated_at = ? WHERE id = ? AND job_id = ?"
          ).bind(objectKey, finishedAt, candidateId, jobId),
          env.DB.prepare(
            "INSERT INTO job_assets (id, job_id, asset_type, object_key, source_url, source_title, creator, license_name, license_url, rights_status, attribution, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?)"
          ).bind(
            crypto.randomUUID(), jobId, candidate.asset_type, objectKey,
            candidate.source_page_url, candidate.title, candidate.creator,
            candidate.license_name, candidate.license_url, candidate.attribution_text,
            JSON.stringify(metadata)
          ),
          env.DB.prepare(
            "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, 'asset_acquisition_completed', ?)"
          ).bind(jobId, JSON.stringify({
            acquisitionId: attemptId, candidateId, objectKey, sizeBytes: actualBytes,
            contentType: prepared.contentType, etag: storedObject.etag
          }))
        ]);

        return textResult({
          ok: true, status: "stored", acquisitionId: attemptId, candidateId,
          objectKey, sizeBytes: actualBytes, contentType: prepared.contentType,
          etag: storedObject.etag, sourcePageUrl: candidate.source_page_url
        });
      } catch (error) {
        const timedOut = error instanceof Error && /abort|timed out/i.test(error.message);
        const failure = error instanceof AssetAcquisitionError
          ? error
          : new AssetAcquisitionError(
              timedOut ? "Media source request timed out." : "Media acquisition failed during fetch, validation, or storage.",
              timedOut ? "upstream_timeout" : objectWritten ? "database_or_storage_verification_failed" : "acquisition_failed",
              false
            );
        if (!objectWritten) {
          try {
            const possibleObject = await env.ASSETS.head(objectKey);
            if (possibleObject) await env.ASSETS.delete(objectKey);
          } catch {
            // A later verification call can identify an object if cleanup is unavailable.
          }
        }
        const status = failure.blocked ? "blocked" : "failed";
        await env.DB.prepare(
          "UPDATE asset_acquisitions SET status = ?, failure_code = ?, failure_message = ?, finished_at = ?, updated_at = ? WHERE id = ?"
        ).bind(status, failure.code, failure.message.slice(0, 500), new Date().toISOString(), new Date().toISOString(), attemptId).run().catch(() => undefined);
        await env.DB.prepare(
          "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, ?, ?)"
        ).bind(jobId, status === "blocked" ? "asset_acquisition_blocked" : "asset_acquisition_failed", JSON.stringify({
          acquisitionId: attemptId, candidateId, failureCode: failure.code,
          objectWritten, reconciliationRequired: objectWritten
        })).run().catch(() => undefined);
        return textResult({
          ok: false, status, acquisitionId: attemptId, candidateId,
          failureCode: failure.code, message: failure.message,
          reconciliationRequired: objectWritten, objectKey: objectWritten ? objectKey : null
        });
      }
}

function createServer() {
  const server = new McpServer({
    name: "documentary-mcp",
    version: SERVER_VERSION
  });

  server.registerTool(
    "system_status",
    {
      description: "Check Documentary MCP health, version, D1 database and R2 storage bindings."
    },
    async () => {
      const db = await env.DB.prepare("SELECT 1 AS ok").first<{ ok: number }>();
      await env.ASSETS.list({ limit: 1 });
      return textResult({
        ok: db?.ok === 1,
        server: "documentary-mcp",
        version: SERVER_VERSION,
        database: db?.ok === 1 ? "connected" : "unavailable",
        storage: "connected",
        storageBucket: "documentary-mcp-assets"
      });
    }
  );

  server.registerTool(
    "create_documentary_job",
    {
      description:
        "Create a tracked documentary production job and return a one-time browser upload link for the voice-over audio. This tool creates the job and stores narration; use the asset research tools separately to search for source material.",
      inputSchema: {
        topic: z.string().min(3).max(240),
        aspectRatio: z.enum(["16:9", "9:16"]).optional(),
        targetDurationSeconds: z.number().int().min(30).max(7200).optional(),
        notes: z.string().max(4000).optional()
      }
    },
    async ({ topic, aspectRatio, targetDurationSeconds, notes }) => {
      const jobId = crypto.randomUUID();
      const input = {
        aspectRatio: aspectRatio ?? "16:9",
        targetDurationSeconds: targetDurationSeconds ?? null,
        notes: notes ?? ""
      };

      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO jobs (id, topic, status, phase, progress, input_json) VALUES (?, ?, 'queued', 'created', 0, ?)"
        ).bind(jobId, topic.trim(), JSON.stringify(input)),
        env.DB.prepare(
          "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, 'job_created', ?)"
        ).bind(jobId, JSON.stringify({ topic: topic.trim(), ...input }))
      ]);

      const upload = await issueVoiceoverUploadLink(jobId);
      return textResult({
        jobId,
        topic: topic.trim(),
        status: "queued",
        phase: "created",
        ...upload,
        nextStep: "Upload the narration audio using the uploadUrl, then call get_job_status."
      });
    }
  );

  server.registerTool(
    "create_voiceover_upload",
    {
      description: "Generate a fresh one-time voice-over upload link for an existing documentary job.",
      inputSchema: {
        jobId: z.string().uuid()
      }
    },
    async ({ jobId }) => {
      const job = await env.DB.prepare("SELECT id FROM jobs WHERE id = ?")
        .bind(jobId)
        .first<{ id: string }>();
      if (!job) return textResult({ ok: false, error: "Job not found", jobId });

      return textResult({
        jobId,
        ...(await issueVoiceoverUploadLink(jobId))
      });
    }
  );

  server.registerTool(
    "get_job_status",
    {
      description: "Get one documentary job, its narration upload state, and its latest event history.",
      inputSchema: {
        jobId: z.string().uuid()
      }
    },
    async ({ jobId }) => {
      const job = await env.DB.prepare(
        "SELECT id, topic, voiceover_key, status, phase, progress, error, input_json, result_json, created_at, updated_at FROM jobs WHERE id = ?"
      )
        .bind(jobId)
        .first<Record<string, unknown>>();

      if (!job) return textResult({ ok: false, error: "Job not found", jobId });

      const events = await env.DB.prepare(
        "SELECT event_type, payload_json, created_at FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT 15"
      )
        .bind(jobId)
        .all();

      return textResult({
        ...job,
        voiceoverUploaded: Boolean(job.voiceover_key),
        input: typeof job.input_json === "string" ? JSON.parse(job.input_json) : job.input_json,
        result: typeof job.result_json === "string" && job.result_json
          ? JSON.parse(job.result_json)
          : null,
        events: events.results
      });
    }
  );

  server.registerTool(
    "verify_job_storage",
    {
      description:
        "Independently verify that media objects recorded for a documentary job exist in R2. Returns object size, content type, ETag and upload metadata.",
      inputSchema: {
        jobId: z.string().uuid()
      }
    },
    async ({ jobId }) => {
      const job = await env.DB.prepare(
        "SELECT id, topic, voiceover_key, status, phase FROM jobs WHERE id = ?"
      )
        .bind(jobId)
        .first<{
          id: string;
          topic: string;
          voiceover_key: string | null;
          status: string;
          phase: string;
        }>();

      if (!job) return textResult({ ok: false, error: "Job not found", jobId });

      const assetResult = await env.DB.prepare(
        "SELECT id, asset_type, object_key, rights_status, created_at FROM job_assets WHERE job_id = ? ORDER BY created_at"
      )
        .bind(jobId)
        .all<{
          id: string;
          asset_type: string;
          object_key: string;
          rights_status: string;
          created_at: string;
        }>();

      const objectKeys = new Set<string>();
      if (job.voiceover_key) objectKeys.add(job.voiceover_key);
      for (const asset of assetResult.results) objectKeys.add(asset.object_key);

      const objects = await Promise.all(
        Array.from(objectKeys).map(async (objectKey) => {
          const object = await env.ASSETS.head(objectKey);
          return {
            objectKey,
            exists: Boolean(object),
            sizeBytes: object?.size ?? null,
            contentType: object?.httpMetadata?.contentType ?? null,
            etag: object?.etag ?? null,
            uploadedAt: object?.uploaded?.toISOString() ?? null,
            customMetadata: object?.customMetadata ?? {}
          };
        })
      );

      return textResult({
        ok: true,
        jobId,
        topic: job.topic,
        status: job.status,
        phase: job.phase,
        voiceoverUploaded: Boolean(job.voiceover_key),
        assetCount: assetResult.results.length,
        objectCount: objects.length,
        // An empty expected-object set is complete: there is nothing missing.
        allObjectsPresent: objects.every((object) => object.exists),
        objects,
        assets: assetResult.results.map((asset) => ({
          assetId: asset.id,
          assetType: asset.asset_type,
          objectKey: asset.object_key,
          rightsStatus: asset.rights_status,
          createdAt: asset.created_at
        }))
      });
    }
  );

  server.registerTool(
    "search_documentary_assets",
    {
      description:
        "Search Openverse, Wikimedia Commons and the Library of Congress for image/video candidates. Stores source and rights metadata in D1. Search only: no media is downloaded and no rights are automatically verified.",
      inputSchema: {
        jobId: z.string().uuid(),
        query: z.string().min(2).max(240),
        mediaType: z.enum(["image", "video", "both"]).optional(),
        providers: z.array(z.enum(["openverse", "wikimedia_commons", "library_of_congress"])).max(3).optional(),
        limitPerSource: z.number().int().min(1).max(5).optional()
      }
    },
    async ({ jobId, query, mediaType, providers, limitPerSource }) => {
      const job = await env.DB.prepare("SELECT id FROM jobs WHERE id = ?")
        .bind(jobId)
        .first<{ id: string }>();
      if (!job) return textResult({ ok: false, error: "Job not found", jobId });

      const selectedProviders = (providers ?? [
        "openverse",
        "wikimedia_commons",
        "library_of_congress"
      ]) as AssetProvider[];
      const selectedMediaType = (mediaType ?? "both") as AssetMediaType;
      const resultLimitPerSource = limitPerSource ?? 5;
      const researchRunId = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO asset_research_runs (id, job_id, query, media_type, providers_json, status) VALUES (?, ?, ?, ?, ?, 'running')"
      )
        .bind(researchRunId, jobId, query.trim(), selectedMediaType, JSON.stringify(selectedProviders))
        .run();

      const discovery = await discoverAssetCandidates({
        query: query.trim(),
        mediaType: selectedMediaType,
        providers: selectedProviders,
        limitPerSource: resultLimitPerSource
      });

      const rows: Array<{ id: string; candidate: (typeof discovery.candidates)[number] }> = [];
      const now = new Date().toISOString();
      for (const candidate of discovery.candidates) {
        const existing = await env.DB.prepare(
          "SELECT id, source_page_url, media_url, creator, license_name, license_url, rights_statement, attribution_text FROM asset_candidates WHERE job_id = ? AND provider = ? AND provider_asset_id = ?"
        )
          .bind(jobId, candidate.provider, candidate.providerAssetId)
          .first<Record<string, unknown>>();

        const mediaChanged = Boolean(existing) &&
          candidate.mediaUrl !== (existing?.media_url ?? null);
        const rightsChanged = hasRightsMetadataChanged(existing, {
          sourcePageUrl: candidate.sourcePageUrl,
          creator: candidate.creator,
          licenseName: candidate.licenseName,
          licenseUrl: candidate.licenseUrl,
          rightsStatement: candidate.rightsStatement,
          attributionText: candidate.attributionText
        });
        const id = String(existing?.id ?? crypto.randomUUID());

        const statements = [];
        if (rightsChanged) {
          statements.push(env.DB.prepare(
            "UPDATE asset_rights_reviews SET superseded_at = ? WHERE candidate_id = ? AND superseded_at IS NULL"
          ).bind(now, id));
        }
        if (rightsChanged || mediaChanged) {
          statements.push(env.DB.prepare(
            "UPDATE job_assets SET rights_status = 'pending' WHERE job_id = ? AND json_extract(metadata_json, '$.candidateId') = ?"
          ).bind(jobId, id));
        }
        statements.push(env.DB.prepare(
          "INSERT INTO asset_candidates (id, job_id, research_run_id, provider, provider_asset_id, title, description, asset_type, source_page_url, media_url, thumbnail_url, creator, source_date, license_name, license_url, rights_statement, attribution_text, rights_status, width, height, file_size_bytes, mime_type, duration_seconds, provider_metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, provider, provider_asset_id) DO UPDATE SET research_run_id = excluded.research_run_id, title = excluded.title, description = COALESCE(excluded.description, asset_candidates.description), asset_type = excluded.asset_type, source_page_url = excluded.source_page_url, media_url = excluded.media_url, thumbnail_url = COALESCE(excluded.thumbnail_url, asset_candidates.thumbnail_url), creator = COALESCE(excluded.creator, asset_candidates.creator), source_date = COALESCE(excluded.source_date, asset_candidates.source_date), license_name = COALESCE(excluded.license_name, asset_candidates.license_name), license_url = COALESCE(excluded.license_url, asset_candidates.license_url), rights_statement = COALESCE(excluded.rights_statement, asset_candidates.rights_statement), attribution_text = COALESCE(excluded.attribution_text, asset_candidates.attribution_text), rights_status = CASE WHEN ? = 1 THEN ? ELSE asset_candidates.rights_status END, rights_review_note = CASE WHEN ? = 1 THEN NULL ELSE asset_candidates.rights_review_note END, review_status = CASE WHEN ? = 1 THEN 'pending' ELSE asset_candidates.review_status END, review_note = CASE WHEN ? = 1 THEN NULL ELSE asset_candidates.review_note END, downloaded_object_key = CASE WHEN (? = 1 OR ? = 1) THEN NULL ELSE asset_candidates.downloaded_object_key END, width = COALESCE(excluded.width, asset_candidates.width), height = COALESCE(excluded.height, asset_candidates.height), file_size_bytes = COALESCE(excluded.file_size_bytes, asset_candidates.file_size_bytes), mime_type = COALESCE(excluded.mime_type, asset_candidates.mime_type), duration_seconds = COALESCE(excluded.duration_seconds, asset_candidates.duration_seconds), provider_metadata_json = excluded.provider_metadata_json, updated_at = excluded.updated_at"
        ).bind(
          id, jobId, researchRunId, candidate.provider, candidate.providerAssetId,
          candidate.title, candidate.description, candidate.assetType, candidate.sourcePageUrl,
          candidate.mediaUrl, candidate.thumbnailUrl, candidate.creator, candidate.sourceDate,
          candidate.licenseName, candidate.licenseUrl, candidate.rightsStatement,
          candidate.attributionText, candidate.rightsStatus, candidate.width, candidate.height,
          candidate.fileSizeBytes, candidate.mimeType, candidate.durationSeconds,
          JSON.stringify(candidate.providerMetadata),
          rightsChanged ? 1 : 0, candidate.rightsStatus,
          rightsChanged ? 1 : 0, mediaChanged ? 1 : 0, mediaChanged ? 1 : 0,
          rightsChanged ? 1 : 0, mediaChanged ? 1 : 0
        ));
        await env.DB.batch(statements);

        const persisted = await env.DB.prepare(
          "SELECT id FROM asset_candidates WHERE job_id = ? AND provider = ? AND provider_asset_id = ?"
        )
          .bind(jobId, candidate.provider, candidate.providerAssetId)
          .first<{ id: string }>();
        if (!persisted) throw new Error("Candidate upsert did not persist a row.");

        await env.DB.batch([
          env.DB.prepare(
            "INSERT OR IGNORE INTO asset_candidate_research_runs (candidate_id, research_run_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)"
          ).bind(persisted.id, researchRunId, now, now),
          env.DB.prepare(
            "UPDATE asset_candidate_research_runs SET last_seen_at = ? WHERE candidate_id = ? AND research_run_id = ?"
          ).bind(now, persisted.id, researchRunId)
        ]);
        rows.push({ id: persisted.id, candidate });
      }

      // Return the canonical persisted rows, not transient IDs generated for attempted inserts.
      const persistedResult = await env.DB.prepare(
        "SELECT id, provider, title, asset_type, creator, source_page_url, media_url, thumbnail_url, license_name, license_url, rights_statement, rights_status, review_status, width, height, mime_type FROM asset_candidates WHERE job_id = ? AND research_run_id = ? ORDER BY created_at DESC"
      )
        .bind(jobId, researchRunId)
        .all<Record<string, unknown>>();
      const providerValues = Object.values(discovery.providers);
      const attempted = providerValues.filter((item) => item.status !== "skipped");
      const successes = attempted.filter((item) => item.status === "success").length;
      const partials = attempted.filter((item) => item.status === "partial").length;
      const failures = attempted.filter((item) => item.status === "failed").length;
      const usableProviders = successes + partials;
      const runStatus = failures === 0 && partials === 0 ? "completed" :
        usableProviders > 0 ? "partial" : "failed";

      await env.DB.batch([
        env.DB.prepare(
          "UPDATE asset_research_runs SET provider_status_json = ?, status = ?, result_count = ?, error = ?, updated_at = ? WHERE id = ?"
        ).bind(
          JSON.stringify(discovery.providers),
          runStatus,
          rows.length,
          failures ? "One or more source providers failed; inspect provider status." : null,
          new Date().toISOString(),
          researchRunId
        ),
        env.DB.prepare(
          "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, 'asset_research_completed', ?)"
        ).bind(jobId, JSON.stringify({
          researchRunId,
          query: query.trim(),
          resultCount: rows.length,
          status: runStatus,
          providers: discovery.providers
        }))
      ]);

      return textResult({
        ok: runStatus !== "failed",
        researchRunId,
        jobId,
        query: query.trim(),
        status: runStatus,
        resultCount: rows.length,
        providers: discovery.providers,
        candidates: persistedResult.results.map((candidate) => ({
          candidateId: candidate.id,
          provider: candidate.provider,
          title: candidate.title,
          assetType: candidate.asset_type,
          creator: candidate.creator,
          sourcePageUrl: candidate.source_page_url,
          mediaUrl: candidate.media_url,
          thumbnailUrl: candidate.thumbnail_url,
          licenseName: candidate.license_name,
          licenseUrl: candidate.license_url,
          rightsStatement: candidate.rights_statement,
          rightsStatus: candidate.rights_status,
          reviewStatus: candidate.review_status,
          width: candidate.width,
          height: candidate.height,
          mimeType: candidate.mime_type
        }))
      });
    }
  );

  server.registerTool(
    "list_asset_candidates",
    {
      description: "List stored asset research candidates for one job, including source URLs, license metadata, rights status and visual review status.",
      inputSchema: {
        jobId: z.string().uuid(),
        reviewStatus: z.enum(["pending", "approved", "rejected"]).optional(),
        rightsStatus: z.enum(["pending", "verified", "restricted", "unknown"]).optional(),
        limit: z.number().int().min(1).max(50).optional()
      }
    },
    async ({ jobId, reviewStatus, rightsStatus, limit }) => {
      const conditions = ["job_id = ?"];
      const parameters: Array<string | number> = [jobId];
      if (reviewStatus) {
        conditions.push("review_status = ?");
        parameters.push(reviewStatus);
      }
      if (rightsStatus) {
        conditions.push("rights_status = ?");
        parameters.push(rightsStatus);
      }
      parameters.push(limit ?? 25);

      const result = await env.DB.prepare(
        "SELECT id, research_run_id, provider, provider_asset_id, title, description, asset_type, source_page_url, media_url, thumbnail_url, creator, source_date, license_name, license_url, rights_statement, attribution_text, rights_status, rights_review_note, review_status, review_note, width, height, file_size_bytes, mime_type, duration_seconds, downloaded_object_key, created_at, (SELECT id FROM asset_rights_reviews rr WHERE rr.candidate_id = asset_candidates.id AND rr.superseded_at IS NULL LIMIT 1) AS active_rights_review_id, (SELECT intended_use FROM asset_rights_reviews rr WHERE rr.candidate_id = asset_candidates.id AND rr.superseded_at IS NULL LIMIT 1) AS rights_intended_use, (SELECT evidence_url FROM asset_rights_reviews rr WHERE rr.candidate_id = asset_candidates.id AND rr.superseded_at IS NULL LIMIT 1) AS rights_evidence_url, (SELECT evidence_summary FROM asset_rights_reviews rr WHERE rr.candidate_id = asset_candidates.id AND rr.superseded_at IS NULL LIMIT 1) AS rights_evidence_summary, (SELECT reviewed_at FROM asset_rights_reviews rr WHERE rr.candidate_id = asset_candidates.id AND rr.superseded_at IS NULL LIMIT 1) AS rights_reviewed_at FROM asset_candidates WHERE " +
        conditions.join(" AND ") + " ORDER BY created_at DESC LIMIT ?"
      )
        .bind(...parameters)
        .all();

      return textResult({
        count: result.results.length,
        candidates: result.results
      });
    }
  );

  server.registerTool(
    "preflight_asset_acquisition",
    {
      description: "Read-only preflight for up to 20 candidates. Checks human visual/rights approval, intended use, provider URL allowlist, MIME and known size limits, and prior acquisition state. No provider media fetch or D1/R2 writes; R2 head() may be used only to verify an already-stored object. READY is not a guarantee: upstream MIME, signature and streaming size are checked again during acquisition.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateIds: z.array(z.string().uuid()).min(1).max(20).refine((ids) => validateBatchCandidateIds(ids).ok, "Candidate IDs must be unique and batch size must be valid."),
        intendedUse: z.enum(["commercial_video", "noncommercial_video"])
      }
    },
    async ({ jobId, candidateIds, intendedUse }) => {
      const job = await env.DB.prepare("SELECT id FROM jobs WHERE id = ?").bind(jobId).first<{id:string}>();
      if (!job) return textResult({
        ok:false, jobId, error:"Job not found.",
        summary:{requested:candidateIds.length,ready:0,blocked:candidateIds.length,alreadyStored:0},
        candidates:candidateIds.map(candidateId=>({candidateId,status:"BLOCKED",blockers:[{code:"job_not_found",message:"Job not found."}],warnings:[]}))
      });
      const placeholders=candidateIds.map(()=>"?").join(",");
      const rows=await env.DB.prepare(
        "SELECT c.id,c.provider,c.title,c.asset_type,c.media_url,c.mime_type,c.file_size_bytes,c.review_status,c.rights_status,c.source_page_url,c.creator,c.license_name,c.license_url,c.rights_statement,c.attribution_text,rr.id AS active_rights_review_id,rr.outcome AS active_review_outcome,rr.intended_use AS active_review_intended_use,rr.user_confirmed AS active_review_user_confirmed,rr.source_page_url_snapshot AS active_source_page_url_snapshot,rr.license_name_snapshot AS active_license_name_snapshot,rr.license_url_snapshot AS active_license_url_snapshot,rr.rights_statement_snapshot AS active_rights_statement_snapshot,rr.creator_snapshot AS active_creator_snapshot,rr.attribution_snapshot AS active_attribution_snapshot FROM asset_candidates c LEFT JOIN asset_rights_reviews rr ON rr.candidate_id=c.id AND rr.job_id=c.job_id AND rr.superseded_at IS NULL WHERE c.job_id=? AND c.id IN ("+placeholders+")"
      ).bind(jobId,...candidateIds).all<Record<string,unknown>>();
      const byId=new Map<string,Record<string,unknown>>(rows.results.map(row=>[String(row.id),row] as const));
      const candidates=await Promise.all(candidateIds.map(async candidateId=>{
        const row=byId.get(candidateId);
        if(!row)return {candidateId,status:"BLOCKED",blockers:[{code:"candidate_not_found",message:"Candidate not found for this job."}],warnings:[]};
        const activeReview=typeof row.active_rights_review_id==="string"?{
          id:row.active_rights_review_id,outcome:row.active_review_outcome,intended_use:row.active_review_intended_use,user_confirmed:row.active_review_user_confirmed,
          source_page_url_snapshot:row.active_source_page_url_snapshot,license_name_snapshot:row.active_license_name_snapshot,
          license_url_snapshot:row.active_license_url_snapshot,rights_statement_snapshot:row.active_rights_statement_snapshot,
          creator_snapshot:row.active_creator_snapshot,attribution_snapshot:row.active_attribution_snapshot
        }:null;
        const mediaUrl=typeof row.media_url==="string"?row.media_url:null;
        const reviewId=typeof row.active_rights_review_id==="string"?row.active_rights_review_id:null;
        const acquisition=await env.DB.prepare(
          "SELECT id,status,object_key,byte_count,content_type,updated_at,failure_code FROM asset_acquisitions WHERE candidate_id=? AND job_id=? AND media_url_snapshot IS ? AND rights_review_id IS ? ORDER BY CASE WHEN status IN ('requested','fetching','validating','stored') THEN 0 ELSE 1 END, created_at DESC LIMIT 1"
        ).bind(candidateId,jobId,mediaUrl,reviewId).first<Record<string,unknown>>();
        let storedObjectCheck:{size:number;contentType:string|null}|null|{error:true}|undefined;
        if(acquisition?.status==="stored"){
          try {const object=await env.ASSETS.head(String(acquisition.object_key));storedObjectCheck=object?{size:object.size,contentType:object.httpMetadata?.contentType??null}:null;}
          catch {storedObjectCheck={error:true};}
        }
        const evaluation=evaluateAssetAcquisitionPreflight({candidate:row,activeReview,intendedUse,existingAcquisition:acquisition,storedObjectCheck});
        return {candidateId,title:row.title,provider:row.provider,assetType:row.asset_type,...evaluation,previousAttempt:acquisition?{status:acquisition.status,failureCode:acquisition.failure_code??null}:null};
      }));
      const summary={
        requested:candidates.length,
        ready:candidates.filter(c=>c.status==="READY").length,
        blocked:candidates.filter(c=>c.status==="BLOCKED").length,
        alreadyStored:candidates.filter(c=>c.status==="ALREADY_STORED").length
      };
      return textResult({ok:true,readOnly:true,providerMediaRequests:0,d1Writes:0,r2Writes:0,jobId,intendedUse,checkedAt:new Date().toISOString(),summary,candidates});
    }
  );

  server.registerTool(
    "preview_asset_batch",
    {
      description:
        "Return up to 10 candidate thumbnails as image content blocks so Claude can visually assess relevance. This is a preview only; it does not approve, download or alter candidates.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateIds: z.array(z.string().uuid()).min(1).max(10)
      }
    },
    async ({ jobId, candidateIds }) => {
      const placeholders = candidateIds.map(() => "?").join(",");
      const result = await env.DB.prepare(
        "SELECT id, provider, title, source_page_url, thumbnail_url, license_name, rights_status, review_status FROM asset_candidates WHERE job_id = ? AND id IN (" +
        placeholders + ")"
      )
        .bind(jobId, ...candidateIds)
        .all<{
          id: string;
          provider: string;
          title: string;
          source_page_url: string;
          thumbnail_url: string | null;
          license_name: string | null;
          rights_status: string;
          review_status: string;
        }>();

      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
      for (const candidate of result.results) {
        content.push({
          type: "text",
          text: JSON.stringify({
            candidateId: candidate.id,
            provider: candidate.provider,
            title: candidate.title,
            sourcePageUrl: candidate.source_page_url,
            licenseName: candidate.license_name,
            rightsStatus: candidate.rights_status,
            reviewStatus: candidate.review_status
          })
        });
        if (!candidate.thumbnail_url) {
          content.push({ type: "text", text: "No thumbnail URL is available for this candidate." });
          continue;
        }
        let previewAttempts = 0;
        try {
          const previewUrl = new URL(candidate.thumbnail_url);
          if (previewUrl.protocol !== "https:" ||
              previewUrl.hostname === "localhost" ||
              previewUrl.hostname.endsWith(".local") ||
              previewUrl.hostname.endsWith(".internal")) {
            throw new Error("Thumbnail URL is not an allowed public HTTPS URL.");
          }
          const fetched = await fetchWithRetry(
            () => fetch(previewUrl, {
              headers: { Accept: "image/jpeg,image/png,image/webp,image/gif" },
              signal: AbortSignal.timeout(8000)
            }),
            { maxAttempts: 2, retryDelayMs: 250 }
          );
          const response = fetched.response;
          previewAttempts = fetched.attempts;
          const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
          const allowedTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];
          if (!response.ok) {
            throw new Error("Thumbnail HTTP " + response.status + " " + response.statusText);
          }
          if (!allowedTypes.includes(contentType)) {
            throw new Error("Unsupported thumbnail content-type: " + (contentType || "missing") +
              " (HTTP " + response.status + ")");
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength === 0) {
            throw new Error("Thumbnail response was empty (HTTP " + response.status + ").");
          }
          if (bytes.byteLength > 180000) {
            throw new Error("Thumbnail size " + bytes.byteLength + " bytes exceeded the 180000-byte preview limit.");
          }
          let binary = "";
          for (let offset = 0; offset < bytes.length; offset += 0x8000) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
          }
          content.push({
            type: "image",
            data: btoa(binary),
            mimeType: contentType
          });
        } catch (error) {
          content.push({
            type: "text",
            text: "Preview unavailable after " + (previewAttempts || 2) + " attempt(s): " + (error instanceof Error ? error.message : String(error))
          });
        }
      }

      return { content };
    }
  );

  server.registerTool(
    "review_asset_candidates",
    {
      description:
        "Record Claude's visual relevance decision for candidates. Approving a candidate is not legal rights clearance and does not download it.",
      inputSchema: {
        jobId: z.string().uuid(),
        decisions: z.array(z.object({
          candidateId: z.string().uuid(),
          decision: z.enum(["approved", "rejected"]),
          reason: z.string().max(1000).optional()
        })).min(1).max(20)
      }
    },
    async ({ jobId, decisions }) => {
      const job = await env.DB.prepare("SELECT id FROM jobs WHERE id = ?").bind(jobId).first<{ id: string }>();
      if (!job) return textResult({ ok: false, error: "Job not found", jobId });
      const updates = await env.DB.batch(decisions.map((decision) => env.DB.prepare(
        "UPDATE asset_candidates SET review_status = ?, review_note = ?, updated_at = ? WHERE id = ? AND job_id = ?"
      ).bind(
        decision.decision,
        decision.reason ?? null,
        new Date().toISOString(),
        decision.candidateId,
        jobId
      )));
      const updated = updates.reduce((total, item) => total + (item.meta?.changes ?? 0), 0);
      await appendJobEvent(jobId, "asset_candidates_reviewed", {
        requested: decisions.length,
        updated
      });
      return textResult({
        ok: updated === decisions.length,
        requested: decisions.length,
        updated,
        message: "Visual review decisions saved. Rights status is unchanged."
      });
    }
  );

  server.registerTool(
    "record_asset_rights_review",
    {
      description:
        "Record an append-only, human-confirmed item-level rights evidence review. Verification is specific to the stated intended use; it is not an AI legal determination.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateId: z.string().uuid(),
        outcome: z.enum(["verified", "restricted", "unknown"]),
        intendedUse: z.enum(["commercial_video", "noncommercial_video", "research_only"]),
        evidenceUrl: z.string().url().max(2000),
        evidenceSummary: z.string().min(20).max(1500),
        userConfirmationNote: z.string().min(10).max(1000),
        userConfirmed: z.literal(true)
      }
    },
    async ({ jobId, candidateId, outcome, intendedUse, evidenceUrl, evidenceSummary, userConfirmationNote, userConfirmed }) => {
      if (userConfirmed !== true) {
        return textResult({ ok: false, error: "Explicit user confirmation is required." });
      }
      let evidence: URL;
      try {
        evidence = new URL(evidenceUrl);
      } catch {
        return textResult({ ok: false, error: "Evidence URL is invalid." });
      }
      const host = evidence.hostname.toLowerCase();
      if (
        evidence.protocol !== "https:" || evidence.username || evidence.password ||
        (evidence.port && evidence.port !== "443") || host === "localhost" ||
        host.endsWith(".localhost") || host.endsWith(".local") ||
        host.endsWith(".internal") || host.includes(":") ||
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
      ) {
        return textResult({ ok: false, error: "Evidence URL must be a public HTTPS URL." });
      }

      const candidate = await env.DB.prepare(
        "SELECT id, job_id, source_page_url, license_name, license_url, rights_statement, creator, attribution_text FROM asset_candidates WHERE id = ? AND job_id = ?"
      ).bind(candidateId, jobId).first<Record<string, unknown>>();
      if (!candidate) return textResult({ ok: false, error: "Candidate not found for this job." });

      const reviewId = crypto.randomUUID();
      const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE asset_rights_reviews SET superseded_at = ? WHERE candidate_id = ? AND superseded_at IS NULL"
        ).bind(now, candidateId),
        env.DB.prepare(
          "INSERT INTO asset_rights_reviews (id, candidate_id, job_id, outcome, intended_use, evidence_url, evidence_summary, user_confirmation_note, user_confirmed, source_page_url_snapshot, license_name_snapshot, license_url_snapshot, rights_statement_snapshot, creator_snapshot, attribution_snapshot, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          reviewId, candidateId, jobId, outcome, intendedUse, evidence.toString(),
          evidenceSummary.trim(), userConfirmationNote.trim(), candidate.source_page_url,
          candidate.license_name, candidate.license_url, candidate.rights_statement,
          candidate.creator, candidate.attribution_text, now
        ),
        env.DB.prepare(
          "UPDATE asset_candidates SET rights_status = ?, rights_review_note = ?, updated_at = ? WHERE id = ? AND job_id = ?"
        ).bind(outcome, userConfirmationNote.trim(), now, candidateId, jobId),
        env.DB.prepare(
          "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, 'asset_rights_review_recorded', ?)"
        ).bind(jobId, JSON.stringify({
          candidateId, rightsReviewId: reviewId, outcome, intendedUse,
          evidenceUrl: evidence.toString(), userConfirmed: true
        }))
      ]);

      return textResult({
        ok: true, candidateId, rightsReviewId: reviewId, outcome, intendedUse,
        userConfirmed: true,
        message: "Rights evidence snapshot recorded. Acquisition requires a current verified review matching the requested intended use."
      });
    }
  );

  server.registerTool(
    "list_asset_rights_reviews",
    {
      description: "Read the append-only rights evidence history for one candidate. Superseded reviews remain visible for audit.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateId: z.string().uuid(),
        limit: z.number().int().min(1).max(50).optional()
      }
    },
    async ({ jobId, candidateId, limit }) => {
      const result = await env.DB.prepare(
        "SELECT id, outcome, intended_use, evidence_url, evidence_summary, user_confirmation_note, user_confirmed, source_page_url_snapshot, license_name_snapshot, license_url_snapshot, rights_statement_snapshot, creator_snapshot, attribution_snapshot, reviewed_at, superseded_at, created_at FROM asset_rights_reviews WHERE job_id = ? AND candidate_id = ? ORDER BY reviewed_at DESC LIMIT ?"
      ).bind(jobId, candidateId, limit ?? 25).all();
      return textResult({ count: result.results.length, reviews: result.results });
    }
  );

  server.registerTool(
    "list_asset_candidate_research_history",
    {
      description: "List every research run that returned a candidate, preserving discovery history across candidate upserts.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateId: z.string().uuid()
      }
    },
    async ({ jobId, candidateId }) => {
      const result = await env.DB.prepare(
        "SELECT r.id AS research_run_id, r.query, r.media_type, r.status, r.result_count, cr.first_seen_at, cr.last_seen_at FROM asset_candidate_research_runs cr JOIN asset_candidates c ON c.id = cr.candidate_id JOIN asset_research_runs r ON r.id = cr.research_run_id WHERE c.job_id = ? AND c.id = ? ORDER BY r.created_at DESC"
      ).bind(jobId, candidateId).all();
      return textResult({ count: result.results.length, history: result.results });
    }
  );

  server.registerTool(
    "download_asset_candidate",
    {
      description:
        "Acquire exactly one visually approved candidate into private R2. Requires a current human-confirmed verified rights review for the exact intended use. Accepts candidate ID only; caller cannot supply a URL.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateId: z.string().uuid(),
        intendedUse: z.enum(["commercial_video", "noncommercial_video"])
      }
    },
    async ({ jobId, candidateId, intendedUse }) =>
      acquireSingleAssetCandidate(jobId, candidateId, intendedUse)
  );

  server.registerTool(
    "acquire_asset_batch",
    {
      description: "Acquire up to five visually approved candidates sequentially into private R2. Each item independently reuses the single-asset rights, URL, MIME, size, idempotency and storage-verification gates. Requires a caller-generated batchId UUID for idempotency and recovery. Batch progress is durable; repeat the same batchId after an interrupted run to resume queued items. This tool performs real media downloads and writes to private R2.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateIds: z.array(z.string().uuid()).min(1).max(MAX_BATCH_CANDIDATES)
          .refine((ids) => new Set(ids).size === ids.length, "Candidate IDs must be unique."),
        intendedUse: z.enum(["commercial_video", "noncommercial_video"]),
        batchId: z.string().uuid()
      }
    },
    async ({ jobId, candidateIds, intendedUse, batchId }) => {
      const job = await env.DB.prepare("SELECT id FROM jobs WHERE id = ?")
        .bind(jobId).first<{ id: string }>();
      if (!job) return textResult({ ok: false, error: "Job not found.", jobId });

      const id = batchId;
      let batch = await env.DB.prepare(
        "SELECT id, job_id, intended_use, status, requested_count, updated_at FROM asset_acquisition_batches WHERE id = ?"
      ).bind(id).first<Record<string, unknown>>();

      if (batch) {
        if (batch.job_id !== jobId || batch.intended_use !== intendedUse) {
          return textResult({ ok: false, error: "batch_id_conflict", batchId: id });
        }
        const priorItems = await env.DB.prepare(
          "SELECT candidate_id, position, status, acquisition_id, result_json, started_at, finished_at FROM asset_acquisition_batch_items WHERE batch_id = ? ORDER BY position"
        ).bind(id).all<Record<string, unknown>>();
        if (priorItems.results.length !== candidateIds.length ||
            priorItems.results.some((item, index) => item.candidate_id !== candidateIds[index])) {
          return textResult({ ok: false, error: "batch_id_candidate_mismatch", batchId: id });
        }
        if (["completed", "partial", "failed"].includes(String(batch.status))) {
          const summary = summarizeAssetAcquisitionBatch(priorItems.results);
          return textResult({
            ok: true, batchId: id, jobId, status: batch.status, resumed: false, summary,
            items: priorItems.results.map((item) => ({
              candidateId: item.candidate_id, position: item.position, status: item.status,
              acquisitionId: item.acquisition_id,
              result: typeof item.result_json === "string" ? JSON.parse(item.result_json) : null,
              startedAt: item.started_at, finishedAt: item.finished_at
            }))
          });
        }
        const stale = isAssetAcquisitionBatchStale(batch.updated_at);
        if (batch.status === "running" && !stale) {
          return textResult({ ok: true, batchId: id, jobId, status: "in_progress", resumed: false, message: "This batch is already running. Check its status or retry with the same batchId after it becomes stale." });
        }
        if (batch.status === "running" && stale) {
          const claim = await env.DB.prepare(
            "UPDATE asset_acquisition_batches SET status = 'running', updated_at = ? WHERE id = ? AND status = 'running' AND updated_at = ?"
          ).bind(new Date().toISOString(), id, batch.updated_at).run();
          if ((claim.meta?.changes ?? 0) !== 1) {
            return textResult({ ok: true, batchId: id, jobId, status: "in_progress", resumed: false });
          }
          await env.DB.prepare(
            "UPDATE asset_acquisition_batch_items SET status = 'queued', started_at = NULL, updated_at = ? WHERE batch_id = ? AND status IN ('running','in_progress')"
          ).bind(new Date().toISOString(), id).run();
        }
      } else {
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO asset_acquisition_batches (id, job_id, intended_use, status, requested_count, started_at, updated_at) VALUES (?, ?, ?, 'running', ?, ?, ?)"
          ).bind(id, jobId, intendedUse, candidateIds.length, now, now),
          ...candidateIds.map((candidateId, position) => env.DB.prepare(
            "INSERT INTO asset_acquisition_batch_items (batch_id, candidate_id, position, status, created_at, updated_at) VALUES (?, ?, ?, 'queued', ?, ?)"
          ).bind(id, candidateId, position, now, now))
        ]);
      }

      const items = await env.DB.prepare(
        "SELECT candidate_id, position, status, acquisition_id, result_json FROM asset_acquisition_batch_items WHERE batch_id = ? ORDER BY position"
      ).bind(id).all<Record<string, unknown>>();

      for (const item of items.results) {
        if (item.status !== "queued") continue;
        const candidateId = String(item.candidate_id);
        const itemStartedAt = new Date().toISOString();
        await env.DB.prepare(
          "UPDATE asset_acquisition_batch_items SET status = 'running', started_at = ?, updated_at = ? WHERE batch_id = ? AND candidate_id = ? AND status = 'queued'"
        ).bind(itemStartedAt, itemStartedAt, id, candidateId).run();
        await env.DB.prepare(
          "UPDATE asset_acquisition_batches SET updated_at = ? WHERE id = ?"
        ).bind(itemStartedAt, id).run();

        let result: Record<string, unknown>;
        try {
          const response = await acquireSingleAssetCandidate(jobId, candidateId, intendedUse);
          result = JSON.parse(response.content[0].text) as Record<string, unknown>;
        } catch (error) {
          result = {
            ok: false,
            status: "failed",
            candidateId,
            message: error instanceof Error ? error.message : "Unexpected batch item failure."
          };
        }

        const itemStatus = result.alreadyStored === true ? "already_stored" :
          result.status === "stored" ? "stored" :
          result.status === "blocked" || typeof result.error === "string" ? "blocked" :
          result.status === "in_progress" ? "in_progress" : "failed";
        const finishedAt = new Date().toISOString();
        await env.DB.prepare(
          "UPDATE asset_acquisition_batch_items SET status = ?, acquisition_id = ?, result_json = ?, finished_at = ?, updated_at = ? WHERE batch_id = ? AND candidate_id = ?"
        ).bind(
          itemStatus,
          typeof result.acquisitionId === "string" ? result.acquisitionId : null,
          JSON.stringify(result),
          itemStatus === "in_progress" ? null : finishedAt,
          finishedAt,
          id,
          candidateId
        ).run();
        await env.DB.prepare(
          "UPDATE asset_acquisition_batches SET updated_at = ? WHERE id = ?"
        ).bind(finishedAt, id).run();
      }

      const finalItems = await env.DB.prepare(
        "SELECT candidate_id, position, status, acquisition_id, result_json, started_at, finished_at FROM asset_acquisition_batch_items WHERE batch_id = ? ORDER BY position"
      ).bind(id).all<Record<string, unknown>>();
      const summary = summarizeAssetAcquisitionBatch(finalItems.results);
      const status = getAssetAcquisitionBatchStatus(summary);
      const finishedAt = new Date().toISOString();
      await env.DB.prepare(
        "UPDATE asset_acquisition_batches SET status = ?, finished_at = ?, updated_at = ? WHERE id = ?"
      ).bind(status, status === "running" ? null : finishedAt, finishedAt, id).run();
      await appendJobEvent(jobId, "asset_acquisition_batch_updated", {
        batchId: id, status, summary
      }).catch(() => undefined);
      return textResult({
        ok: status !== "failed",
        batchId: id,
        jobId,
        intendedUse,
        status,
        resumed: Boolean(batch),
        summary,
        items: finalItems.results.map((item) => ({
          candidateId: item.candidate_id,
          status: item.status,
          acquisitionId: item.acquisition_id,
          result: typeof item.result_json === "string" ? JSON.parse(item.result_json) : null,
          startedAt: item.started_at,
          finishedAt: item.finished_at
        })),
        resumeInstruction: status === "running"
          ? "Wait at least five minutes if the Worker invocation was interrupted, then call acquire_asset_batch again with this same batchId and identical candidateIds."
          : undefined
      });
    }
  );

  server.registerTool(
    "get_acquisition_batch_status",
    {
      description: "Read-only status and per-candidate results for a durable asset acquisition batch.",
      inputSchema: {
        jobId: z.string().uuid(),
        batchId: z.string().uuid()
      }
    },
    async ({ jobId, batchId }) => {
      const batch = await env.DB.prepare(
        "SELECT id, job_id, intended_use, status, requested_count, started_at, finished_at, created_at, updated_at FROM asset_acquisition_batches WHERE id = ? AND job_id = ?"
      ).bind(batchId, jobId).first<Record<string, unknown>>();
      if (!batch) return textResult({ ok: false, error: "Batch not found for this job.", jobId, batchId });
      const items = await env.DB.prepare(
        "SELECT candidate_id, position, status, acquisition_id, result_json, started_at, finished_at, updated_at FROM asset_acquisition_batch_items WHERE batch_id = ? ORDER BY position"
      ).bind(batchId).all<Record<string, unknown>>();
      const summary = summarizeAssetAcquisitionBatch(items.results);
      return textResult({
        ok: true,
        batch,
        summary,
        stale: batch.status === "running" && isAssetAcquisitionBatchStale(batch.updated_at),
        items: items.results.map((item) => ({
          candidateId: item.candidate_id,
          position: item.position,
          status: item.status,
          acquisitionId: item.acquisition_id,
          result: typeof item.result_json === "string" ? JSON.parse(item.result_json) : null,
          startedAt: item.started_at,
          finishedAt: item.finished_at,
          updatedAt: item.updated_at
        }))
      });
    }
  );

  server.registerTool(
    "list_asset_acquisitions",
    {
      description: "List one job's asset acquisition attempts, including blocked and failed attempts. Does not download or modify objects.",
      inputSchema: {
        jobId: z.string().uuid(),
        candidateId: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(50).optional()
      }
    },
    async ({ jobId, candidateId, limit }) => {
      const conditions = ["job_id = ?"];
      const params: Array<string | number> = [jobId];
      if (candidateId) {
        conditions.push("candidate_id = ?");
        params.push(candidateId);
      }
      params.push(limit ?? 25);
      const result = await env.DB.prepare(
        "SELECT id, candidate_id, rights_review_id, attempt_number, intended_use, status, provider, media_url_snapshot, final_media_url, object_key, content_type, byte_count, r2_etag, failure_code, failure_message, started_at, finished_at, created_at FROM asset_acquisitions WHERE " + conditions.join(" AND ") + " ORDER BY created_at DESC LIMIT ?"
      ).bind(...params).all();
      return textResult({ count: result.results.length, acquisitions: result.results });
    }
  );

  server.registerTool(
    "verify_asset_storage",
    {
      description: "Verify a recorded asset acquisition against its private R2 object using head(). Read-only; reports when manual reconciliation is needed.",
      inputSchema: {
        jobId: z.string().uuid(),
        acquisitionId: z.string().uuid()
      }
    },
    async ({ jobId, acquisitionId }) => {
      const acquisition = await env.DB.prepare(
        "SELECT id, candidate_id, status, object_key, byte_count, content_type, r2_etag FROM asset_acquisitions WHERE id = ? AND job_id = ?"
      ).bind(acquisitionId, jobId).first<Record<string, unknown>>();
      if (!acquisition) return textResult({ ok: false, error: "Acquisition not found for this job." });
      const object = await env.ASSETS.head(String(acquisition.object_key));
      const exists = Boolean(object);
      const sizeMatches = exists && object?.size === acquisition.byte_count;
      const contentTypeMatches = exists &&
        (object?.httpMetadata?.contentType ?? null) === (acquisition.content_type ?? null);
      return textResult({
        ok: exists && sizeMatches && contentTypeMatches,
        acquisitionId, status: acquisition.status, objectKey: acquisition.object_key,
        exists, sizeBytes: object?.size ?? null,
        expectedSizeBytes: acquisition.byte_count ?? null,
        contentType: object?.httpMetadata?.contentType ?? null,
        expectedContentType: acquisition.content_type ?? null,
        etag: object?.etag ?? null,
        metadataMatches: Boolean(sizeMatches && contentTypeMatches),
        reconciliationRequired: exists && acquisition.status !== "stored"
      });
    }
  );

  server.registerTool(
    "list_recent_jobs",
    {
      description: "List the most recent documentary jobs, optionally filtered by status.",
      inputSchema: {
        status: z.enum([
          "queued",
          "running",
          "waiting_for_review",
          "completed",
          "failed",
          "cancelled"
        ]).optional(),
        limit: z.number().int().min(1).max(25).optional()
      }
    },
    async ({ status, limit }) => {
      const take = limit ?? 10;
      const result = status
        ? await env.DB.prepare(
            "SELECT id, topic, status, phase, progress, voiceover_key, created_at, updated_at FROM jobs WHERE status = ? ORDER BY created_at DESC LIMIT ?"
          ).bind(status satisfies JobStatus, take).all()
        : await env.DB.prepare(
            "SELECT id, topic, status, phase, progress, voiceover_key, created_at, updated_at FROM jobs ORDER BY created_at DESC LIMIT ?"
          ).bind(take).all();

      return textResult({
        count: result.results.length,
        jobs: result.results.map((job: Record<string, unknown>) => ({
          ...job,
          voiceoverUploaded: Boolean(job.voiceover_key)
        }))
      });
    }
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer, {
  route: "/mcp",
  responseMode: "auto"
});

function htmlPage(title: string, body: string, status = 200) {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
body{font:16px system-ui,sans-serif;max-width:620px;margin:48px auto;padding:0 18px;color:#202124}
main{border:1px solid #ddd;border-radius:12px;padding:24px}
button{background:#202124;color:white;border:0;border-radius:8px;padding:12px 18px;cursor:pointer}
input{display:block;margin:18px 0;width:100%}
small{color:#666}
</style>
</head>
<body><main><h1>${title}</h1>${body}</main></body></html>`,
    {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
    }
  );
}

async function handleVoiceoverUpload(request: Request, token: string) {
  const tokenHash = await sha256Hex(token);
  const upload = await env.DB.prepare(
    "SELECT job_id, expires_at, used_at FROM upload_tokens WHERE token_hash = ?"
  )
    .bind(tokenHash)
    .first<{ job_id: string; expires_at: string; used_at: string | null }>();

  if (
    !upload ||
    upload.used_at ||
    upload.expires_at <= new Date().toISOString()
  ) {
    return htmlPage(
      "Upload link unavailable",
      "<p>This link is invalid, expired, or already used. Ask the MCP to create a fresh upload link.</p>",
      410
    );
  }

  if (request.method === "GET") {
    return htmlPage(
      "Upload voice-over audio",
      `<p>Select the narration audio for this documentary job.</p>
<form id="upload-form">
<input id="audio-file" type="file" accept="audio/*" required>
<p><small>Maximum file size: 100 MB. This upload link can be used once.</small></p>
<button id="upload-button" type="submit">Upload audio</button>
<p id="upload-result" role="status"></p>
</form>
<script>
const form = document.getElementById("upload-form");
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = document.getElementById("audio-file").files[0];
  const button = document.getElementById("upload-button");
  const result = document.getElementById("upload-result");
  if (!file) return;
  button.disabled = true;
  result.textContent = "Uploading…";
  try {
    const response = await fetch(location.pathname, {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-File-Name": file.name
      },
      body: file
    });
    const html = await response.text();
    if (!response.ok) throw new Error("Upload failed (" + response.status + ")");
    document.open();
    document.write(html);
    document.close();
  } catch (error) {
    result.textContent = error.message || "Upload failed. Please try again.";
    button.disabled = false;
  }
});
</script>`
    );
  }

  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength <= 0 || contentLength > MAX_UPLOAD_BYTES) {
    return htmlPage("Invalid file size", "<p>The audio file must be between 1 byte and 100 MB.</p>", 413);
  }
  if (!request.body) {
    return htmlPage("No audio selected", "<p>Please choose an audio file and try again.</p>", 400);
  }

  const contentType = request.headers.get("content-type") ?? "application/octet-stream";
  if (!contentType.startsWith("audio/") && contentType !== "application/octet-stream") {
    return htmlPage("Unsupported file type", "<p>Please upload an audio file.</p>", 415);
  }

  const originalName = request.headers.get("x-file-name") ?? "voiceover-audio";
  const safeName = originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-120) || "voiceover-audio";
  const objectKey = `jobs/${upload.job_id}/voiceover/${crypto.randomUUID()}-${safeName}`;
  const now = new Date().toISOString();

  const consumed = await env.DB.prepare(
    "UPDATE upload_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?"
  )
    .bind(now, tokenHash, now)
    .run();

  if ((consumed.meta?.changes ?? 0) !== 1) {
    return htmlPage("Upload link already used", "<p>Ask the MCP to create a fresh upload link.</p>", 410);
  }

  try {
    await env.ASSETS.put(objectKey, request.body, {
    httpMetadata: { contentType },
    customMetadata: {
      jobId: upload.job_id,
      originalFileName: safeName,
      uploadedAt: now
    }
    });
  } catch (error) {
    await env.DB.prepare("UPDATE upload_tokens SET used_at = NULL WHERE token_hash = ?")
      .bind(tokenHash)
      .run();
    console.error(JSON.stringify({
      message: "R2 voiceover upload failed",
      jobId: upload.job_id,
      error: error instanceof Error ? error.message : String(error)
    }));
    return htmlPage("Upload failed", "<p>Storage could not save the audio. Please try again with this link.</p>", 500);
  }

  const assetId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE jobs SET voiceover_key = ?, phase = 'voiceover_uploaded', progress = 5, updated_at = ? WHERE id = ?"
    ).bind(objectKey, now, upload.job_id),
    env.DB.prepare(
      "INSERT INTO job_assets (id, job_id, asset_type, object_key, rights_status, metadata_json) VALUES (?, ?, 'voiceover', ?, 'pending', ?)"
    ).bind(assetId, upload.job_id, objectKey, JSON.stringify({
      originalFileName: safeName,
      contentType,
      sizeBytes: contentLength
    })),
    env.DB.prepare(
      "INSERT INTO job_events (job_id, event_type, payload_json) VALUES (?, 'voiceover_uploaded', ?)"
    ).bind(upload.job_id, JSON.stringify({
      assetId,
      objectKey,
      fileName: safeName,
      sizeBytes: contentLength
    }))
  ]);

  return htmlPage(
    "Upload complete",
    "<p>Your voice-over audio was saved successfully. You can return to Claude and ask Documentary MCP for the job status.</p>"
  );
}

export default {
  async fetch(request: Request, _workerEnv: unknown, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      try {
        await env.DB.prepare("SELECT 1").first();
        await env.ASSETS.list({ limit: 1 });
        return Response.json({
          ok: true,
          service: "documentary-mcp",
          version: SERVER_VERSION,
          database: "connected",
          storage: "connected"
        });
      } catch (error) {
        console.error(JSON.stringify({
          message: "health check failed",
          error: error instanceof Error ? error.message : String(error)
        }));
        return Response.json({ ok: false, service: "documentary-mcp" }, { status: 503 });
      }
    }

    if (url.pathname.startsWith("/upload/")) {
      const token = url.pathname.slice("/upload/".length);
      if (!/^[a-f0-9]{64}$/.test(token)) {
        return new Response("Not found", { status: 404 });
      }
      return handleVoiceoverUpload(request, token);
    }

    if (url.pathname === "/mcp") {
      const authorization = request.headers.get("Authorization") ?? "";
      const expected = `Bearer ${env.MCP_API_KEY}`;
      if (authorization.length !== expected.length || !constantTimeEqual(authorization, expected)) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": 'Bearer realm="documentary-mcp"',
            "Cache-Control": "no-store"
          }
        });
      }
      return mcpHandler(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  }
};

function constantTimeEqual(left: string, right: string): boolean {
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
