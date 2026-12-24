import test from "node:test";
import assert from "node:assert/strict";
import { AssetAcquisitionError, prepareCandidateMediaStream } from "../src/asset-acquisition.ts";

const validJpeg = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01
]);

function mockFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  t.after(() => { globalThis.fetch = original; });
}

function input(overrides = {}) {
  return {
    provider: "library_of_congress",
    mediaUrl: "https://tile.loc.gov/storage-services/service/pnp/test.jpg",
    assetType: "image",
    declaredMimeType: "image/jpeg",
    maxBytes: 1024,
    ...overrides
  };
}

test("blocks a redirect to a host outside the provider allowlist", async (t) => {
  let calls = 0;
  mockFetch(t, async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: { location: "https://example.com/evil.jpg" }
    });
  });

  await assert.rejects(
    prepareCandidateMediaStream(input()),
    (error) => error instanceof AssetAcquisitionError &&
      error.blocked === true &&
      error.code === "provider_host_not_allowlisted"
  );
  assert.equal(calls, 1);
});

test("blocks a response that exceeds the byte limit while streaming", async (t) => {
  mockFetch(t, async () => new Response(new Uint8Array(32).fill(0xff), {
    status: 200,
    headers: { "content-type": "image/jpeg" }
  }));

  await assert.rejects(
    prepareCandidateMediaStream(input({ maxBytes: 20 })),
    (error) => error instanceof AssetAcquisitionError && error.code === "file_too_large"
  );
});

test("blocks a declared and upstream MIME mismatch", async (t) => {
  mockFetch(t, async () => new Response(validJpeg, {
    status: 200,
    headers: { "content-type": "image/png" }
  }));

  await assert.rejects(
    prepareCandidateMediaStream(input()),
    (error) => error instanceof AssetAcquisitionError && error.code === "mime_mismatch"
  );
});

test("blocks a media body whose signature does not match its MIME type", async (t) => {
  mockFetch(t, async () => new Response(new Uint8Array(24).fill(0x41), {
    status: 200,
    headers: { "content-type": "image/jpeg" }
  }));

  await assert.rejects(
    prepareCandidateMediaStream(input()),
    (error) => error instanceof AssetAcquisitionError && error.code === "invalid_media_signature"
  );
});

test("rejects an upstream HTTP failure without creating a stream", async (t) => {
  mockFetch(t, async () => new Response("upstream unavailable", { status: 503 }));

  await assert.rejects(
    prepareCandidateMediaStream(input()),
    (error) => error instanceof AssetAcquisitionError &&
      error.code === "upstream_http_error" &&
      error.blocked === false
  );
});

test("propagates a source stream failure after validating the initial signature", async (t) => {
  mockFetch(t, async () => {
    let sent = false;
    const body = new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(validJpeg);
        } else {
          controller.error(new Error("simulated upstream stream failure"));
        }
      }
    }, { highWaterMark: 0 });
    return new Response(body, {
      status: 200,
      headers: { "content-type": "image/jpeg" }
    });
  });

  const prepared = await prepareCandidateMediaStream(input());
  const reader = prepared.stream.getReader();
  const firstChunk = await reader.read();
  assert.deepEqual(firstChunk.value, validJpeg);
  await assert.rejects(reader.read(), /simulated upstream stream failure/);
});
