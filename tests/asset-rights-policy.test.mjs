import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateAcquisitionRightsGate,
  hasRightsMetadataChanged
} from "../src/asset-rights-policy.js";
import {
  matchesMediaSignature,
  validateAllowedMediaUrl
} from "../src/asset-acquisition-policy.js";

function makeCandidate(overrides = {}) {
  return {
    review_status: "approved",
    rights_status: "verified",
    source_page_url: "https://source.example/item/123",
    creator: "Example Creator",
    license_name: "CC BY 4.0",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    rights_statement: "Reuse permitted with attribution.",
    attribution_text: "Credit Example Creator",
    ...overrides
  };
}

function makeReview(candidate, overrides = {}) {
  return {
    outcome: "verified",
    intended_use: "noncommercial_video",
    user_confirmed: 1,
    source_page_url_snapshot: candidate.source_page_url,
    creator_snapshot: candidate.creator,
    license_name_snapshot: candidate.license_name,
    license_url_snapshot: candidate.license_url,
    rights_statement_snapshot: candidate.rights_statement,
    attribution_snapshot: candidate.attribution_text,
    ...overrides
  };
}

test("matching, explicitly confirmed review passes the policy gate", () => {
  const candidate = makeCandidate();
  assert.equal(
    evaluateAcquisitionRightsGate(candidate, makeReview(candidate), "noncommercial_video"),
    null
  );
});

test("visual approval is required before the rights gate can pass", () => {
  const candidate = makeCandidate({ review_status: "pending" });
  assert.equal(
    evaluateAcquisitionRightsGate(candidate, makeReview(candidate), "noncommercial_video"),
    "visual_review_not_approved"
  );
});

test("unknown, pending and restricted candidate rights all block acquisition", () => {
  for (const rightsStatus of ["unknown", "pending", "restricted"]) {
    const candidate = makeCandidate({ rights_status: rightsStatus });
    assert.equal(
      evaluateAcquisitionRightsGate(candidate, makeReview(candidate), "noncommercial_video"),
      "rights_not_verified",
      rightsStatus
    );
  }
});

test("missing active review blocks, including a superseded review no longer selected as active", () => {
  const candidate = makeCandidate();
  assert.equal(
    evaluateAcquisitionRightsGate(candidate, null, "noncommercial_video"),
    "rights_not_verified"
  );
});

test("restricted or unverified review outcome blocks acquisition", () => {
  const candidate = makeCandidate();
  for (const outcome of ["restricted", "unknown"]) {
    assert.equal(
      evaluateAcquisitionRightsGate(
        candidate,
        makeReview(candidate, { outcome }),
        "noncommercial_video"
      ),
      "rights_not_verified",
      outcome
    );
  }
});

test("a review without explicit user confirmation blocks acquisition", () => {
  const candidate = makeCandidate();
  assert.equal(
    evaluateAcquisitionRightsGate(
      candidate,
      makeReview(candidate, { user_confirmed: 0 }),
      "noncommercial_video"
    ),
    "rights_not_verified"
  );
});

test("an intended-use mismatch blocks acquisition", () => {
  const candidate = makeCandidate();
  assert.equal(
    evaluateAcquisitionRightsGate(candidate, makeReview(candidate), "commercial_video"),
    "intended_use_mismatch"
  );
});

test("a research-only review cannot authorize video acquisition", () => {
  const candidate = makeCandidate();
  assert.equal(
    evaluateAcquisitionRightsGate(
      candidate,
      makeReview(candidate, { intended_use: "research_only" }),
      "noncommercial_video"
    ),
    "intended_use_mismatch"
  );
});

test("a changed rights snapshot blocks acquisition as stale", () => {
  const candidate = makeCandidate({ license_name: "CC BY-SA 4.0" });
  const oldReview = makeReview(makeCandidate());
  assert.equal(
    evaluateAcquisitionRightsGate(candidate, oldReview, "noncommercial_video"),
    "rights_review_stale"
  );
});

test("source URL, creator, license, rights statement and attribution snapshots are all enforced", () => {
  const base = makeCandidate();
  const review = makeReview(base);
  const changes = [
    ["source_page_url", "https://source.example/item/replaced"],
    ["creator", "Different Creator"],
    ["license_name", "Different License"],
    ["license_url", "https://license.example/changed"],
    ["rights_statement", "Different rights statement"],
    ["attribution_text", "Different credit"]
  ];

  for (const [field, value] of changes) {
    const candidate = makeCandidate({ [field]: value });
    assert.equal(
      evaluateAcquisitionRightsGate(candidate, review, "noncommercial_video"),
      "rights_review_stale",
      field
    );
  }
});

test("metadata changes that alter rights evidence invalidate the prior review", () => {
  const existing = {
    source_page_url: "https://source.example/item/123",
    creator: "Example Creator",
    license_name: "CC BY 4.0",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    rights_statement: "Reuse permitted with attribution.",
    attribution_text: "Credit Example Creator"
  };

  const changedValues = {
    sourcePageUrl: "https://source.example/item/456",
    creator: "Different Creator",
    licenseName: "CC BY-SA 4.0",
    licenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/",
    rightsStatement: "Different statement",
    attributionText: "Different credit"
  };

  const mapping = [
    ["sourcePageUrl", "source_page_url"],
    ["creator", "creator"],
    ["licenseName", "license_name"],
    ["licenseUrl", "license_url"],
    ["rightsStatement", "rights_statement"],
    ["attributionText", "attribution_text"]
  ];

  for (const [incomingKey, existingKey] of mapping) {
    const incoming = {
      sourcePageUrl: existing.source_page_url,
      creator: existing.creator,
      licenseName: existing.license_name,
      licenseUrl: existing.license_url,
      rightsStatement: existing.rights_statement,
      attributionText: existing.attribution_text,
      [incomingKey]: changedValues[incomingKey]
    };
    assert.equal(hasRightsMetadataChanged(existing, incoming), true, existingKey);
  }
});

test("unchanged metadata does not unnecessarily invalidate a review", () => {
  const existing = {
    source_page_url: "https://source.example/item/123",
    creator: "Example Creator",
    license_name: "CC BY 4.0",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    rights_statement: "Reuse permitted with attribution.",
    attribution_text: "Credit Example Creator"
  };
  const incoming = {
    sourcePageUrl: existing.source_page_url,
    creator: existing.creator,
    licenseName: existing.license_name,
    licenseUrl: existing.license_url,
    rightsStatement: existing.rights_statement,
    attributionText: existing.attribution_text
  };
  assert.equal(hasRightsMetadataChanged(existing, incoming), false);
});

test("missing optional provider metadata does not erase a previously known rights field", () => {
  const existing = {
    source_page_url: "https://source.example/item/123",
    creator: "Example Creator",
    license_name: "CC BY 4.0",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    rights_statement: "Reuse permitted with attribution.",
    attribution_text: "Credit Example Creator"
  };
  const incoming = {
    sourcePageUrl: existing.source_page_url,
    creator: null,
    licenseName: null,
    licenseUrl: null,
    rightsStatement: null,
    attributionText: null
  };
  assert.equal(hasRightsMetadataChanged(existing, incoming), false);
});


test("provider media hosts are restricted to the v0.3 allowlist", () => {
  assert.deepEqual(
    validateAllowedMediaUrl("library_of_congress", "https://tile.loc.gov/storage/item.jpg"),
    { ok: true, url: "https://tile.loc.gov/storage/item.jpg" }
  );
  assert.deepEqual(
    validateAllowedMediaUrl("wikimedia_commons", "https://upload.wikimedia.org/a/file.jpg#preview"),
    { ok: true, url: "https://upload.wikimedia.org/a/file.jpg" }
  );
  assert.equal(
    validateAllowedMediaUrl("openverse", "https://images.example-cdn.net/photo.jpg").code,
    "provider_host_not_allowlisted"
  );
  assert.equal(
    validateAllowedMediaUrl("library_of_congress", "https://example.com/photo.jpg").code,
    "provider_host_not_allowlisted"
  );
  assert.equal(
    validateAllowedMediaUrl("wikimedia_commons", "https://commons.wikimedia.org/wiki/File.jpg").code,
    "provider_host_not_allowlisted"
  );
});

test("non-HTTPS, credentials, unusual ports, IP literals and local hosts are rejected", () => {
  const rejected = [
    ["library_of_congress", "http://tile.loc.gov/item.jpg"],
    ["library_of_congress", "https://user:pass@tile.loc.gov/item.jpg"],
    ["library_of_congress", "https://tile.loc.gov:8443/item.jpg"],
    ["library_of_congress", "https://127.0.0.1/item.jpg"],
    ["library_of_congress", "https://[::1]/item.jpg"],
    ["library_of_congress", "https://localhost/item.jpg"],
    ["library_of_congress", "https://media.local/item.jpg"],
    ["library_of_congress", "https://media.internal/item.jpg"],
    ["library_of_congress", "not a url"]
  ];

  for (const [provider, url] of rejected) {
    const result = validateAllowedMediaUrl(provider, url);
    assert.equal(result.ok, false, url);
    assert.ok(
      ["invalid_media_url", "unsafe_media_url"].includes(result.code),
      `${url}: unexpected failure code ${result.code}`
    );
  }
});

test("all supported image and video MIME signatures are recognized", () => {
  const signatures = [
    ["image/jpeg", [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]],
    ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ["image/gif", [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]],
    ["image/webp", [0x52, 0x49, 0x46, 0x46, 0x20, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]],
    ["video/mp4", [0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]],
    ["video/webm", [0x1a, 0x45, 0xdf, 0xa3, 0x93, 0x42, 0x82, 0x88]]
  ];

  for (const [mimeType, bytes] of signatures) {
    assert.equal(matchesMediaSignature(mimeType, Uint8Array.from(bytes)), true, mimeType);
  }
});

test("HTML, mismatched and unsupported file signatures are rejected", () => {
  const html = new TextEncoder().encode("<!doctype html><html></html>");
  assert.equal(matchesMediaSignature("image/jpeg", html), false);
  assert.equal(matchesMediaSignature("image/png", Uint8Array.from([0xff, 0xd8, 0xff])), false);
  assert.equal(matchesMediaSignature("application/zip", Uint8Array.from([0x50, 0x4b, 0x03, 0x04])), false);
  assert.equal(matchesMediaSignature("video/mp4", new Uint8Array(12)), false);
});
