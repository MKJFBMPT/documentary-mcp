export type IntendedUse = "commercial_video" | "noncommercial_video";
export type AcquisitionGateFailure =
  | "visual_review_not_approved"
  | "rights_not_verified"
  | "intended_use_mismatch"
  | "rights_review_stale";

export interface RightsMetadataCandidate {
  sourcePageUrl: string | null;
  creator: string | null;
  licenseName: string | null;
  licenseUrl: string | null;
  rightsStatement: string | null;
  attributionText: string | null;
}

export declare function hasRightsMetadataChanged(
  existing: Record<string, unknown> | null,
  incoming: RightsMetadataCandidate
): boolean;

export declare function evaluateAcquisitionRightsGate(
  candidate: Record<string, unknown>,
  activeReview: Record<string, unknown> | null,
  intendedUse: IntendedUse
): AcquisitionGateFailure | null;
