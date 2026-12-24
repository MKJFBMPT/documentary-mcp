export type AcquisitionProvider = "openverse" | "wikimedia_commons" | "library_of_congress";

export class AssetAcquisitionError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly blocked = false
  ) {
    super(message);
    this.name = "AssetAcquisitionError";
  }
}

const IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp"
]);

const VIDEO_MIME_TYPES = new Set([
  "video/mp4",
  "video/webm"
]);

function isIpLiteral(hostname: string): boolean {
  const value = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return value.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value);
}

function normalizeAllowedUrl(provider: AcquisitionProvider, rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AssetAcquisitionError("Stored media URL is malformed.", "invalid_media_url", true);
  }

  const hostname = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    isIpLiteral(hostname) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new AssetAcquisitionError("Media URL does not meet the HTTPS/public-host policy.", "unsafe_media_url", true);
  }

  // Allow only the stable media hosts used by the first v0.3 acquisition adapters.
  // Openverse exposes third-party media URLs across many hosts; it stays blocked
  // until a separately reviewed provider-host policy is implemented.
  const allowed =
    (provider === "library_of_congress" && hostname === "tile.loc.gov") ||
    (provider === "wikimedia_commons" && hostname === "upload.wikimedia.org");

  if (!allowed) {
    throw new AssetAcquisitionError(
      "This provider media host is not enabled for controlled acquisition.",
      "provider_host_not_allowlisted",
      true
    );
  }

  url.hash = "";
  return url;
}

function startsWithBytes(bytes: Uint8Array, expected: number[]): boolean {
  return expected.every((value, index) => bytes[index] === value);
}

function signatureMatches(mimeType: string, prefix: Uint8Array): boolean {
  switch (mimeType) {
    case "image/jpeg":
      return startsWithBytes(prefix, [0xff, 0xd8, 0xff]);
    case "image/png":
      return startsWithBytes(prefix, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/gif":
      return startsWithBytes(prefix, [0x47, 0x49, 0x46, 0x38]) &&
        (prefix[4] === 0x37 || prefix[4] === 0x39) && prefix[5] === 0x61;
    case "image/webp":
      return startsWithBytes(prefix, [0x52, 0x49, 0x46, 0x46]) &&
        startsWithBytes(prefix.subarray(8), [0x57, 0x45, 0x42, 0x50]);
    case "video/mp4":
      return startsWithBytes(prefix.subarray(4), [0x66, 0x74, 0x79, 0x70]);
    case "video/webm":
      return startsWithBytes(prefix, [0x1a, 0x45, 0xdf, 0xa3]);
    default:
      return false;
  }
}

export interface PreparedAssetStream {
  stream: ReadableStream<Uint8Array>;
  finalUrl: string;
  contentType: string;
  getByteCount(): number;
  cancel(reason?: unknown): Promise<void>;
}

export async function prepareCandidateMediaStream(input: {
  provider: AcquisitionProvider;
  mediaUrl: string;
  assetType: "image" | "video" | "unknown";
  declaredMimeType: string | null;
  maxBytes: number;
}): Promise<PreparedAssetStream> {
  if (input.assetType !== "image" && input.assetType !== "video") {
    throw new AssetAcquisitionError("Unknown media type cannot be acquired.", "unsupported_media_type", true);
  }

  const allowedMimeTypes = input.assetType === "image" ? IMAGE_MIME_TYPES : VIDEO_MIME_TYPES;
  const declaredMime = input.declaredMimeType?.split(";")[0].trim().toLowerCase() ?? null;
  if (declaredMime && !allowedMimeTypes.has(declaredMime)) {
    throw new AssetAcquisitionError("Candidate MIME type is not supported for acquisition.", "unsupported_candidate_mime", true);
  }

  let currentUrl = normalizeAllowedUrl(input.provider, input.mediaUrl);
  let response: Response | null = null;
  const timeoutSignal = AbortSignal.timeout(30000);

  for (let redirects = 0; redirects <= 3; redirects += 1) {
    response = await fetch(currentUrl, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      headers: {
        Accept: Array.from(allowedMimeTypes).join(", "),
        "User-Agent": "DocumentaryMCP/0.3"
      },
      signal: timeoutSignal
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || redirects === 3) {
        throw new AssetAcquisitionError("Media source exceeded the allowed redirect policy.", "redirect_limit_exceeded", true);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new AssetAcquisitionError("Media source returned an invalid redirect.", "invalid_redirect", true);
      }
      currentUrl = normalizeAllowedUrl(input.provider, nextUrl.toString());
      continue;
    }
    break;
  }

  if (!response || !response.ok) {
    if (response?.body) await response.body.cancel().catch(() => undefined);
    const status = response?.status ?? 0;
    throw new AssetAcquisitionError(
      "Media source returned HTTP " + status + ".",
      "upstream_http_error",
      false
    );
  }

  const responseMime = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();

  if (!allowedMimeTypes.has(responseMime)) {
    await response.body?.cancel();
    throw new AssetAcquisitionError("Upstream Content-Type is missing or not on the media allowlist.", "unsupported_response_mime", true);
  }
  if (declaredMime && declaredMime !== responseMime) {
    await response.body?.cancel();
    throw new AssetAcquisitionError("Upstream Content-Type does not match candidate metadata.", "mime_mismatch", true);
  }

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isSafeInteger(declaredLength) && declaredLength > input.maxBytes) {
      await response.body?.cancel();
      throw new AssetAcquisitionError("Media source exceeds the configured byte limit.", "file_too_large", true);
    }
  }

  if (!response.body) {
    throw new AssetAcquisitionError("Media source returned an empty response body.", "empty_response_body", false);
  }

  const reader = response.body.getReader();
  const initialChunks: Uint8Array[] = [];
  let prefix = new Uint8Array(0);
  let prefetchedBytes = 0;
  let sourceDone = false;

  while (prefix.byteLength < 16 && !sourceDone) {
    const read = await reader.read();
    sourceDone = read.done;
    if (read.value && read.value.byteLength > 0) {
      initialChunks.push(read.value);
      prefetchedBytes += read.value.byteLength;
      if (prefetchedBytes > input.maxBytes) {
        await reader.cancel();
        throw new AssetAcquisitionError("Media source exceeds the configured byte limit.", "file_too_large", true);
      }
      const needed = 16 - prefix.byteLength;
      const part = read.value.subarray(0, needed);
      const combined = new Uint8Array(prefix.byteLength + part.byteLength);
      combined.set(prefix, 0);
      combined.set(part, prefix.byteLength);
      prefix = combined;
    }
  }

  if (prefix.byteLength < 8) {
    await reader.cancel();
    throw new AssetAcquisitionError("Media file is empty or too small to validate.", "invalid_media_signature", true);
  }

  if (!signatureMatches(responseMime, prefix)) {
    await reader.cancel();
    throw new AssetAcquisitionError("Media file signature does not match its Content-Type.", "invalid_media_signature", true);
  }

  let byteCount = prefetchedBytes;
  let chunkIndex = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (chunkIndex < initialChunks.length) {
        controller.enqueue(initialChunks[chunkIndex]);
        chunkIndex += 1;
        return;
      }
      if (sourceDone) {
        controller.close();
        return;
      }
      try {
        const next = await reader.read();
        if (next.done) {
          sourceDone = true;
          controller.close();
          return;
        }
        if (next.value) {
          if (byteCount + next.value.byteLength > input.maxBytes) {
            await reader.cancel();
            controller.error(new AssetAcquisitionError("Media source exceeds the configured byte limit.", "file_too_large", true));
            return;
          }
          byteCount += next.value.byteLength;
          controller.enqueue(next.value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    }
  });

  return {
    stream,
    finalUrl: currentUrl.toString(),
    contentType: responseMime,
    getByteCount: () => byteCount,
    cancel: async (reason?: unknown) => {
      await reader.cancel(reason);
    }
  };
}
