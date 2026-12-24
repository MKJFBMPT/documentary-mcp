export interface LocImageVariants {
  thumbnailUrl: string | null;
  mediaUrl: string | null;
  width: number | null;
  height: number | null;
}
export function selectLocImageVariants(urls: string[]): LocImageVariants;
