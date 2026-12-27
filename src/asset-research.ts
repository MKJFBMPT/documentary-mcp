import { env } from "cloudflare:workers";
import { createOpenverseTokenProvider, createProviderCooldownGuard, providerHeaders } from "./asset-provider-client.js";
import { fetchWithRetry } from "./retry-fetch.js";
import { buildLocItemDetailUrl, collectLocImageVariants, describeLocImageVariants, locCandidateDimensions, locPreviewThumbnailUrl, selectLocImageVariants } from "./loc-image-policy.js";
export type AssetMediaType = "image" | "video" | "both";
export type AssetProvider = "openverse" | "wikimedia_commons" | "library_of_congress";

export interface AssetCandidateDraft {
  provider: AssetProvider;
  providerAssetId: string;
  title: string;
  description: string | null;
  assetType: "image" | "video" | "unknown";
  sourcePageUrl: string;
  mediaUrl: string | null;
  thumbnailUrl: string | null;
  creator: string | null;
  sourceDate: string | null;
  licenseName: string | null;
  licenseUrl: string | null;
  rightsStatement: string | null;
  attributionText: string | null;
  rightsStatus: "pending" | "restricted" | "unknown";
  width: number | null;
  height: number | null;
  fileSizeBytes: number | null;
  mimeType: string | null;
  durationSeconds: number | null;
  providerMetadata: Record<string, unknown>;
}

export interface ProviderStatus {
  status: "success" | "partial" | "failed" | "skipped";
  count: number;
  error?: string;
  diagnostics?: Record<string, unknown>;
}

interface ProviderSearchResult {
  candidates: AssetCandidateDraft[];
  status: "success" | "partial" | "failed";
  error?: string;
  diagnostics?: Record<string, unknown>;
}

export interface AssetDiscoveryResult {
  candidates: AssetCandidateDraft[];
  providers: Record<string, ProviderStatus>;
}

function cleanText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 3000) : null;
}

function safeUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function asNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

function safeLocUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let candidate = value.trim();
  if (candidate.startsWith("//")) candidate = "https:" + candidate;
  if (candidate.startsWith("http://")) {
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname === "loc.gov" || parsed.hostname.endsWith(".loc.gov")) {
        candidate = "https://" + candidate.slice("http://".length);
      }
    } catch {
      return null;
    }
  }
  return safeUrl(candidate);
}

function locImageDimensions(value: string | null): { width: number | null; height: number | null } {
  if (!value) return { width: null, height: null };
  const width = /(?:[?#&])w=(\d+)/i.exec(value);
  const height = /(?:[?#&])h=(\d+)/i.exec(value);
  return {
    width: width ? asNumber(width[1]) : null,
    height: height ? asNumber(height[1]) : null
  };
}

function locMimeType(value: string | null): string | null {
  if (!value) return null;
  const pathname = value.split(/[?#]/, 1)[0].toLowerCase();
  const extension = /\.([a-z0-9]+)$/.exec(pathname)?.[1];
  const mimeTypes: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    tif: "image/tiff",
    tiff: "image/tiff"
  };
  return extension ? mimeTypes[extension] ?? null : null;
}

function classifyRights(license: string | null, statement: string | null):
  "pending" | "restricted" | "unknown" {
  const text = (license ?? "") + " " + (statement ?? "");
  const lower = text.toLowerCase();
  if (!text.trim()) return "unknown";
  if (
    /non[- ]?commercial|by-nc|no derivatives|no-derivatives|by-nd|all rights reserved|permission required|not for reuse|not cleared|copyright restrictions apply/.test(lower)
  ) {
    return "restricted";
  }
  return "pending";
}

function getExtValue(ext: Record<string, unknown> | undefined, key: string): string | null {
  const value = ext?.[key];
  if (value && typeof value === "object" && "value" in value) {
    return cleanText((value as { value: unknown }).value);
  }
  return cleanText(value);
}

const providerEnv = env as typeof env & {
  OPENVERSE_CLIENT_ID?: string;
  OPENVERSE_CLIENT_SECRET?: string;
};
const openverseRateLimitGuard = createProviderCooldownGuard({
  provider: "Openverse",
  readCooldownUntil: async () => {
    const row = await env.DB.prepare(
      "SELECT cooldown_until_ms FROM provider_rate_limits WHERE provider = ?"
    ).bind("openverse").first<{ cooldown_until_ms: number }>();
    return row?.cooldown_until_ms ?? 0;
  },
  writeCooldownUntil: async (cooldownUntil, retryAfterSeconds) => {
    await env.DB.prepare(
      "INSERT INTO provider_rate_limits (provider, cooldown_until_ms, retry_after_seconds, last_status_code, updated_at) " +
      "VALUES (?, ?, ?, 429, ?) ON CONFLICT(provider) DO UPDATE SET " +
      "cooldown_until_ms = MAX(provider_rate_limits.cooldown_until_ms, excluded.cooldown_until_ms), " +
      "retry_after_seconds = CASE WHEN excluded.cooldown_until_ms >= provider_rate_limits.cooldown_until_ms " +
      "THEN excluded.retry_after_seconds ELSE provider_rate_limits.retry_after_seconds END, " +
      "last_status_code = 429, updated_at = excluded.updated_at"
    ).bind(
      "openverse",
      cooldownUntil,
      retryAfterSeconds,
      new Date().toISOString()
    ).run();
  }
});
const getOpenverseAccessToken = createOpenverseTokenProvider({
  clientId: providerEnv.OPENVERSE_CLIENT_ID,
  clientSecret: providerEnv.OPENVERSE_CLIENT_SECRET,
  onRateLimit: (retryAfter) => openverseRateLimitGuard.recordRetryAfter(retryAfter)
});

async function fetchJson(
  url: URL,
  provider: string,
  timeoutMs = 12000,
  extraHeaders: Record<string, string> = {}
): Promise<Record<string, any>> {
  const response = await fetch(url, {
    headers: providerHeaders(extraHeaders),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    if (provider === "Openverse" && response.status === 429) {
      await openverseRateLimitGuard.recordRetryAfter(retryAfter);
    }
    throw new Error(
      provider + " returned HTTP " + response.status +
      (retryAfter ? " (Retry-After: " + retryAfter + " seconds)" : "")
    );
  }
  const data = await response.json() as Record<string, any>;
  if (data.error) {
    const apiError = data.error as Record<string, unknown>;
    throw new Error(
      provider + " API error " + String(apiError.code ?? "unknown") +
      ": " + String(apiError.info ?? apiError.message ?? "Unspecified API error")
    );
  }
  return data;
}

async function searchOpenverse(query: string, limit: number): Promise<AssetCandidateDraft[]> {
  await openverseRateLimitGuard.assertAvailable();
  const url = new URL("https://api.openverse.org/v1/images/");
  url.searchParams.set("q", query);
  url.searchParams.set("page_size", String(limit));
  const accessToken = await getOpenverseAccessToken();
  const data = await fetchJson(
    url,
    "Openverse",
    12000,
    accessToken ? { Authorization: "Bearer " + accessToken } : {}
  );
  const results = Array.isArray(data.results) ? data.results : [];

  return results.map((item: Record<string, any>) => {
    const licenseName = [cleanText(item.license), cleanText(item.license_version)]
      .filter(Boolean).join(" ") || null;
    const licenseUrl = safeUrl(item.license_url);
    const sourcePageUrl = safeUrl(item.foreign_landing_url) ?? safeUrl(item.detail_url);
    const mediaUrl = safeUrl(item.url);
    const thumbnailUrl = safeUrl(item.thumbnail);
    if (!sourcePageUrl) return null;

    return {
      provider: "openverse" as const,
      providerAssetId: String(item.id ?? item.url ?? sourcePageUrl),
      title: cleanText(item.title) ?? "Untitled Openverse image",
      description: cleanText(item.description),
      assetType: "image" as const,
      sourcePageUrl,
      mediaUrl,
      thumbnailUrl,
      creator: cleanText(item.creator),
      sourceDate: null,
      licenseName,
      licenseUrl,
      rightsStatement: licenseName ? "Openverse catalog license metadata; verify on the original source page." : null,
      attributionText: cleanText(item.attribution),
      rightsStatus: classifyRights(licenseName, null),
      width: asNumber(item.width),
      height: asNumber(item.height),
      fileSizeBytes: asNumber(item.filesize),
      mimeType: cleanText(item.filetype),
      durationSeconds: null,
      providerMetadata: {
        source: cleanText(item.source),
        provider: cleanText(item.provider),
        category: cleanText(item.category)
      }
    } satisfies AssetCandidateDraft;
  }).filter(Boolean) as AssetCandidateDraft[];
}

async function searchWikimedia(
  query: string,
  mediaType: AssetMediaType,
  limit: number
): Promise<ProviderSearchResult> {
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", query);
  url.searchParams.set("gsrnamespace", "6");
  url.searchParams.set("gsrlimit", String(limit));
  url.searchParams.set("prop", "imageinfo");
  url.searchParams.set("iiprop", "url|size|mime|extmetadata");
  url.searchParams.set("iiurlwidth", "420");
  url.searchParams.set("format", "json");
  url.searchParams.set("formatversion", "2");
  // Ask MediaWiki to shed load rather than serving stale/high-lag results.
  url.searchParams.set("maxlag", "5");

  let data: Record<string, any>;
  try {
    data = await fetchJson(url, "Wikimedia Commons");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      candidates: [],
      status: "failed",
      error: message.slice(0, 500),
      diagnostics: {
        failureStage: "api_request",
        apiError: message.slice(0, 300),
        searchBackend: "Wikimedia Commons MediaWiki Action API"
      }
    };
  }
  const rawPages = data.query?.pages;
  if (!rawPages) {
    const message =
      "Wikimedia Commons response had no query.pages. Top-level fields: " +
      Object.keys(data).slice(0, 12).join(", ");
    return {
      candidates: [],
      status: "failed",
      error: message,
      diagnostics: {
        failureStage: "response_normalization",
        topLevelFields: Object.keys(data).slice(0, 12)
      }
    };
  }

  const pages = Array.isArray(rawPages)
    ? rawPages
    : Object.values(rawPages) as Array<Record<string, any>>;
  let pagesWithImageInfo = 0;
  let missingSourcePageUrl = 0;
  let filteredByMediaType = 0;

  const candidates = (pages as Array<Record<string, any>>).flatMap((page) => {
    const info = Array.isArray(page.imageinfo) ? page.imageinfo[0] : null;
    if (!info) return [];
    pagesWithImageInfo += 1;

    const mimeType = cleanText(info.mime);
    const assetType = mimeType?.startsWith("video/") ? "video" :
      mimeType?.startsWith("image/") ? "image" : "unknown";
    if (mediaType !== "both" && assetType !== mediaType) {
      filteredByMediaType += 1;
      return [];
    }

    const ext = info.extmetadata as Record<string, unknown> | undefined;
    const licenseName = getExtValue(ext, "LicenseShortName");
    const licenseUrl = safeUrl(getExtValue(ext, "LicenseUrl"));
    const creator = getExtValue(ext, "Artist");
    const credit = getExtValue(ext, "Credit");
    const rightsStatement = getExtValue(ext, "UsageTerms") ??
      getExtValue(ext, "Copyrighted");
    const title = String(page.title ?? "File:Untitled");
    const fallbackTitleUrl =
      "https://commons.wikimedia.org/wiki/" +
      encodeURIComponent(title.replace(/ /g, "_"));
    const sourcePageUrl = safeUrl(info.descriptionurl) ?? safeUrl(fallbackTitleUrl);
    if (!sourcePageUrl) {
      missingSourcePageUrl += 1;
      return [];
    }

    return [{
      provider: "wikimedia_commons" as const,
      providerAssetId: String(page.pageid ?? title),
      title: cleanText(title)?.replace(/^File:/i, "") ?? "Untitled Commons file",
      description: getExtValue(ext, "ImageDescription"),
      assetType,
      sourcePageUrl,
      mediaUrl: safeUrl(info.url),
      thumbnailUrl: safeUrl(info.thumburl),
      creator,
      sourceDate: getExtValue(ext, "DateTimeOriginal"),
      licenseName,
      licenseUrl,
      rightsStatement,
      attributionText: credit ?? creator,
      rightsStatus: classifyRights(licenseName, rightsStatement),
      width: asNumber(info.width),
      height: asNumber(info.height),
      fileSizeBytes: asNumber(info.size),
      mimeType,
      durationSeconds: null,
      providerMetadata: {
        pageId: page.pageid ?? null,
        attributionRequired: getExtValue(ext, "AttributionRequired"),
        restrictions: getExtValue(ext, "Restrictions")
      }
    } satisfies AssetCandidateDraft];
  });

  const warnings = data.warnings ? Object.keys(data.warnings) : [];
  const parseIssue = pages.length > 0 && candidates.length === 0;
  return {
    candidates,
    status: parseIssue ? "partial" : "success",
    error: parseIssue
      ? "Search returned file pages but none could be normalized; inspect diagnostics."
      : undefined,
    diagnostics: {
      rawPageCount: pages.length,
      pagesWithImageInfo,
      candidateCount: candidates.length,
      filteredByMediaType,
      missingSourcePageUrl,
      apiWarnings: warnings
    }
  };
}

async function searchLibraryOfCongress(
  query: string,
  mediaType: AssetMediaType,
  limit: number
): Promise<ProviderSearchResult> {
  const formats: Array<{ slug: string; type: "image" | "video" }> = [];
  if (mediaType === "image" || mediaType === "both") formats.push({ slug: "photos", type: "image" });
  if (mediaType === "video" || mediaType === "both") formats.push({ slug: "film-and-videos", type: "video" });

  const batches = await Promise.allSettled(formats.map(async (format) => {
    const url = new URL("https://www.loc.gov/" + format.slug + "/");
    url.searchParams.set("q", query);
    url.searchParams.set("fo", "json");
    url.searchParams.set("at", "results,pagination");
    url.searchParams.set("c", String(limit));
    const startedAt = Date.now();
    // Two bounded attempts fit within common MCP client deadlines while
    // allowing a transient LOC timeout/network failure to recover.
    const timeoutMs = 12000;
    const cacheHeadersFor = (headers: Headers) => ({
      age: headers.get("age"),
      cacheControl: headers.get("cache-control"),
      etag: headers.get("etag"),
      lastModified: headers.get("last-modified"),
      via: headers.get("via"),
      xCache: headers.get("x-cache")
    });
    let lastError: unknown = null;
    let lastHttpStatus: number | null = null;
    let lastCacheHeaders: ReturnType<typeof cacheHeadersFor> | null = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const attemptStartedAt = Date.now();
      try {
        const requestStartedAt = Date.now();
        let response: Response;
        try {
          response = await fetch(url, {
            headers: providerHeaders(),
            signal: AbortSignal.timeout(timeoutMs)
          });
          console.log(JSON.stringify({
            event: "loc_upstream_headers",
            stage: "search",
            endpoint: "/" + format.slug + "/",
            attempt,
            msToHeaders: Date.now() - requestStartedAt,
            httpStatus: response.status
          }));
        } catch (error) {
          console.log(JSON.stringify({
            event: "loc_upstream_failure",
            stage: "search",
            endpoint: "/" + format.slug + "/",
            attempt,
            msToFailure: Date.now() - requestStartedAt,
            error: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240)
          }));
          throw error;
        }
        lastHttpStatus = response.status;
        lastCacheHeaders = cacheHeadersFor(response.headers);
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new Error("Library of Congress " + format.slug + " returned HTTP " +
            response.status + (body ? ": " + body.slice(0, 160) : ""));
        }
        const data = await response.json() as Record<string, any>;
        console.log(JSON.stringify({
          event: "loc_upstream_complete",
          stage: "search",
          endpoint: "/" + format.slug + "/",
          attempt,
          msTotal: Date.now() - requestStartedAt,
          httpStatus: response.status,
          resultCount: Array.isArray(data.results) ? data.results.length : null
        }));
        if (!Array.isArray(data.results)) {
          throw new Error("Library of Congress " + format.slug + " response had no results array.");
        }
        return {
          format,
          results: data.results as Array<Record<string, any>>,
          elapsedMs: Date.now() - startedAt,
          attemptDurationMs: Date.now() - attemptStartedAt,
          timeoutMs,
          attempts: attempt,
          httpStatus: response.status,
          cacheHeaders: lastCacheHeaders
        };
      } catch (cause) {
        lastError = cause;
        if (attempt < 2) continue;
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    const error = new Error(message) as Error & {
      elapsedMs?: number;
      timeoutMs?: number;
      failureType?: string;
      endpoint?: string;
      attempts?: number;
      httpStatus?: number | null;
      cacheHeaders?: ReturnType<typeof cacheHeadersFor> | null;
    };
    error.elapsedMs = Date.now() - startedAt;
    error.timeoutMs = timeoutMs;
    error.failureType = /timed out|abort/i.test(message) ? "timeout" : "request_error";
    error.endpoint = url.toString();
    error.attempts = 2;
    error.httpStatus = lastHttpStatus;
    error.cacheHeaders = lastCacheHeaders;
    throw error;
  }));

  const successfulBatches: Array<{
    format: { slug: string; type: "image" | "video" };
    results: Array<Record<string, any>>;
    elapsedMs: number;
    timeoutMs: number;
    attempts: number;
    httpStatus: number;
    cacheHeaders: { age: string | null; cacheControl: string | null; etag: string | null; lastModified: string | null; via: string | null; xCache: string | null };
  }> = [];
  const formatDiagnostics: Record<string, unknown> = {};
  const failures: string[] = [];

  batches.forEach((result, index) => {
    const format = formats[index];
    if (result.status === "fulfilled") {
      successfulBatches.push(result.value);
      const imageUrlCounts = result.value.results.reduce((counts, item) => {
        if (collectLocImageVariants(item).length > 0) counts.withUsableImageVariant += 1;
        else counts.withoutUsableImageVariant += 1;
        return counts;
      }, { withUsableImageVariant: 0, withoutUsableImageVariant: 0 });
      formatDiagnostics[format.slug] = {
        status: "success",
        rawResultCount: result.value.results.length,
        ...imageUrlCounts,
        elapsedMs: result.value.elapsedMs,
        timeoutMs: result.value.timeoutMs,
        attempts: result.value.attempts,
        httpStatus: result.value.httpStatus,
        cacheHeaders: result.value.cacheHeaders
      };
    } else {
      const failure = result.reason instanceof Error
        ? result.reason as Error & { elapsedMs?: number; timeoutMs?: number; failureType?: string; endpoint?: string; attempts?: number; httpStatus?: number | null; cacheHeaders?: Record<string, string | null> | null }
        : new Error(String(result.reason));
      const message = failure.message;
      failures.push(format.slug + ": " + message);
      formatDiagnostics[format.slug] = {
        status: "failed",
        failureType: failure.failureType ?? "request_error",
        elapsedMs: failure.elapsedMs ?? null,
        timeoutMs: failure.timeoutMs ?? null,
        attempts: failure.attempts ?? 1,
        httpStatus: failure.httpStatus ?? null,
        cacheHeaders: failure.cacheHeaders ?? null,
        endpoint: failure.endpoint ?? null,
        error: message.slice(0, 300)
      };
    }
  });

  if (successfulBatches.length === 0 && failures.length > 0) {
    return {
      candidates: [],
      status: "failed",
      error: ("All Library of Congress searches failed. " + failures.join("; ")).slice(0, 500),
      diagnostics: {
        formats: formatDiagnostics,
        candidateCount: 0,
        failureMode: "all_formats_failed"
      }
    };
  }

  const candidates: AssetCandidateDraft[] = [];
  const itemDiagnostics: Array<Record<string, unknown>> = [];
  const detailTargets = successfulBatches.flatMap(({ results }) =>
    results.map((item) => ({ item, url: buildLocItemDetailUrl(item) }))
      .filter((entry): entry is { item: Record<string, any>; url: string } => Boolean(entry.url))
  );
  const detailResults = await Promise.all(detailTargets.map(async ({ item, url }) => {
    const startedAt = Date.now();
    let attempts = 0;
    try {
      const fetched = await fetchWithRetry(
        async (attempt) => {
          const requestStartedAt = Date.now();
          try {
            const response = await fetch(new URL(url), {
              headers: providerHeaders(),
              signal: AbortSignal.timeout(8000)
            });
            console.log(JSON.stringify({
              event: "loc_upstream_headers",
              stage: "item_detail",
              endpoint: new URL(url).pathname,
              itemId: String(item.id ?? ""),
              attempt,
              msToHeaders: Date.now() - requestStartedAt,
              httpStatus: response.status
            }));
            return response;
          } catch (error) {
            console.log(JSON.stringify({
              event: "loc_upstream_failure",
              stage: "item_detail",
              endpoint: new URL(url).pathname,
              itemId: String(item.id ?? ""),
              attempt,
              msToFailure: Date.now() - requestStartedAt,
              error: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240)
            }));
            throw error;
          }
        },
        { maxAttempts: 2, retryDelayMs: 250 }
      );
      const response = fetched.response;
      attempts = fetched.attempts;
      const cacheHeaders = {
        age: response.headers.get("age"),
        cacheControl: response.headers.get("cache-control"),
        etag: response.headers.get("etag"),
        lastModified: response.headers.get("last-modified"),
        via: response.headers.get("via"),
        xCache: response.headers.get("x-cache")
      };
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        return [item, {
          status: "failed" as const, variants: [], httpStatus: response.status,
          durationMs: Date.now() - startedAt, attempts, cacheHeaders,
          error: ("Library of Congress item detail returned HTTP " + response.status +
            (body ? ": " + body.slice(0, 160) : "")).slice(0, 300)
        }] as const;
      }
      const details = await response.json() as Record<string, any>;
      console.log(JSON.stringify({
        event: "loc_upstream_complete",
        stage: "item_detail",
        endpoint: new URL(url).pathname,
        itemId: String(item.id ?? ""),
        attempt: fetched.attempts,
        msTotal: Date.now() - startedAt,
        httpStatus: response.status
      }));
      return [item, {
        status: "success" as const, variants: collectLocImageVariants(details),
        httpStatus: response.status, durationMs: Date.now() - startedAt, attempts, cacheHeaders
      }] as const;
    } catch (error) {
      console.log(JSON.stringify({
        event: "loc_upstream_complete",
        stage: "item_detail",
        endpoint: new URL(url).pathname,
        itemId: String(item.id ?? ""),
        attempt: attempts || 2,
        msTotal: Date.now() - startedAt,
        httpStatus: null,
        error: error instanceof Error ? error.message.slice(0, 240) : String(error).slice(0, 240)
      }));
      return [item, {
        status: "failed" as const, variants: [], httpStatus: null,
        durationMs: Date.now() - startedAt, attempts: attempts || 2, cacheHeaders: null,
        error: error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)
      }] as const;
    }
  }));
  const detailResultByItem = new Map(detailResults);
  const itemDetailLookups = detailTargets.length;
  const itemDetailLookupFailures = detailResults.filter(([, result]) => result.status === "failed").length;

  for (const { format, results } of successfulBatches) {
    for (const item of results) {
      const sourcePageUrl = safeLocUrl(item.url) ?? safeLocUrl(item.id);
      if (!sourcePageUrl) continue;
      const itemDetailUrl = buildLocItemDetailUrl(item);

      // Search results can expose only a small preview. The item endpoint also
      // exposes resource file URLs and dimensions, so consult it before
      // treating a low-resolution preview as the downloadable media source.
      const summaryVariants = collectLocImageVariants(item);
      const detailResult = detailResultByItem.get(item);
      const detailVariants: ReturnType<typeof collectLocImageVariants> = detailResult?.variants ?? [];
      const allImageVariants = [...summaryVariants, ...detailVariants];
      const imageVariants = selectLocImageVariants(allImageVariants);
      const detailLookup = detailResult?.status ?? (itemDetailUrl ? "not_started" : "no_item_endpoint");
      const itemImageDiagnostics = {
        itemId: String(item.id ?? item.url ?? sourcePageUrl),
        title: cleanText(item.title) ?? "Untitled Library of Congress item",
        sourcePageUrl,
        detailUrl: itemDetailUrl,
        detailLookup,
        detailLookupHttpStatus: detailResult?.httpStatus ?? null,
        detailLookupDurationMs: detailResult?.durationMs ?? null,
        detailLookupAttempts: detailResult?.attempts ?? null,
        detailLookupCacheHeaders: detailResult?.cacheHeaders ?? null,
        detailLookupError: detailResult?.error ?? null,
        searchResultImageLinks: describeLocImageVariants(summaryVariants, summaryVariants.some((entry) => entry.url === imageVariants.mediaUrl) ? imageVariants.mediaUrl : null),
        itemDetailImageLinks: describeLocImageVariants(detailVariants, detailVariants.some((entry) => entry.url === imageVariants.mediaUrl) ? imageVariants.mediaUrl : null),
        selectedMediaUrl: imageVariants.mediaUrl,
        selectionResult: imageVariants.mediaUrl
          ? "full_resolution_image_found"
          : detailResult?.status === "failed"
            ? (detailResult.httpStatus
                ? "item_detail_lookup_failed_http_" + detailResult.httpStatus
                : "item_detail_lookup_failed")
            : allImageVariants.length
              ? "only_preview_or_unknown_size_images_found"
              : "no_usable_image_file_link_found"
      };
      itemDiagnostics.push(itemImageDiagnostics);

      // Do not surface collection/landing pages as image candidates when no
      // usable image file exists, but retain their diagnostics for audit.
      if (format.type === "image" && !imageVariants.thumbnailUrl && !imageVariants.mediaUrl) continue;

      const thumbnailUrl = format.type === "video"
        ? (imageVariants.mediaUrl ?? imageVariants.thumbnailUrl)
        : locPreviewThumbnailUrl(imageVariants.thumbnailUrl) ?? imageVariants.thumbnailUrl;
      const mediaUrl = format.type === "image" ? imageVariants.mediaUrl : null;
      const dimensions = locCandidateDimensions({
        assetType: format.type,
        mediaUrl,
        mediaWidth: imageVariants.width,
        mediaHeight: imageVariants.height,
        thumbnailUrl
      });

      const rightsRaw = item.rights ?? item.rights_advisory ?? item.rights_statement ?? null;
      const rightsStatement = Array.isArray(rightsRaw)
        ? rightsRaw.map((entry: unknown) => cleanText(entry)).filter(Boolean).join("; ")
        : cleanText(rightsRaw);
      const contributors = Array.isArray(item.contributors)
        ? item.contributors.map((entry: unknown) => cleanText(entry)).filter(Boolean).join("; ")
        : cleanText(item.contributor ?? item.contributor_names);

      candidates.push({
        provider: "library_of_congress",
        providerAssetId: String(item.id ?? sourcePageUrl),
        title: cleanText(item.title) ?? "Untitled Library of Congress item",
        description: cleanText(item.description),
        assetType: format.type,
        sourcePageUrl,
        mediaUrl,
        thumbnailUrl,
        creator: contributors,
        sourceDate: cleanText(item.date),
        licenseName: null,
        licenseUrl: null,
        rightsStatement,
        attributionText: "Library of Congress" + (contributors ? "; " + contributors : ""),
        rightsStatus: classifyRights(null, rightsStatement),
        width: dimensions.width,
        height: dimensions.height,
        fileSizeBytes: null,
        mimeType: format.type === "image" ? locMimeType(mediaUrl) : null,
        durationSeconds: null,
        providerMetadata: {
          collection: cleanText(item.partof),
          accessRestricted: Boolean(item.access_restricted),
          resourceCount: Array.isArray(item.resources) ? item.resources.length : null,
          imageVariantCount: allImageVariants.length,
          imageLookup: itemImageDiagnostics,
          detailLookup
        }
      });
    }
  }


  return {
    candidates,
    status: failures.length > 0 ? "partial" : "success",
    error: failures.length > 0 ? failures.join("; ").slice(0, 500) : undefined,
    diagnostics: {
      formats: formatDiagnostics,
      candidateCount: candidates.length,
      candidatesWithThumbnail: candidates.filter((candidate) => Boolean(candidate.thumbnailUrl)).length,
      candidatesWithMediaUrl: candidates.filter((candidate) => Boolean(candidate.mediaUrl)).length,
      itemDetailLookups,
      itemDetailLookupFailures,
      items: itemDiagnostics,
      candidatesWithoutFullResolutionMedia: candidates.filter((candidate) =>
        candidate.assetType === "image" && !candidate.mediaUrl
      ).length,
      videoCandidatesWithPoster: candidates.filter((candidate) =>
        candidate.assetType === "video" && Boolean(candidate.thumbnailUrl)
      ).length,
      videoCandidatesWithoutPoster: candidates.filter((candidate) =>
        candidate.assetType === "video" && !candidate.thumbnailUrl
      ).length
    }
  };
}

export async function discoverAssetCandidates(input: {
  query: string;
  mediaType: AssetMediaType;
  providers: AssetProvider[];
  limitPerSource: number;
}): Promise<AssetDiscoveryResult> {
  const candidates: AssetCandidateDraft[] = [];
  const providers: Record<string, ProviderStatus> = {};

  const tasks: Array<{ name: string; run: () => Promise<ProviderSearchResult> }> = [];

  if (input.providers.includes("openverse") && input.mediaType !== "video") {
    tasks.push({
      name: "openverse",
      run: async () => {
        const found = await searchOpenverse(input.query, input.limitPerSource);
        return {
          candidates: found,
          status: "success",
          diagnostics: { candidateCount: found.length }
        };
      }
    });
  } else if (input.providers.includes("openverse")) {
    providers.openverse = {
      status: "skipped",
      count: 0,
      error: "Openverse image discovery is not used for a video-only search."
    };
  }

  if (input.providers.includes("wikimedia_commons")) {
    tasks.push({
      name: "wikimedia_commons",
      run: () => searchWikimedia(input.query, input.mediaType, input.limitPerSource)
    });
  }

  if (input.providers.includes("library_of_congress")) {
    tasks.push({
      name: "library_of_congress",
      run: () => searchLibraryOfCongress(input.query, input.mediaType, input.limitPerSource)
    });
  }

  const results = await Promise.allSettled(tasks.map((task) => task.run()));
  results.forEach((result, index) => {
    const name = tasks[index].name;
    if (result.status === "fulfilled") {
      providers[name] = {
        status: result.value.status,
        count: result.value.candidates.length,
        error: result.value.error,
        diagnostics: result.value.diagnostics
      };
      candidates.push(...result.value.candidates);
    } else {
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
      const failure = result.reason instanceof Error
        ? result.reason as Error & { retryAt?: number; retryAfterMs?: number }
        : null;
      providers[name] = {
        status: "failed",
        count: 0,
        error: message.slice(0, 500),
        diagnostics: failure?.retryAt
          ? {
              cooldownUntil: new Date(failure.retryAt).toISOString(),
              retryAfterSeconds: Math.ceil((failure.retryAfterMs ?? 0) / 1000),
              preventedUpstreamRequest: true
            }
          : undefined
      };
    }
  });

  const seen = new Set<string>();
  const unique = candidates.filter((candidate) => {
    const key = candidate.provider + ":" + candidate.providerAssetId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { candidates: unique, providers };
}
