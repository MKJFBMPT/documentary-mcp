import test from "node:test";
import assert from "node:assert/strict";
import { fetchWithRetry } from "../src/retry-fetch.js";

test("retries transient HTTP 5xx once and returns the successful response", async () => {
  let calls = 0;
  const result = await fetchWithRetry(async () => {
    calls += 1;
    return calls === 1
      ? new Response("upstream unavailable", { status: 503 })
      : new Response("ok", { status: 200 });
  }, { maxAttempts: 2, retryDelayMs: 0 });

  assert.equal(calls, 2);
  assert.equal(result.attempts, 2);
  assert.equal(result.response.status, 200);
  assert.equal(await result.response.text(), "ok");
});

test("does not retry non-transient client errors", async () => {
  let calls = 0;
  const result = await fetchWithRetry(async () => {
    calls += 1;
    return new Response("not found", { status: 404 });
  }, { maxAttempts: 3, retryDelayMs: 0 });

  assert.equal(calls, 1);
  assert.equal(result.attempts, 1);
  assert.equal(result.response.status, 404);
});

test("retries a rejected network operation once and then propagates the error", async () => {
  let calls = 0;
  await assert.rejects(
    fetchWithRetry(async () => {
      calls += 1;
      throw new Error("The operation was aborted due to timeout");
    }, { maxAttempts: 2, retryDelayMs: 0 }),
    /aborted due to timeout/
  );
  assert.equal(calls, 2);
});

test("caps configured attempts at three", async () => {
  let calls = 0;
  const result = await fetchWithRetry(async () => {
    calls += 1;
    return new Response("busy", { status: 503 });
  }, { maxAttempts: 10, retryDelayMs: 0 });
  assert.equal(calls, 3);
  assert.equal(result.attempts, 3);
});
