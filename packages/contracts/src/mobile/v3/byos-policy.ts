import type { PortableFontPreferenceV1, PortableReadingHabitsV1 } from "./byos-extensions.ts";

/** Independent of original book transfer. Catalog entries never grant file transfer. */
export interface ByosExtensionPolicy {
  readonly syncTranslationProfiles: boolean;
  readonly syncTranslationBookSettings: boolean;
  readonly syncDictionaryCatalog: boolean;
  readonly syncDictionaryFiles: false;
  readonly syncFontPreferences: boolean;
  readonly syncFontFiles: false;
  readonly syncReadingHabits: boolean;
  /** Changed only through byos_set_translation_key_sync. */
  readonly encryptedTranslationKeys: boolean;
}

/** Local IPC view only. Unlock status must never become a portable policy. */
export interface ByosExtensionPolicyView extends ByosExtensionPolicy {
  readonly translationKeysUnlocked?: boolean;
}

export type ByosExtensionPolicyPatch = Partial<
  Omit<ByosExtensionPolicy, "encryptedTranslationKeys" | "syncFontFiles" | "syncDictionaryFiles">
>;

export const DEFAULT_BYOS_EXTENSION_POLICY = Object.freeze({
  syncTranslationProfiles: true,
  syncTranslationBookSettings: true,
  syncDictionaryCatalog: true,
  syncDictionaryFiles: false,
  syncFontPreferences: true,
  syncFontFiles: false,
  syncReadingHabits: true,
  encryptedTranslationKeys: false,
} as const satisfies ByosExtensionPolicy);

export interface ByosSyncPolicy {
  readonly syncReadingData: boolean;
  readonly syncNotes: boolean;
  readonly syncPreferences: boolean;
  readonly syncBookFiles: boolean;
  readonly excludedBookIds: readonly string[];
  readonly autoSyncMode?: "off" | "launch" | "smart";
  readonly syncConcurrency?: number;
  /** Older policies omit this object. Missing flags use DEFAULT_BYOS_EXTENSION_POLICY. */
  readonly extensions?: Partial<ByosExtensionPolicy>;
}

/**
 * Device-local names from both legacy preferences and typography v2. Apply the
 * same rule to book overrides. Construct portable DTOs from their allowlists,
 * never by removing just these keys from a device settings object.
 */
export const BYOS_DEVICE_LOCAL_FIELDS = Object.freeze([
  "size",
  "fontSize",
  "fontSizePx",
  "lineHeight",
  "paragraphBefore",
  "paragraphAfter",
  "letterSpacing",
  "wordSpacing",
  "firstLineIndent",
  "textAlign",
  "margins",
  "left",
  "right",
  "top",
  "bottom",
  "marginPreset",
  "marginLevel",
  "columns",
  "spreadColumns",
  "twoColumnDesktop",
  "columnGap",
  "maxLineWidth",
  "layoutMode",
  "writingDirection",
  "turnMode",
  "pageTurnMode",
  "pageTurnAnimation",
  "motionSpeed",
  "oneHandNextOnly",
  "volumeKeyTurn",
  "showHeaderFooterMeta",
  "statusBar",
  "immersiveHideStatusBar",
  "localPath",
  "filePath",
] as const);

type Expect<T extends true> = T;
type Defaults = typeof DEFAULT_BYOS_EXTENSION_POLICY;
type PortableSetting = keyof PortableFontPreferenceV1 | keyof PortableReadingHabitsV1;

/** @internal Compile-time regression tests. These emit no code and stay out of the public barrel. */
export type ByosPolicyContractTests = [
  legacyPolicy: Expect<
    {
      syncReadingData: true;
      syncNotes: true;
      syncPreferences: true;
      syncBookFiles: true;
      excludedBookIds: readonly [];
    } extends ByosSyncPolicy
      ? true
      : false
  >,
  binaryTransferDisabled: Expect<
    ByosExtensionPolicy extends { syncDictionaryFiles: false; syncFontFiles: false } ? true : false
  >,
  binaryTransferNotEditable: Expect<
    Extract<keyof ByosExtensionPolicyPatch, "syncDictionaryFiles" | "syncFontFiles"> extends never
      ? true
      : false
  >,
  catalogWithoutFiles: Expect<
    Defaults extends { syncDictionaryCatalog: true; syncDictionaryFiles: false } ? true : false
  >,
  preferencesWithoutFonts: Expect<
    Defaults extends { syncFontPreferences: true; syncFontFiles: false } ? true : false
  >,
  profilesWithoutCredentials: Expect<
    Defaults extends { syncTranslationProfiles: true; encryptedTranslationKeys: false }
      ? true
      : false
  >,
  noDeviceLayout: Expect<
    Extract<PortableSetting, (typeof BYOS_DEVICE_LOCAL_FIELDS)[number]> extends never ? true : false
  >,
];
