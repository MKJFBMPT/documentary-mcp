export const MAX_BATCH_CANDIDATES = 5;
export const BATCH_STALE_AFTER_MS = 5 * 60 * 1000;

const SUCCESS_STATUSES = new Set(["stored", "already_stored"]);
const FAILURE_STATUSES = new Set(["blocked", "failed"]);
const PENDING_STATUSES = new Set(["queued", "running", "in_progress"]);

export function validateBatchCandidateIds(candidateIds) {
  if (!Array.isArray(candidateIds) || candidateIds.length < 1 || candidateIds.length > MAX_BATCH_CANDIDATES) {
    return { ok: false, code: "invalid_batch_size" };
  }
  if (new Set(candidateIds).size !== candidateIds.length) {
    return { ok: false, code: "duplicate_candidate_ids" };
  }
  return { ok: true };
}

export function isAssetAcquisitionBatchStale(updatedAt, nowMs = Date.now()) {
  const timestamp = Date.parse(String(updatedAt ?? ""));
  return Number.isFinite(timestamp) && nowMs - timestamp > BATCH_STALE_AFTER_MS;
}

export function summarizeAssetAcquisitionBatch(items) {
  const summary = {
    requested: items.length,
    stored: 0,
    alreadyStored: 0,
    blocked: 0,
    failed: 0,
    inProgress: 0,
    queued: 0,
    running: 0
  };
  for (const item of items) {
    const status = String(item.status ?? "");
    if (status === "stored") summary.stored += 1;
    else if (status === "already_stored") summary.alreadyStored += 1;
    else if (status === "blocked") summary.blocked += 1;
    else if (status === "failed") summary.failed += 1;
    else if (status === "in_progress") summary.inProgress += 1;
    else if (status === "running") summary.running += 1;
    else if (status === "queued") summary.queued += 1;
  }
  summary.succeeded = summary.stored + summary.alreadyStored;
  summary.unsuccessful = summary.blocked + summary.failed;
  summary.pending = summary.queued + summary.running + summary.inProgress;
  return summary;
}

export function getAssetAcquisitionBatchStatus(summary) {
  if (summary.pending > 0) return "running";
  if (summary.unsuccessful > 0) return summary.succeeded > 0 ? "partial" : "failed";
  return "completed";
}
