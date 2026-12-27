import test from "node:test";
import assert from "node:assert/strict";
import { matchesMediaSignature } from "../src/asset-acquisition-policy.js";
import { AssetAcquisitionError, prepareCandidateMediaStream } from "../src/asset-acquisition.ts";

const tiffClassicLE = new Uint8Array([0x49,0x49,0x2a,0x00,0x08,0x00,0x00,0x00,0x10,0x00,0x00,0x00,0x00,0x00,0x00,0x00]);
const tiffClassicBE = new Uint8Array([0x4d,0x4d,0x00,0x2a,0x00,0x00,0x00,0x08,0x00,0x00,0x00,0x10,0x00,0x00,0x00,0x00]);
const tiffBigLE = new Uint8Array([0x49,0x49,0x2b,0x00,0x08,0x00,0x00,0x00,0x10,0x00,0x00,0x00,0x00,0x00,0x00,0x00]);
const tiffBigBE = new Uint8Array([0x4d,0x4d,0x00,0x2b,0x00,0x08,0x00,0x00,0x00,0x00,0x00,0x00,0x10,0x00,0x00,0x00]);
const jp2 = new Uint8Array([0x00,0x00,0x00,0x0c,0x6a,0x50,0x20,0x20,0x0d,0x0a,0x87,0x0a,0x00,0x00,0x00,0x14]);

function mockFetch(t, bytes, mime) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(bytes, { status: 200, headers: { "content-type": mime } });
  t.after(() => { globalThis.fetch = original; });
}

function acquisitionInput(mime) {
  return {
    provider: "library_of_congress",
    mediaUrl: "https://tile.loc.gov/storage-services/service/pnp/test.original",
    assetType: "image",
    declaredMimeType: mime,
    maxBytes: 1024
  };
}

test("recognizes little- and big-endian classic TIFF and BigTIFF signatures", () => {
  for (const bytes of [tiffClassicLE, tiffClassicBE, tiffBigLE, tiffBigBE]) {
    assert.equal(matchesMediaSignature("image/tiff", bytes), true);
  }
});

test("recognizes the JP2 signature box and rejects malformed headers", () => {
  assert.equal(matchesMediaSignature("image/jp2", jp2), true);
  assert.equal(matchesMediaSignature("image/jp2", new Uint8Array(16).fill(0x41)), false);
  const malformedBigTiff = new Uint8Array([0x49,0x49,0x2b,0x00,0x04,0,0,0,0,0,0,0,0,0,0,0]);
  assert.equal(matchesMediaSignature("image/tiff", malformedBigTiff), false);
});

test("acquires a TIFF response after matching its MIME type and file signature", async (t) => {
  mockFetch(t, tiffClassicLE, "image/tiff");
  const prepared = await prepareCandidateMediaStream(acquisitionInput("image/tiff"));
  assert.equal(prepared.contentType, "image/tiff");
  assert.deepEqual(new Uint8Array(await new Response(prepared.stream).arrayBuffer()), tiffClassicLE);
});

test("acquires a JP2 response after matching its MIME type and file signature", async (t) => {
  mockFetch(t, jp2, "image/jp2");
  const prepared = await prepareCandidateMediaStream(acquisitionInput("image/jp2"));
  assert.equal(prepared.contentType, "image/jp2");
  assert.deepEqual(new Uint8Array(await new Response(prepared.stream).arrayBuffer()), jp2);
});

test("blocks TIFF/JP2 bodies whose signatures do not match Content-Type", async (t) => {
  mockFetch(t, jp2, "image/tiff");
  await assert.rejects(
    prepareCandidateMediaStream(acquisitionInput("image/tiff")),
    (error) => error instanceof AssetAcquisitionError && error.code === "invalid_media_signature" && error.blocked === true
  );
});

test("keeps unsupported TIFF aliases blocked", async (t) => {
  mockFetch(t, tiffClassicLE, "image/tiff");
  await assert.rejects(
    prepareCandidateMediaStream(acquisitionInput("image/x-tiff")),
    (error) => error instanceof AssetAcquisitionError && error.code === "unsupported_candidate_mime" && error.blocked === true
  );
});
