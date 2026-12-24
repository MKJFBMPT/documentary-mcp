import test from "node:test";
import assert from "node:assert/strict";
import { collectLocImageVariants, selectLocImageVariants } from "../src/loc-image-policy.js";

test("selects the largest LOC image even when the API array order is inconsistent", () => {
  const result = selectLocImageVariants([
    "https://tile.loc.gov/service/pnp/example_150px.jpg",
    "https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680",
    "https://tile.loc.gov/service/pnp/example_r.jpg#h=640&w=425"
  ]);
  assert.equal(result.thumbnailUrl, "https://tile.loc.gov/service/pnp/example_150px.jpg");
  assert.equal(result.mediaUrl, "https://tile.loc.gov/service/pnp/example_v.jpg#h=1024&w=680");
  assert.equal(result.width, 680);
  assert.equal(result.height, 1024);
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
    "https://tile.loc.gov/service/pnp/c.jpg#h=1024&w=680"
  ]);
  assert.match(result.mediaUrl, /c\.jpg/);
});

test("rejects non-LOC and non-HTTPS URLs", () => {
  const result = selectLocImageVariants([
    "http://tile.loc.gov/service/pnp/a.jpg",
    "https://example.com/a.jpg"
  ]);
  assert.deepEqual(result, { thumbnailUrl: null, mediaUrl: null, width: null, height: null });
});

test("treats small 314x420 preview images as thumbnails, not full-size media", () => {
  const result = selectLocImageVariants([
    { url: "https://tile.loc.gov/service/pnp/small.jpg", width: 314, height: 420 }
  ]);
  assert.equal(result.thumbnailUrl, "https://tile.loc.gov/service/pnp/small.jpg");
  assert.equal(result.mediaUrl, null);
  assert.equal(result.width, 314);
  assert.equal(result.height, 420);
});

test("extracts full-resolution image files from item resource metadata", () => {
  const variants = collectLocImageVariants({
    image_url: ["//cdn.loc.gov/service/pnp/a_150px.jpg"],
    resources: [{
      files: [[
        { mimetype: "image/jpeg", url: "https://tile.loc.gov/storage-services/service/pnp/a_original.jpg", width: 6000, height: 3257 },
        { mimetype: "video/mp4", url: "https://tile.loc.gov/storage-services/service/pnp/a.mp4", width: 1920, height: 1080 }
      ]]
    }]
  });
  assert.equal(variants.length, 2);
  const selected = selectLocImageVariants(variants);
  assert.match(selected.mediaUrl, /a_original\.jpg/);
  assert.equal(selected.width, 6000);
  assert.equal(selected.height, 3257);
});
