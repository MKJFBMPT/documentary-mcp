import test from "node:test";
import assert from "node:assert/strict";
import { selectLocImageVariants } from "../src/loc-image-policy.js";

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
