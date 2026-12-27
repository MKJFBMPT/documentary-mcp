import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  MAX_BATCH_CANDIDATES,
  validateBatchCandidateIds,
  isAssetAcquisitionBatchStale,
  summarizeAssetAcquisitionBatch,
  getAssetAcquisitionBatchStatus
} from "../src/asset-acquisition-batch.js";

test("batch size is capped at five", () => {
  assert.equal(MAX_BATCH_CANDIDATES, 5);
  assert.equal(validateBatchCandidateIds(["a"]).ok, true);
  assert.equal(validateBatchCandidateIds(["a","b","c","d","e"]).ok, true);
  assert.equal(validateBatchCandidateIds(["a","b","c","d","e","f"]).code, "invalid_batch_size");
});
test("empty batches are rejected", () => assert.equal(validateBatchCandidateIds([]).code, "invalid_batch_size"));
test("duplicate candidate IDs are rejected", () => assert.equal(validateBatchCandidateIds(["a","a"]).code, "duplicate_candidate_ids"));
test("unique candidate IDs are accepted", () => assert.equal(validateBatchCandidateIds(["a","b","c"]).ok, true));
test("fresh running batch is not stale", () => assert.equal(isAssetAcquisitionBatchStale(new Date(1000000).toISOString(), 1200000), false));
test("batch older than five minutes is stale", () => assert.equal(isAssetAcquisitionBatchStale(new Date(1000000).toISOString(), 1400001), true));
test("invalid batch timestamp is not automatically stale", () => assert.equal(isAssetAcquisitionBatchStale("bad", 9000000), false));
test("summary counts stored and already-stored separately", () => {
  const s = summarizeAssetAcquisitionBatch([{status:"stored"},{status:"already_stored"}]);
  assert.equal(s.succeeded, 2); assert.equal(s.stored, 1); assert.equal(s.alreadyStored, 1);
});
test("summary counts blocked and failed as unsuccessful", () => {
  const s = summarizeAssetAcquisitionBatch([{status:"blocked"},{status:"failed"}]);
  assert.equal(s.unsuccessful, 2); assert.equal(s.pending, 0);
});
test("summary keeps queued and active work pending", () => {
  const s = summarizeAssetAcquisitionBatch([{status:"queued"},{status:"running"},{status:"in_progress"}]);
  assert.equal(s.pending, 3);
});
test("all successful items complete the batch", () => {
  assert.equal(getAssetAcquisitionBatchStatus(summarizeAssetAcquisitionBatch([{status:"stored"},{status:"already_stored"}])), "completed");
});
test("mixed success and failure produces partial batch", () => {
  assert.equal(getAssetAcquisitionBatchStatus(summarizeAssetAcquisitionBatch([{status:"stored"},{status:"blocked"}])), "partial");
});
test("all blocked or failed items produce failed batch", () => {
  assert.equal(getAssetAcquisitionBatchStatus(summarizeAssetAcquisitionBatch([{status:"blocked"},{status:"failed"}])), "failed");
});
test("pending items keep the batch resumable", () => {
  assert.equal(getAssetAcquisitionBatchStatus(summarizeAssetAcquisitionBatch([{status:"stored"},{status:"queued"}])), "running");
});
test("batch acquisition requires a caller-provided idempotency UUID and processes sequentially", async () => {
  const s = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const i = s.indexOf('"acquire_asset_batch"');
  assert.notEqual(i, -1);
  const n = s.indexOf("server.registerTool(", i + 1);
  const h = s.slice(i, n < 0 ? s.length : n);
  assert.match(h, /batchId: z\.string\(\)\.uuid\(\)/);
  assert.match(h, /await acquireSingleAssetCandidate\(/);
  assert.match(h, /for \(const item of items\.results\)/);
  assert.doesNotMatch(h, /Promise\.all\s*\(/);
});
test("batch status tool is read-only", async () => {
  const s = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const i = s.indexOf('"get_acquisition_batch_status"');
  assert.notEqual(i, -1);
  const n = s.indexOf("server.registerTool(", i + 1);
  const h = s.slice(i, n < 0 ? s.length : n);
  assert.doesNotMatch(h, /\.run\s*\(/);
  assert.doesNotMatch(h, /\.batch\s*\(/);
  assert.doesNotMatch(h, /env\.ASSETS\.(put|delete)\s*\(/);
});
test("batch migration persists item results and constrains batch size", async () => {
  const s = await readFile(new URL("../migrations/0008_asset_acquisition_batches.sql", import.meta.url), "utf8");
  assert.match(s, /requested_count BETWEEN 1 AND 5/);
  assert.match(s, /PRIMARY KEY \(batch_id, candidate_id\)/);
  assert.match(s, /result_json TEXT/);
  assert.doesNotMatch(s, /candidate_id TEXT NOT NULL REFERENCES asset_candidates/);
});
