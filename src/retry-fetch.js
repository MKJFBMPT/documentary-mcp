const RETRYABLE_STATUS = new Set([408, 425, 429]);

function isRetryableStatus(status) {
  return RETRYABLE_STATUS.has(status) || (status >= 500 && status <= 599);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    try {
      const response = await operation(attempt);
      if (!isRetryableStatus(response.status) || attempt === attempts) {
        return { response, attempts: attempt };
      }
      await response.body?.cancel().catch(() => {});
      await wait(retryDelayMs * attempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts) throw error;
      await wait(retryDelayMs * attempt);
    }
  }

  throw lastError ?? new Error("Request failed without a response.");
}
