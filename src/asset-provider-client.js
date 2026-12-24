export const DOCUMENTARY_MCP_USER_AGENT =
  "DocumentaryMCPBot/0.3 (https://github.com/MKJFBMPT/documentary-mcp)";

export function providerHeaders(extra = {}) {
  return {
    Accept: "application/json",
    "User-Agent": DOCUMENTARY_MCP_USER_AGENT,
    ...extra
  };
}

export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) ? Math.max(0, Math.ceil(seconds * 1000)) : null;
  }
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - nowMs) : null;
}

export function createProviderCooldownGuard({
  provider,
  readCooldownUntil,
  writeCooldownUntil,
  now = () => Date.now()
}) {
  return {
    async assertAvailable() {
      const cooldownUntil = Number(await readCooldownUntil());
      if (Number.isFinite(cooldownUntil) && cooldownUntil > now()) {
        const retryAfterMs = cooldownUntil - now();
        const error = new Error(
          provider + " request blocked by server-side cooldown; retry after " +
          Math.ceil(retryAfterMs / 1000) + " seconds."
        );
        error.name = "ProviderCooldownError";
        error.retryAt = cooldownUntil;
        error.retryAfterMs = retryAfterMs;
        throw error;
      }
    },
    async recordRetryAfter(headerValue, fallbackSeconds = 60) {
      const durationMs = parseRetryAfterMs(headerValue, now()) ?? fallbackSeconds * 1000;
      const retryAt = now() + durationMs;
      await writeCooldownUntil(retryAt, Math.ceil(durationMs / 1000));
      return retryAt;
    }
  };
}

export function createOpenverseTokenProvider({
  clientId,
  clientSecret,
  fetchImpl = fetch,
  now = () => Date.now(),
  onRateLimit = async () => {}
}) {
  let cachedToken = null;
  let expiresAt = 0;

  return async function getAccessToken() {
    if (!clientId && !clientSecret) return null;
    if (!clientId || !clientSecret) {
      throw new Error("Openverse authentication requires both OPENVERSE_CLIENT_ID and OPENVERSE_CLIENT_SECRET.");
    }
    if (cachedToken && now() < expiresAt) return cachedToken;

    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret
    });
    const response = await fetchImpl("https://api.openverse.org/v1/auth_tokens/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) {
      const retryAfter = response.headers.get("retry-after");
      if (response.status === 429) await onRateLimit(retryAfter);
      throw new Error(
        "Openverse token request returned HTTP " + response.status +
        (retryAfter ? " (Retry-After: " + retryAfter + " seconds)" : "")
      );
    }

    const data = await response.json();
    if (typeof data.access_token !== "string" || !data.access_token) {
      throw new Error("Openverse token response did not contain an access_token.");
    }
    const expiresIn = Number(data.expires_in);
    const safeLifetimeMs = (Number.isFinite(expiresIn) && expiresIn > 120 ? expiresIn - 60 : 300) * 1000;
    cachedToken = data.access_token;
    expiresAt = now() + safeLifetimeMs;
    return cachedToken;
  };
}
