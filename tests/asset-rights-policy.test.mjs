import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateAcquisitionRightsGate,
  hasRightsMetadataChanged
} from "../src/asset-rights-policy.js";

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
