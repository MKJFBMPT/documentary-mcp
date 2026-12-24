import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { discoverAssetCandidates, type AssetProvider, type AssetMediaType } from "./asset-research";

const SERVER_VERSION = "0.2.5";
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
        allObjectsPresent: objects.length > 0 && objects.every((object) => object.exists),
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

      const rows = discovery.candidates.map((candidate) => ({
        id: crypto.randomUUID(),
        candidate
      }));
      if (rows.length) {
        await env.DB.batch(rows.map(({ id, candidate }) => env.DB.prepare(
          "INSERT INTO asset_candidates (id, job_id, research_run_id, provider, provider_asset_id, title, description, asset_type, source_page_url, media_url, thumbnail_url, creator, source_date, license_name, license_url, rights_statement, attribution_text, rights_status, width, height, file_size_bytes, mime_type, duration_seconds, provider_metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, provider, provider_asset_id) DO UPDATE SET research_run_id = excluded.research_run_id, title = excluded.title, description = COALESCE(excluded.description, asset_candidates.description), asset_type = excluded.asset_type, source_page_url = excluded.source_page_url, media_url = COALESCE(excluded.media_url, asset_candidates.media_url), thumbnail_url = COALESCE(excluded.thumbnail_url, asset_candidates.thumbnail_url), creator = COALESCE(excluded.creator, asset_candidates.creator), source_date = COALESCE(excluded.source_date, asset_candidates.source_date), license_name = COALESCE(excluded.license_name, asset_candidates.license_name), license_url = COALESCE(excluded.license_url, asset_candidates.license_url), rights_statement = COALESCE(excluded.rights_statement, asset_candidates.rights_statement), attribution_text = COALESCE(excluded.attribution_text, asset_candidates.attribution_text), width = COALESCE(excluded.width, asset_candidates.width), height = COALESCE(excluded.height, asset_candidates.height), file_size_bytes = COALESCE(excluded.file_size_bytes, asset_candidates.file_size_bytes), mime_type = COALESCE(excluded.mime_type, asset_candidates.mime_type), duration_seconds = COALESCE(excluded.duration_seconds, asset_candidates.duration_seconds), provider_metadata_json = excluded.provider_metadata_json, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')"
        ).bind(
          id,
          jobId,
          researchRunId,
          candidate.provider,
          candidate.providerAssetId,
          candidate.title,
          candidate.description,
          candidate.assetType,
          candidate.sourcePageUrl,
          candidate.mediaUrl,
          candidate.thumbnailUrl,
          candidate.creator,
          candidate.sourceDate,
          candidate.licenseName,
          candidate.licenseUrl,
          candidate.rightsStatement,
          candidate.attributionText,
          candidate.rightsStatus,
          candidate.width,
          candidate.height,
          candidate.fileSizeBytes,
          candidate.mimeType,
          candidate.durationSeconds,
          JSON.stringify(candidate.providerMetadata)
        )));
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
        "SELECT id, research_run_id, provider, provider_asset_id, title, description, asset_type, source_page_url, media_url, thumbnail_url, creator, source_date, license_name, license_url, rights_statement, attribution_text, rights_status, rights_review_note, review_status, review_note, width, height, file_size_bytes, mime_type, duration_seconds, downloaded_object_key, created_at FROM asset_candidates WHERE " +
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
        try {
          const previewUrl = new URL(candidate.thumbnail_url);
          if (previewUrl.protocol !== "https:" ||
              previewUrl.hostname === "localhost" ||
              previewUrl.hostname.endsWith(".local") ||
              previewUrl.hostname.endsWith(".internal")) {
            throw new Error("Thumbnail URL is not an allowed public HTTPS URL.");
          }
          const response = await fetch(previewUrl, {
            headers: { Accept: "image/jpeg,image/png,image/webp,image/gif" },
            signal: AbortSignal.timeout(8000)
          });
          const contentType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
          const allowedTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];
          if (!response.ok || !allowedTypes.includes(contentType)) {
            throw new Error("Thumbnail fetch failed or returned an unsupported image type.");
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (bytes.byteLength === 0 || bytes.byteLength > 180000) {
            throw new Error("Thumbnail exceeded the 180 KB preview limit.");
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
            text: "Preview unavailable: " + (error instanceof Error ? error.message : String(error))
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
    "set_asset_rights_status",
    {
      description:
        "Record a human-confirmed item-level rights decision. Only set status=verified after the user explicitly confirms the source item's actual license/rights evidence and intended use; an AI must never infer legal clearance.",
      inputSchema: {
        candidateId: z.string().uuid(),
        status: z.enum(["verified", "restricted", "unknown"]),
        note: z.string().min(10).max(1500),
        userConfirmed: z.literal(true)
      }
    },
    async ({ candidateId, status, note, userConfirmed }) => {
      if (userConfirmed !== true) {
        return textResult({ ok: false, error: "Explicit user confirmation is required." });
      }
      const result = await env.DB.prepare(
        "UPDATE asset_candidates SET rights_status = ?, rights_review_note = ?, updated_at = ? WHERE id = ?"
      )
        .bind(status, note, new Date().toISOString(), candidateId)
        .run();
      const updated = result.meta?.changes ?? 0;
      return textResult({
        ok: updated === 1,
        candidateId,
        status: updated === 1 ? status : null,
        updated,
        message: updated === 1
          ? "Human-confirmed rights review status saved."
          : "Candidate not found."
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
