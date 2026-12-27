function positiveDimension(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

const IMAGE_FILE_EXTENSION = /\.(?:jpe?g|png|gif|tif|tiff|jp2|webp)$/i;
const LOC_IMAGE_HOSTS = new Set(["tile.loc.gov", "cdn.loc.gov"]);

function canonicalLocImageUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let candidate = value.trim();
  if (candidate.startsWith("//")) candidate = "https:" + candidate;

  try {
    const url = new URL(candidate);
    if (
      url.protocol !== "https:" ||
      !LOC_IMAGE_HOSTS.has(url.hostname.toLowerCase())
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function collectLocImageVariants(record) {
  const variants = [];
  const seen = new Set();

  const add = (value, dimensions = {}) => {
    const url = canonicalLocImageUrl(value);
    if (!url || seen.has(url)) return;
    seen.add(url);
    variants.push({
      url,
      width: positiveDimension(dimensions.width),
      height: positiveDimension(dimensions.height)
    });
  };

  const addMany = (value, dimensions = {}, depth = 0) => {
    for (const entry of (Array.isArray(value) ? value : [value])) {
      if (typeof entry === "string") add(entry, dimensions);
      else if (entry && typeof entry === "object") visit(entry, depth + 1);
    }
  };

  const visit = (node, depth = 0) => {
    if (!node || depth > 8) return;
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, depth + 1);
      return;
    }
    if (typeof node !== "object") return;

    const width = positiveDimension(node.width ?? node.image_width);
    const height = positiveDimension(node.height ?? node.image_height);
    const mime = String(node.mimetype ?? node.mimeType ?? node.mime ?? "").toLowerCase();
    const imageLike = !mime || mime.startsWith("image/");

    if (node.image_url) addMany(node.image_url, { width, height }, depth);
    if (node.poster) addMany(node.poster, { width, height }, depth);
    if (node.thumbnail_url) addMany(node.thumbnail_url, { width, height }, depth);
    if (node.image) addMany(node.image, { width, height }, depth);
    if (node.background) addMany(node.background, { width, height }, depth);

    if (imageLike) {
      add(node.url, { width, height });
      add(node.download, { width, height });
      add(node.filename, { width, height });
    }

    if (Array.isArray(node.derivatives)) {
      for (const derivative of node.derivatives) {
        add(derivative?.derivativeUrl, {
          width: positiveDimension(derivative?.width) ?? width,
          height: positiveDimension(derivative?.height) ?? height
        });
      }
    }

    // LOC item responses expose resources[].files; resource responses may also
    // expose page[], resource{}, and segments[]. Walk each documented branch.
    for (const key of ["item", "page", "resource", "resources", "files", "segments", "derivatives"]) {
      if (node[key]) visit(node[key], depth + 1);
    }
  };

  visit(record);
  return variants;
}

export function locPreviewThumbnailUrl(value) {
  const canonical = canonicalLocImageUrl(value);
  if (!canonical) return null;
  const url = new URL(canonical);
  // LOC P&P filenames commonly end in "v.jpg" (without an underscore),
  // while some derivatives use "_v.jpg". Only rewrite service/pnp image paths.
  // Preserve URL query/hash metadata when selecting the lightweight derivative.
  if (url.pathname.includes("/service/pnp/") && /_?v\.jpg$/i.test(url.pathname)){
    url.pathname = url.pathname.replace(/_?v\.jpg$/i, "_150px.jpg");
    return url.toString();
  }
  if (/_150px\./i.test(url.pathname)) return url.toString();
  return url.toString();
}

export function selectLocImageVariants(input) {
  const variants = (Array.isArray(input) ? input : []).flatMap((value) => {
    const rawUrl = typeof value === "string" ? value : value?.url;
    const url = canonicalLocImageUrl(rawUrl);
    if (!url) return [];

    const parsed = new URL(url);
    const metadata = parsed.search + "&" + parsed.hash;
    const widthMatch = /(?:[?&#])w=(\d+)/i.exec(metadata);
    const heightMatch = /(?:[?&#])h=(\d+)/i.exec(metadata);
    const thumbName = /_150px\./i.test(parsed.pathname);
    const width = positiveDimension(typeof value === "string" ? null : value.width) ??
      (widthMatch ? positiveDimension(widthMatch[1]) : thumbName ? 150 : null);
    const height = positiveDimension(typeof value === "string" ? null : value.height) ??
      (heightMatch ? positiveDimension(heightMatch[1]) : null);
    const knownMaxDimension = Math.max(width ?? 0, height ?? 0);
    const area = width && height ? width * height : knownMaxDimension;
    const isThumbnail = thumbName || (width !== null && width <= 150) || (height !== null && height <= 150);
    // LOC's *_v.jpg files are service derivatives, not the archival master.
    // Only treat an explicit original/master file or a very large scan as
    // full-resolution; ordinary 600–1500px display copies remain previews.
    const originalFile = /(?:^|[_-])(?:original|orig|master)(?:[_-]|\.)/i.test(parsed.pathname) ||
      /\.(?:tif|tiff|jp2)$/i.test(parsed.pathname);
    const isFullResolution = (originalFile || knownMaxDimension >= 3000) && !isThumbnail;

    return [{
      url: parsed.toString(),
      width,
      height,
      area,
      isThumbnail,
      isFullResolution
    }];
  });

  if (variants.length === 0) return { thumbnailUrl: null, mediaUrl: null, width: null, height: null };

  const previews = variants.filter((item) => !item.isFullResolution);
  const fullSize = variants.filter((item) => item.isFullResolution);
  const thumbnailUrl = (previews.length
    ? [...previews].sort((a, b) => b.area - a.area)[0]
    : [...fullSize].sort((a, b) => a.area - b.area)[0]).url;

  if (fullSize.length === 0) {
    // Candidate width/height describe the acquisition media, not its preview.
    // Do not report v.jpg/thumbnail dimensions as if they belonged to a master.
    return {
      thumbnailUrl,
      mediaUrl: null,
      width: null,
      height: null
    };
  }

  const selected = [...fullSize].sort((a, b) => {
    if (a.area !== b.area) return b.area - a.area;
    return variants.indexOf(b) - variants.indexOf(a);
  })[0];

  return {
    thumbnailUrl,
    mediaUrl: selected.url,
    width: selected.width,
    height: selected.height
  };
}


export function buildLocItemDetailUrl(record) {
  if (!record || typeof record !== "object") return null;
  // LOC search-result "id" is the canonical item endpoint. "url" can point
  // at a resource/page view, so prefer id and only fall back to an item URL.
  const values = [record.id, record.url];
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) continue;
    try {
      const url = new URL(value.trim().startsWith("//") ? "https:" + value.trim() : value);
      const host = url.hostname.toLowerCase();
      if (
        (url.protocol === "https:" || url.protocol === "http:") &&
        (host === "loc.gov" || host.endsWith(".loc.gov")) &&
        url.pathname.startsWith("/item/")
      ) {
        url.protocol = "https:";
        url.search = "";
        url.hash = "";
        url.searchParams.set("fo", "json");
        url.searchParams.set("at", "item,resources");
        return url.toString();
      }
    } catch {
      // Ignore malformed or non-LOC identifiers and try the next field.
    }
  }
  return null;
}

export function describeLocImageVariants(variants, selectedMediaUrl = null) {
  return (Array.isArray(variants) ? variants : []).map((variant) => {
    const url = variant.url;
    const parsed = new URL(url);
    const metadata = parsed.search + "&" + parsed.hash;
    const widthMatch = /(?:[?&#])w=(\d+)/i.exec(metadata);
    const heightMatch = /(?:[?&#])h=(\d+)/i.exec(metadata);
    const width = positiveDimension(variant.width) ??
      (widthMatch ? positiveDimension(widthMatch[1]) : null);
    const height = positiveDimension(variant.height) ??
      (heightMatch ? positiveDimension(heightMatch[1]) : null);
    const isSmall = (width !== null && width <= 150) || (height !== null && height <= 150) ||
      parsed.pathname.toLowerCase().includes("_150px.");
    const originalFile = /(?:^|[_-])(?:original|orig|master)(?:[_-]|\.)/i.test(parsed.pathname) ||
      /\.(?:tif|tiff|jp2)$/i.test(parsed.pathname);
    const isFullResolution = (originalFile || Math.max(width ?? 0, height ?? 0) >= 3000) && !isSmall;
    return {
      url,
      width,
      height,
      decision: url === selectedMediaUrl
        ? "selected_as_full_resolution"
        : isSmall
          ? "rejected_small_preview"
          : isFullResolution
            ? "not_selected_other_full_resolution_variant"
            : "not_selected_dimensions_unknown_or_too_small"
    };
  });
}


export function locCandidateDimensions({ assetType, mediaUrl, mediaWidth, mediaHeight, thumbnailUrl }) {
  // Image candidate dimensions describe the acquisition file only. A preview
  // URL must never supply dimensions when no archival media URL was selected.
  if (assetType === "image" && !mediaUrl) {
    return { width: null, height: null };
  }
  if (mediaUrl) {
    return { width: mediaWidth ?? null, height: mediaHeight ?? null };
  }
  const width = typeof thumbnailUrl === "string"
    ? /(?:[?#&])w=(\\d+)/i.exec(thumbnailUrl)
    : null;
  const height = typeof thumbnailUrl === "string"
    ? /(?:[?#&])h=(\\d+)/i.exec(thumbnailUrl)
    : null;
  return {
    width: mediaWidth ?? (width ? positiveDimension(width[1]) : null),
    height: mediaHeight ?? (height ? positiveDimension(height[1]) : null)
  };
}
