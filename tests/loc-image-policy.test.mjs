import test from "node:test";
import assert from "node:assert/strict";
import { collectLocImageVariants, locCandidateDimensions, locPreviewThumbnailUrl, selectLocImageVariants } from "../src/loc-image-policy.js";

test("prefers an archival LOC original over a service-sized v derivative", () => {
  const result = selectLocImageVariants([
    "https://tile.loc.gov/service/pnp/example_150px.jpg",
    "https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680",
    "https://tile.loc.gov/storage-services/service/pnp/example_original.tif#h=6400&w=4250"
  ]);
  assert.equal(result.thumbnailUrl, "https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680");
  assert.equal(result.mediaUrl, "https://tile.loc.gov/storage-services/service/pnp/example_original.tif#h=6400&w=4250");
  assert.equal(result.width, 4250);
  assert.equal(result.height, 6400);
});

test("does not label a 1024px LOC v derivative as full resolution", () => {
  const result = selectLocImageVariants([
    "https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680"
  ]);
  assert.equal(result.thumbnailUrl, "https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680");
  assert.equal(result.mediaUrl, null);
  assert.equal(result.width, null);
  assert.equal(result.height, null);
});

test("diagnostics recover width and height from LOC URL fragments", async () => {
  const { describeLocImageVariants } = await import("../src/loc-image-policy.js");
  const url = "https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680";
  const [entry] = describeLocImageVariants([{ url, width: null, height: null }]);
  assert.equal(entry.width, 680);
  assert.equal(entry.height, 1024);
  assert.equal(entry.decision, "not_selected_dimensions_unknown_or_too_small");
});

test("never promotes a 150px thumbnail to the acquisition media URL", () => {
  const result = selectLocImageVariants([
    "https://tile.loc.gov/service/pnp/example_150px.jpg#h=150&w=100"
  ]);
  assert.equal(result.thumbnailUrl, "https://tile.loc.gov/service/pnp/example_150px.jpg#h=150&w=100");
  assert.equal(result.mediaUrl, null);
});

test("chooses the largest known variant rather than simply the last URL", () => {
  const result = selectLocImageVariants([
    "https://tile.loc.gov/service/pnp/a.jpg#h=640&w=425",
    "https://tile.loc.gov/service/pnp/b.jpg#h=150&w=100",
    "https://tile.loc.gov/storage-services/service/pnp/c_original.tif#h=6400&w=4250"
  ]);
  assert.match(result.mediaUrl, /c_original\.tif/);
});

test("rejects non-LOC and non-HTTPS URLs", () => {
  const result = selectLocImageVariants([
    "http://tile.loc.gov/service/pnp/a.jpg",
    "https://example.com/a.jpg"
  ]);
  assert.deepEqual(result, { thumbnailUrl: null, mediaUrl: null, width: null, height: null });
});

test("rejects loc.gov resource pages as media URLs and requests detail lookup for them", () => {
  const variants = collectLocImageVariants({
    image_url: ["https://www.loc.gov/resource/ppmsca.09078/"]
  });
  assert.deepEqual(variants, []);
  assert.deepEqual(selectLocImageVariants(variants), {
    thumbnailUrl: null, mediaUrl: null, width: null, height: null
  });
});

test("does not promote image URLs with unknown dimensions to full-resolution media", () => {
  const result = selectLocImageVariants([
    "https://tile.loc.gov/storage-services/service/pnp/ppmsca/09000/09078.jpg"
  ]);
  assert.equal(result.thumbnailUrl, "https://tile.loc.gov/storage-services/service/pnp/ppmsca/09000/09078.jpg");
  assert.equal(result.mediaUrl, null);
  assert.equal(result.width, null);
  assert.equal(result.height, null);
});

test("treats small 314x420 preview images as thumbnails, not full-size media", () => {
  const result = selectLocImageVariants([
    { url: "https://tile.loc.gov/service/pnp/small.jpg", width: 314, height: 420 }
  ]);
  assert.equal(result.thumbnailUrl, "https://tile.loc.gov/service/pnp/small.jpg");
  assert.equal(result.mediaUrl, null);
  assert.equal(result.width, null);
  assert.equal(result.height, null);
});

test("extracts full-resolution image files from LOC resource endpoint page/resources/files", () => {
  const variants = collectLocImageVariants({
    page: [{ image: "https://www.loc.gov/resource/ppmsca.09078/" }],
    resource: { id: "https://www.loc.gov/resource/ppmsca.09078/" },
    resources: [{
      files: [[
        { mimetype: "image/tiff", url: "https://tile.loc.gov/storage-services/service/pnp/a_original.tif", width: 6000, height: 3257 },
        { mimetype: "video/mp4", url: "https://tile.loc.gov/storage-services/service/pnp/a.mp4", width: 1920, height: 1080 }
      ]]
    }]
  });
  assert.equal(variants.length, 1);
  const selected = selectLocImageVariants(variants);
  assert.match(selected.mediaUrl, /a_original\.tif/);
  assert.equal(selected.width, 6000);
  assert.equal(selected.height, 3257);
});

test("normalizes protocol-relative LOC CDN image URLs to HTTPS", () => {
  const variants = collectLocImageVariants({
    image_url: ["//cdn.loc.gov/service/pnp/a_150px.jpg#h=150&w=100"]
  });
  assert.equal(variants.length, 1);
  assert.equal(variants[0].url, "https://cdn.loc.gov/service/pnp/a_150px.jpg#h=150&w=100");
});


test("builds the canonical item detail URL from LOC id before a resource-style url", async () => {
  const { buildLocItemDetailUrl } = await import("../src/loc-image-policy.js");
  const result = buildLocItemDetailUrl({
    id: "http://www.loc.gov/item/2005691073/",
    url: "https://www.loc.gov/resource/ppmsca.09078/"
  });
  assert.equal(result, "https://www.loc.gov/item/2005691073/?fo=json&at=item%2Cresources");
});

test("does not use a resource page as an item detail endpoint", async () => {
  const { buildLocItemDetailUrl } = await import("../src/loc-image-policy.js");
  assert.equal(buildLocItemDetailUrl({
    id: "https://www.loc.gov/resource/ppmsca.09078/",
    url: "https://www.loc.gov/resource/ppmsca.09078/"
  }), null);
});

test("describes why LOC image variants were not selected", async () => {
  const { describeLocImageVariants } = await import("../src/loc-image-policy.js");
  const variants = [
    { url: "https://tile.loc.gov/service/pnp/a_150px.jpg", width: 100, height: 150 },
    { url: "https://tile.loc.gov/storage-services/service/pnp/a_original.tif", width: 6000, height: 3257 }
  ];
  const result = describeLocImageVariants(variants, variants[1].url);
  assert.equal(result[0].decision, "rejected_small_preview");
  assert.equal(result[1].decision, "selected_as_full_resolution");
});

test("maps LOC v.jpg service derivative to lightweight 150px preview", async () => {
  const { locPreviewThumbnailUrl } = await import("../src/loc-image-policy.js");
  assert.equal(
    locPreviewThumbnailUrl("https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680"),
    "https://tile.loc.gov/service/pnp/example_150px.jpg#h=1024&w=680"
  );
});


test("maps real LOC P&P v.jpg filenames without an underscore to 150px previews", () => {
  assert.equal(
    locPreviewThumbnailUrl("https://tile.loc.gov/service/pnp/ppmsca/09000/09078/00652v.jpg#h=1024&w=680"),
    "https://tile.loc.gov/service/pnp/ppmsca/09000/09078/00652_150px.jpg#h=1024&w=680"
  );
});

test("maps underscore and non-underscore LOC P&P v derivatives consistently", () => {
  assert.equal(
    locPreviewThumbnailUrl("https://tile.loc.gov/service/pnp/example_v.jpg?download=1#h=1024&w=680"),
    "https://tile.loc.gov/service/pnp/example_150px.jpg?download=1#h=1024&w=680"
  );
  assert.equal(
    locPreviewThumbnailUrl("https://tile.loc.gov/service/pnp/00652v.jpg"),
    "https://tile.loc.gov/service/pnp/00652_150px.jpg"
  );
});

test("does not rewrite v.jpg outside LOC P&P service paths", () => {
  assert.equal(
    locPreviewThumbnailUrl("https://tile.loc.gov/service/other/00652v.jpg"),
    "https://tile.loc.gov/service/other/00652v.jpg"
  );
});


test("keeps preview dimensions in diagnostics without assigning them to acquisition media", async () => {
  const { describeLocImageVariants } = await import("../src/loc-image-policy.js");
  const preview = { url: "https://tile.loc.gov/service/pnp/00652v.jpg#h=743&w=1024", width: 1024, height: 743 };
  const selected = selectLocImageVariants([preview]);
  const [diagnostic] = describeLocImageVariants([preview]);
  assert.equal(selected.mediaUrl, null);
  assert.equal(selected.width, null);
  assert.equal(selected.height, null);
  assert.equal(diagnostic.width, 1024);
  assert.equal(diagnostic.height, 743);
});


test("does not copy LOC preview dimensions onto an image candidate without acquisition media", () => {
  const selected = selectLocImageVariants([
    "https://tile.loc.gov/service/pnp/00652v.jpg#h=743&w=1024"
  ]);
  assert.equal(selected.mediaUrl, null);
  assert.deepEqual(locCandidateDimensions({
    assetType: "image",
    mediaUrl: selected.mediaUrl,
    mediaWidth: selected.width,
    mediaHeight: selected.height,
    thumbnailUrl: "https://tile.loc.gov/service/pnp/00652_150px.jpg#h=743&w=1024"
  }), { width: null, height: null });
});

test("retains selected archival dimensions and video poster dimensions", () => {
  assert.deepEqual(locCandidateDimensions({
    assetType: "image",
    mediaUrl: "https://tile.loc.gov/storage-services/service/pnp/master.tif",
    mediaWidth: 6000,
    mediaHeight: 4000,
    thumbnailUrl: "https://tile.loc.gov/service/pnp/master_150px.jpg"
  }), { width: 6000, height: 4000 });
  assert.deepEqual(locCandidateDimensions({
    assetType: "video",
    mediaUrl: null,
    mediaWidth: null,
    mediaHeight: null,
    thumbnailUrl: "https://tile.loc.gov/service/pnp/poster.jpg#h=720&w=1280"
  }), { width: 1280, height: 720 });
});
