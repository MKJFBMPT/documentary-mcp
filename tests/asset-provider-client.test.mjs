import test from "node:test";
import assert from "node:assert/strict";
import {
  DOCUMENTARY_MCP_USER_AGENT,
  providerHeaders,
  createOpenverseTokenProvider,
  parseRetryAfterMs,
  createProviderCooldownGuard
} from "../src/asset-provider-client.js";

test("Wikimedia requests use a descriptive project User-Agent with contact URL", () => {
  const headers = providerHeaders();
  assert.equal(headers["User-Agent"], DOCUMENTARY_MCP_USER_AGENT);
  assert.match(headers["User-Agent"], /^DocumentaryMCPBot\/0\.3 \(https:\/\/github\.com\//);
});

test("provider headers preserve caller authorization headers", () => {
  const headers = providerHeaders({ Authorization: "Bearer token" });
  assert.equal(headers.Authorization, "Bearer token");
  assert.equal(headers.Accept, "application/json");
});

test("Openverse token provider remains anonymous when credentials are absent", async () => {
  const getToken = createOpenverseTokenProvider({ clientId: "", clientSecret: "" });
  assert.equal(await getToken(), null);
});

test("Openverse token provider rejects incomplete credentials", async () => {
  const getToken = createOpenverseTokenProvider({ clientId: "client", clientSecret: "" });
  await assert.rejects(getToken, /requires both OPENVERSE_CLIENT_ID and OPENVERSE_CLIENT_SECRET/);
});

test("Openverse token provider requests and caches OAuth token", async () => {
  let calls = 0;
  let clock = 1000;
  const getToken = createOpenverseTokenProvider({
    clientId: "client-id",
    clientSecret: "client-secret",
    now: () => clock,
    fetchImpl: async (url, init) => {
      calls += 1;
      assert.equal(url, "https://api.openverse.org/v1/auth_tokens/token/");
      assert.equal(init.method, "POST");
      assert.match(init.headers["Content-Type"], /application\/x-www-form-urlencoded/);
      assert.match(String(init.body), /grant_type=client_credentials/);
      return new Response(JSON.stringify({ access_token: "test-token", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
  });

  assert.equal(await getToken(), "test-token");
  assert.equal(await getToken(), "test-token");
  assert.equal(calls, 1);
  clock += 3541 * 1000;
  assert.equal(await getToken(), "test-token");
  assert.equal(calls, 2);
});

test("Openverse token provider surfaces upstream retry-after and invokes cooldown persistence", async () => {
  let persistedHeader = null;
  const getToken = createOpenverseTokenProvider({
    clientId: "client-id",
    clientSecret: "client-secret",
    onRateLimit: async (value) => { persistedHeader = value; },
    fetchImpl: async () => new Response("busy", {
      status: 429,
      headers: { "Retry-After": "90" }
    })
  });
  await assert.rejects(getToken, /HTTP 429 \(Retry-After: 90 seconds\)/);
  assert.equal(persistedHeader, "90");
});

test("Retry-After parses both delay-seconds and HTTP-date forms", () => {
  const now = Date.parse("2026-12-25T00:00:00.000Z");
  assert.equal(parseRetryAfterMs("120", now), 120000);
  assert.equal(parseRetryAfterMs("Fri, 25 Dec 2026 00:02:00 GMT", now), 120000);
  assert.equal(parseRetryAfterMs("invalid", now), null);
});

test("provider cooldown blocks before an upstream request until the deadline", async () => {
  let clock = 1000;
  let cooldownUntil = 0;
  const guard = createProviderCooldownGuard({
    provider: "Openverse",
    readCooldownUntil: async () => cooldownUntil,
    writeCooldownUntil: async (until) => { cooldownUntil = until; },
    now: () => clock
  });

  await guard.recordRetryAfter("120");
  await assert.rejects(guard.assertAvailable(), (error) => {
    assert.equal(error.name, "ProviderCooldownError");
    assert.equal(error.retryAt, 121000);
    return true;
  });
  clock = 121000;
  await guard.assertAvailable();
});

test("provider cooldown uses a safe fallback when upstream omits Retry-After", async () => {
  let clock = 5000;
  let cooldownUntil = 0;
  const guard = createProviderCooldownGuard({
    provider: "Openverse",
    readCooldownUntil: async () => cooldownUntil,
    writeCooldownUntil: async (until) => { cooldownUntil = until; },
    now: () => clock
  });
  await guard.recordRetryAfter(null, 75);
  assert.equal(cooldownUntil, 80000);
});
