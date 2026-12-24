export function selectLocImageVariants(urls) {
  const variants = (Array.isArray(urls) ? urls : []).filter((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && (url.hostname === "tile.loc.gov" || url.hostname.endsWith(".loc.gov"));
    } catch {
      return false;
    }
  }).map((url) => {
    const parsed = new URL(url);
    const metadata = parsed.search + "&" + parsed.hash;
    const widthMatch = /(?:[?&#])w=(\d+)/i.exec(metadata);
    const heightMatch = /(?:[?&#])h=(\d+)/i.exec(metadata);
    const thumbName = /_150px\./i.test(parsed.pathname);
    const width = widthMatch ? Number(widthMatch[1]) : thumbName ? 150 : null;
    const height = heightMatch ? Number(heightMatch[1]) : null;
    const area = width && height ? width * height : width ?? 0;
    const isThumbnail = thumbName || (width !== null && width <= 150) || (height !== null && height <= 150);
    return { url: parsed.toString(), width, height, area, isThumbnail };
  });

  if (variants.length === 0) return { thumbnailUrl: null, mediaUrl: null, width: null, height: null };

  const thumbnails = variants.filter((item) => item.isThumbnail);
  const thumbnailUrl = (thumbnails.length
    ? [...thumbnails].sort((a, b) => a.area - b.area)[0]
    : [...variants].sort((a, b) => a.area - b.area)[0]).url;

  const fullSize = variants.filter((item) => !item.isThumbnail);
  if (fullSize.length === 0) {
    return { thumbnailUrl, mediaUrl: null, width: null, height: null };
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
