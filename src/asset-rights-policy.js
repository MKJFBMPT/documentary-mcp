/**
 * Pure rights-policy checks shared by the Worker and Node's built-in test runner.
 * These functions do not perform network or storage operations.
 */

const RIGHTS_SNAPSHOT_FIELDS = [
  ["creator", "creator"],
  ["licenseName", "license_name"],
  ["licenseUrl", "license_url"],
  ["rightsStatement", "rights_statement"],
  ["attributionText", "attribution_text"]
];

/**
 * Mirrors the metadata invalidation rules used when provider search results
 * are upserted into asset_candidates.
 */
export function hasRightsMetadataChanged(existing, incoming) {
  if (!existing) return false;

  const differsWhenProvided = (nextValue, previousValue) =>
    nextValue !== null &&
    nextValue !== undefined &&
    nextValue !== (previousValue ?? null);

  return incoming.sourcePageUrl !== existing.source_page_url ||
    RIGHTS_SNAPSHOT_FIELDS.some(([incomingKey, existingKey]) =>
      differsWhenProvided(incoming[incomingKey], existing[existingKey])
    );
}

/**
 * Returns the exact blocking code used by download_asset_candidate, or null
 * when the rights/visual policy gate permits the request to continue.
 * This does not fetch media or write to R2.
 */
export function evaluateAcquisitionRightsGate(candidate, activeReview, intendedUse) {
  if (candidate.review_status !== "approved") {
    return "visual_review_not_approved";
  }

  if (
    candidate.rights_status !== "verified" ||
    !activeReview ||
    activeReview.outcome !== "verified" ||
    activeReview.user_confirmed !== 1
  ) {
    return "rights_not_verified";
  }

  if (
    activeReview.intended_use !== intendedUse ||
    activeReview.intended_use === "research_only"
  ) {
    return "intended_use_mismatch";
  }

  const snapshotsMatch =
    activeReview.source_page_url_snapshot === candidate.source_page_url &&
    (activeReview.license_name_snapshot ?? null) === (candidate.license_name ?? null) &&
    (activeReview.license_url_snapshot ?? null) === (candidate.license_url ?? null) &&
    (activeReview.rights_statement_snapshot ?? null) === (candidate.rights_statement ?? null) &&
    (activeReview.creator_snapshot ?? null) === (candidate.creator ?? null) &&
    (activeReview.attribution_snapshot ?? null) === (candidate.attribution_text ?? null);

  if (!snapshotsMatch) {
    return "rights_review_stale";
  }

  return null;
}
