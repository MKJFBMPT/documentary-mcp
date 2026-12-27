const RETRYABLE_STATUS = new Set([408, 425, 429]);

function isRetryableStatus(status) {
  return RETRYABLE_STATUS.has(status) || (status >= 500 && status <= 599);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logLocDetailAttempt({ attempt, durationMs, httpStatus = null, error = null, retrying }) {
  // This helper is currently used for LOC item-detail requests. Keep logs
  // metadata-only: never include authorization headers, query strings, or bodies.
  console.log(JSON.stringify({
    event: "loc_item_detail_attempt",
    stage: "item_detail",
    attempt,
    durationMs,
    httpStatus,
    outcome: error ? "error" : httpStatus >= 200 && httpStatus < 300 ? "success" : "http_response",
    errorName: error?.name ?? null,
    errorMessage: error ? String(error.message ?? error).slice(0, 180) : null,
    retrying
  }));
}

/**
 * Retry transient upstream failures with a small, bounded delay.
 * operation must create a fresh request/AbortSignal for each attempt.
 */
export async function fetchWithRetry(operation, {
  maxAttempts = 2,
  retryDelayMs = 200
} = {}) {
  const attempts = Math.max(1, Math.min(3, Math.floor(maxAttempts)));
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const startedAt = Date.now();
    try {
      const response = await operation(attempt);
      const durationMs = Date.now() - startedAt;
      const retrying = isRetryableStatus(response.status) && attempt < attempts;
      logLocDetailAttempt({
        attempt,
        durationMs,
        httpStatus: response.status,
        retrying
      });
      if (!isRetryableStatus(response.status) || attempt === attempts) {
        return { response, attempts: attempt };
      }
      await response.body?.cancel().catch(() => {});
      await wait(retryDelayMs * attempt);
    } catch (error) {
      lastError = error;
      const retrying = attempt < attempts;
      logLocDetailAttempt({
        attempt,
        durationMs: Date.now() - startedAt,
        error,
        retrying
      });
      if (!retrying) throw error;
      await wait(retryDelayMs * attempt);
    }
  }

  throw lastError ?? new Error("Request failed without a response.");
}
