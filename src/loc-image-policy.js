function positiveDimension(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : null;
}

function canonicalLocUrl(value) {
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
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" &&
      (url.hostname === "loc.gov" || url.hostname.endsWith(".loc.gov"))
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function isLocUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "loc.gov" || url.hostname.endsWith(".loc.gov"));
  } catch {
    return false;
  }
}

export function collectLocImageVariants(record) {
  const variants = [];
  const seen = new Set();

  const add = (value, dimensions = {}) => {
    const normalizedUrl = canonicalLocUrl(value);
    if (!normalizedUrl || seen.has(normalizedUrl)) return;
    seen.add(normalizedUrl);
    variants.push({
      url: normalizedUrl,
      width: positiveDimension(dimensions.width),
      height: positiveDimension(dimensions.height)
    });
  };

  const addMany = (value, dimensions = {}) => {
    for (const entry of (Array.isArray(value) ? value : [value])) add(entry, dimensions);
  };

  const visit = (node, depth = 0) => {
    if (!node || depth > 5) return;
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, depth + 1);
      return;
    }
    if (typeof node !== "object") return;

    const width = positiveDimension(node.width);
    const height = positiveDimension(node.height);
    const mime = String(node.mimetype ?? node.mimeType ?? node.mime ?? "").toLowerCase();

    if (node.image_url) addMany(node.image_url, { width, height });
    addMany(node.poster, { width, height });
    addMany(node.thumbnail_url, { width, height });
    addMany(node.image, { width, height });
    addMany(node.background, { width, height });

    const imageLike = !mime || mime.startsWith("image/");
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

    for (const key of ["item", "resource", "resources", "files", "derivatives"]) {
      if (node[key]) visit(node[key], depth + 1);
    }
  };

  visit(record);
  return variants;
}

export function selectLocImageVariants(input) {
  const variants = (Array.isArray(input) ? input : []).filter((value) => {
    const url = typeof value === "string" ? value : value?.url;
    return typeof url === "string" && isLocUrl(url);
  }).map((value) => {
    const rawUrl = typeof value === "string" ? value : value.url;
    const parsed = new URL(rawUrl);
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
    const isLowResolution = knownMaxDimension > 0 && knownMaxDimension < 600;
    return {
      url: parsed.toString(),
      width,
      height,
      area,
      isThumbnail,
      isLowResolution
    };
  });

  if (variants.length === 0) return { thumbnailUrl: null, mediaUrl: null, width: null, height: null };

  const thumbnails = variants.filter((item) => item.isThumbnail || item.isLowResolution);
  const thumbnailUrl = (thumbnails.length
    ? [...thumbnails].sort((a, b) => b.area - a.area)[0]
    : [...variants].sort((a, b) => a.area - b.area)[0]).url;

  const fullSize = variants.filter((item) => !item.isThumbnail && !item.isLowResolution);
  if (fullSize.length === 0) {
    const bestPreview = thumbnails.length
      ? [...thumbnails].sort((a, b) => b.area - a.area)[0]
      : variants[0];
    return {
      thumbnailUrl,
      mediaUrl: null,
      width: bestPreview.width,
      height: bestPreview.height
    };
  }

  const ranked = [...fullSize].sort((a, b) => {
    if (a.area !== b.area) return b.area - a.area;
    return variants.indexOf(b) - variants.indexOf(a);
  });
  const selected = ranked[0];
  return {
    thumbnailUrl,
    mediaUrl: selected.url,
    width: selected.width,
    height: selected.height
  };
}
