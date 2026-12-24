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
  status: "success" | "failed" | "skipped";
  count: number;
  error?: string;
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
    .replace(/\\s+/g, " ")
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

function classifyRights(license: string | null, statement: string | null):
  "pending" | "restricted" | "unknown" {
  const text = (license ?? "") + " " + (statement ?? "");
  const lower = text.toLowerCase();
  if (!text.trim()) return "unknown";
  if (
    /non[- ]?commercial|\\bby-nc\\b|no derivatives|no-derivatives|\\bby-nd\\b|all rights reserved|permission required|not for reuse|not cleared|copyright restrictions apply/.test(lower)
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

async function fetchJson(url: URL, provider: string): Promise<Record<string, any>> {
  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "DocumentaryMCP/0.2 (https://github.com/MKJFBMPT/documentary-mcp)"
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    throw new Error(provider + " returned HTTP " + response.status);
  }
  return await response.json() as Record<string, any>;
}

async function searchOpenverse(query: string, limit: number): Promise<AssetCandidateDraft[]> {
  const url = new URL("https://api.openverse.org/v1/images/");
  url.searchParams.set("q", query);
  url.searchParams.set("page_size", String(limit));
  const data = await fetchJson(url, "Openverse");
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
): Promise<AssetCandidateDraft[]> {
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
  const data = await fetchJson(url, "Wikimedia Commons");
  const pages = Array.isArray(data.query?.pages)
    ? data.query.pages
    : Object.values(data.query?.pages ?? {}) as Array<Record<string, any>>;

  return (pages as Array<Record<string, any>>).flatMap((page) => {
    const info = Array.isArray(page.imageinfo) ? page.imageinfo[0] : null;
    if (!info) return [];
    const mimeType = cleanText(info.mime);
    const assetType = mimeType?.startsWith("video/") ? "video" :
      mimeType?.startsWith("image/") ? "image" : "unknown";
    if (mediaType !== "both" && assetType !== mediaType) return [];

    const ext = info.extmetadata as Record<string, unknown> | undefined;
    const licenseName = getExtValue(ext, "LicenseShortName");
    const licenseUrl = safeUrl(getExtValue(ext, "LicenseUrl"));
    const creator = getExtValue(ext, "Artist");
    const credit = getExtValue(ext, "Credit");
    const rightsStatement = getExtValue(ext, "UsageTerms") ??
      getExtValue(ext, "Copyrighted");
    const sourcePageUrl = safeUrl(info.descriptionurl);
    if (!sourcePageUrl) return [];

    return [{
      provider: "wikimedia_commons" as const,
      providerAssetId: String(page.title ?? page.pageid),
      title: cleanText(page.title)?.replace(/^File:/i, "") ?? "Untitled Commons file",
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
    }];
  });
}

async function searchLibraryOfCongress(
  query: string,
  mediaType: AssetMediaType,
  limit: number
): Promise<AssetCandidateDraft[]> {
  const formats: Array<{ slug: string; type: "image" | "video" }> = [];
  if (mediaType === "image" || mediaType === "both") formats.push({ slug: "photos", type: "image" });
  if (mediaType === "video" || mediaType === "both") formats.push({ slug: "film-and-videos", type: "video" });

  const batches = await Promise.all(formats.map(async (format) => {
    const url = new URL("https://www.loc.gov/" + format.slug + "/");
    url.searchParams.set("q", query);
    url.searchParams.set("fo", "json");
    url.searchParams.set("c", String(limit));
    url.searchParams.set("at", "results");
    const data = await fetchJson(url, "Library of Congress");
    return { format, results: Array.isArray(data.results) ? data.results : [] };
  }));

  return batches.flatMap(({ format, results }) => results.map((item: Record<string, any>) => {
    const sourcePageUrl = safeUrl(item.url) ?? safeUrl(item.id);
    if (!sourcePageUrl) return null;

    const rightsRaw = item.rights ?? item.rights_advisory ?? item.rights_statement ?? null;
    const rightsStatement = Array.isArray(rightsRaw)
      ? rightsRaw.map((entry) => cleanText(entry)).filter(Boolean).join("; ")
      : cleanText(rightsRaw);
    const thumbnailUrl = safeUrl(item.image_url);
    const contributors = Array.isArray(item.contributors)
      ? item.contributors.map((entry: unknown) => cleanText(entry)).filter(Boolean).join("; ")
      : cleanText(item.contributor);

    return {
      provider: "library_of_congress" as const,
      providerAssetId: String(item.id ?? sourcePageUrl),
      title: cleanText(item.title) ?? "Untitled Library of Congress item",
      description: cleanText(item.description),
      assetType: format.type,
      sourcePageUrl,
      mediaUrl: null,
      thumbnailUrl,
      creator: contributors,
      sourceDate: cleanText(item.date),
      licenseName: null,
      licenseUrl: null,
      rightsStatement,
      attributionText: "Library of Congress" + (contributors ? "; " + contributors : ""),
      rightsStatus: classifyRights(null, rightsStatement),
      width: null,
      height: null,
      fileSizeBytes: null,
      mimeType: null,
      durationSeconds: null,
      providerMetadata: {
        collection: cleanText(item.partof),
        accessRestricted: Boolean(item.access_restricted),
        resourceCount: Array.isArray(item.resources) ? item.resources.length : null
      }
    } satisfies AssetCandidateDraft;
  }).filter(Boolean) as AssetCandidateDraft[]);
}

export async function discoverAssetCandidates(input: {
  query: string;
  mediaType: AssetMediaType;
  providers: AssetProvider[];
  limitPerSource: number;
}): Promise<AssetDiscoveryResult> {
  const candidates: AssetCandidateDraft[] = [];
  const providers: Record<string, ProviderStatus> = {};

  const tasks: Array<{ name: string; run: () => Promise<AssetCandidateDraft[]> }> = [];

  if (input.providers.includes("openverse") && input.mediaType !== "video") {
    tasks.push({ name: "openverse", run: () => searchOpenverse(input.query, input.limitPerSource) });
  } else if (input.providers.includes("openverse")) {
    providers.openverse = { status: "skipped", count: 0, error: "Openverse image discovery is not used for a video-only search." };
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
      providers[name] = { status: "success", count: result.value.length };
      candidates.push(...result.value);
    } else {
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
      providers[name] = { status: "failed", count: 0, error: message.slice(0, 500) };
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
