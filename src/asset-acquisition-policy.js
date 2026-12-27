/**
 * Pure outbound-media and file-signature policy shared by the Worker and tests.
 * No network requests or storage writes happen in this module.
 */

export const SUPPORTED_IMAGE_MIME_TYPES = Object.freeze(["image/jpeg","image/png","image/gif","image/webp","image/tiff","image/jp2"]);
export const SUPPORTED_VIDEO_MIME_TYPES = Object.freeze(["video/mp4","video/webm"]);
export function getMaxAcquisitionBytes(assetType) {
  if (assetType === "image") return 25 * 1024 * 1024;
  if (assetType === "video") return 100 * 1024 * 1024;
  return null;
}
export function isSupportedAcquisitionMimeType(assetType,mimeType) {
  const normalized=typeof mimeType==="string"?mimeType.split(";")[0].trim().toLowerCase():"";
  return (assetType==="image"&&SUPPORTED_IMAGE_MIME_TYPES.includes(normalized))||
    (assetType==="video"&&SUPPORTED_VIDEO_MIME_TYPES.includes(normalized));
}
function isIpLiteral(hostname) {
  const value = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return value.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value);
}

export function validateAllowedMediaUrl(provider, rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: "invalid_media_url",
      message: "Stored media URL is malformed."
    };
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
    return {
      ok: false,
      code: "unsafe_media_url",
      message: "Media URL does not meet the HTTPS/public-host policy."
    };
  }

  // Only stable provider media hosts are enabled in v0.3.
  // Openverse uses third-party hosts and remains blocked until separately reviewed.
  const allowed =
    (provider === "library_of_congress" && hostname === "tile.loc.gov") ||
    (provider === "wikimedia_commons" && hostname === "upload.wikimedia.org");

  if (!allowed) {
    return {
      ok: false,
      code: "provider_host_not_allowlisted",
      message: "This provider media host is not enabled for controlled acquisition."
    };
  }

  url.hash = "";
  return { ok: true, url: url.toString() };
}

function startsWithBytes(bytes, expected) {
  return expected.every((value, index) => bytes[index] === value);
}

export function matchesMediaSignature(mimeType, prefix) {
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
    case "image/tiff":
      // Classic TIFF (42) and BigTIFF (43), in both byte orders.
      return startsWithBytes(prefix, [0x49, 0x49, 0x2a, 0x00]) ||
        startsWithBytes(prefix, [0x4d, 0x4d, 0x00, 0x2a]) ||
        startsWithBytes(prefix, [0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00]) ||
        startsWithBytes(prefix, [0x4d, 0x4d, 0x00, 0x2b, 0x00, 0x08, 0x00, 0x00]);
    case "image/jp2":
      // JP2 signature box: length 12, type "jP  ", and fixed magic bytes.
      return startsWithBytes(prefix, [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);
    case "video/mp4":
      return startsWithBytes(prefix.subarray(4), [0x66, 0x74, 0x79, 0x70]);
    case "video/webm":
      return startsWithBytes(prefix, [0x1a, 0x45, 0xdf, 0xa3]);
    default:
      return false;
  }
}
