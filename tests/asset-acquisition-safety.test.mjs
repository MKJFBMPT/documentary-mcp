import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("download handler evaluates the rights gate before any provider fetch or R2 write", async () => {
  const source = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const handlerStart = source.indexOf('"download_asset_candidate"');
  assert.notEqual(handlerStart, -1, "download tool handler must exist");
  const handler = source.slice(handlerStart);

  const gate = handler.indexOf("evaluateAcquisitionRightsGate(");
  const providerFetch = handler.indexOf("await fetch(");
  const r2Write = handler.indexOf("env.ASSETS.put(");

  assert.notEqual(gate, -1, "rights gate must be evaluated");
  assert.notEqual(providerFetch, -1, "provider fetch must exist after authorization");
  assert.notEqual(r2Write, -1, "R2 write must exist after authorization");
  assert.ok(gate < providerFetch, "rights gate must run before provider fetch");
  assert.ok(gate < r2Write, "rights gate must run before R2 write");
});

test("download handler records blocked rights decisions before leaving the handler", async () => {
  const source = await readFile(new URL("../src/server.ts", import.meta.url), "utf8");
  const handlerStart = source.indexOf('"download_asset_candidate"');
  const handler = source.slice(handlerStart);
  const gate = handler.indexOf("const rightsGateFailure");
  const blockedReturn = handler.indexOf('recordAttempt("blocked", rightsGateFailure');
  const fetch = handler.indexOf("await fetch(");
  assert.ok(gate >= 0 && blockedReturn > gate);
  assert.ok(fetch > blockedReturn, "blocked candidates must return before network acquisition");
});
