export type AcquisitionProvider = "openverse" | "wikimedia_commons" | "library_of_congress";

export type MediaUrlValidation =
  | { ok: true; url: string }
  | {
      ok: false;
      code: "invalid_media_url" | "unsafe_media_url" | "provider_host_not_allowlisted";
      message: string;
    };

export declare function validateAllowedMediaUrl(
  provider: AcquisitionProvider,
  rawUrl: string
): MediaUrlValidation;

export declare function matchesMediaSignature(
  mimeType: string,
  prefix: Uint8Array
): boolean;
