import test from "node:test";
import assert from "node:assert/strict";
import {
  DOCUMENTARY_MCP_USER_AGENT,
  providerHeaders,
  createOpenverseTokenProvider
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

test("Openverse token provider surfaces upstream retry-after on failure", async () => {
  const getToken = createOpenverseTokenProvider({
    clientId: "client-id",
    clientSecret: "client-secret",
    fetchImpl: async () => new Response("busy", {
      status: 429,
      headers: { "Retry-After": "90" }
    })
  });
  await assert.rejects(getToken, /HTTP 429 \(Retry-After: 90 seconds\)/);
});
