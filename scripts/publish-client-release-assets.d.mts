export const PLATFORM_FILES: {
  readonly android: readonly string[];
  readonly windows: readonly string[];
  readonly linux: readonly string[];
  readonly macos: readonly string[];
  readonly ios: readonly string[];
};

export interface ReleaseAssetEntry {
  readonly name: string;
  readonly state?: string | undefined;
  readonly size: number;
  readonly digest?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export function expectedReleaseAssets(version: string): string[];
export function mergeChecksums(
  assets: readonly ReleaseAssetEntry[],
  local: ReadonlyMap<string, { readonly sha256: string }>,
  previousText: string,
  downloadChecksum?: (name: string) => string,
): string;
