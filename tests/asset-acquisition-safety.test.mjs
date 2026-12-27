import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

function getSingleAcquisitionHandler(source) {
  const handlerStart = source.indexOf("async function acquireSingleAssetCandidate(");
  assert.notEqual(handlerStart, -1, "shared single-asset acquisition helper must exist");
  const handlerEnd = source.indexOf("\nfunction createServer()", handlerStart);
  assert.notEqual(handlerEnd, -1, "shared acquisition helper must end before server registration");
  return source.slice(handlerStart, handlerEnd);
}

test("single-asset acquisition evaluates the rights gate before provider fetch or R2 write", async () => {
  const source = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const handler = getSingleAcquisitionHandler(source);

  const gate = handler.indexOf("evaluateAcquisitionRightsGate(");
  const providerFetch = handler.indexOf("prepareCandidateMediaStream(");
  const r2Write = handler.indexOf("env.ASSETS.put(");

  assert.notEqual(gate, -1, "rights gate must be evaluated");
  assert.notEqual(providerFetch, -1, "provider acquisition must exist after authorization");
  assert.notEqual(r2Write, -1, "R2 write must exist after authorization");
  assert.ok(gate < providerFetch, "rights gate must run before provider acquisition");
  assert.ok(gate < r2Write, "rights gate must run before R2 write");
});

test("single-asset acquisition records blocked rights decisions before provider acquisition", async () => {
  const source = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const handler = getSingleAcquisitionHandler(source);
  const gate = handler.indexOf("const rightsGateFailure");
  const blockedReturn = handler.indexOf('recordAttempt("blocked", rightsGateFailure');
  const providerFetch = handler.indexOf("prepareCandidateMediaStream(");
  assert.ok(gate >= 0 && blockedReturn > gate);
  assert.ok(providerFetch > blockedReturn, "blocked candidates must return before provider acquisition");
});
