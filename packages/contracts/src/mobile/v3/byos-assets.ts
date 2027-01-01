export type AssetKind = "dictionary" | "font";

/** Single logical filename within the bundle. Reject absolute paths and traversal. */
export interface AssetFileEntry {
  readonly name: string;
  readonly digest: string;
  readonly bytes: number;
}

/**
 * Content-addressed bundle in vault/assets/v1/{dictionaries,fonts}.
 * Verify every file and the total byte count before marking it installed.
 * A dictionary can require multiple companion files for one catalog entry.
 */
export interface AssetManifestV1 {
  readonly version: 1;
  readonly kind: AssetKind;
  readonly digest: string;
  readonly files: readonly AssetFileEntry[];
  readonly totalBytes: number;
}

/** Local transfer state is separate from the portable manifest. */
export type AssetTransferStatus =
  | "not_present"
  | "available_cloud"
  | "downloading"
  | "installed"
  | "corrupt";
