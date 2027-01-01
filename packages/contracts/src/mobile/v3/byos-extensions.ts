/** Entity tags for the translation, dictionaries, fonts and habits streams under
 * vault/extensions/v1. Font and dictionary files stay local. Sealed credentials use a separate store.
 */
export type ExtensionEntityKind =
  | "translation_profile"
  | "translation_book_settings"
  | "dictionary"
  | "font_preference"
  | "font_face"
  | "reading_habits";

/** Resolve custom proxy addresses locally. Only the routing preference travels. */
export type PortableProxyPreference = "inherit" | "auto" | "system" | "direct";

export interface PortableTranslationProfileV1 {
  readonly version: 1;
  readonly id: string;
  readonly name: string;
  readonly kind: "openai_compatible" | "anthropic" | "gemini" | "deepl";
  readonly presetId?: string;
  /** Public service base only. Omit device-local endpoints and strip URL credentials and queries. */
  readonly baseUrl?: string;
  readonly model: string;
  readonly systemPrompt?: string;
  readonly temperature?: number;
  readonly proxy?: PortableProxyPreference;
}

export interface PortableTranslationBookSettingsV1 {
  readonly version: 1;
  readonly bookId: string;
  readonly mode: "off" | "bilingual" | "translation_only";
  readonly targetLang?: string;
}

export type PortableDictionaryFormat = "stardict" | "mdict" | "tsv" | "json";

export interface PortableDictionaryV1 {
  readonly version: 1;
  readonly id: string;
  readonly name: string;
  readonly format: PortableDictionaryFormat;
  readonly language?: string;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly entryCount?: number;
  readonly byteSize?: number;
  /** Legacy metadata only. Dictionary and font files must be installed locally. */
  readonly assetDigest?: string;
}

export type PortableFontRef =
  | { readonly kind: "builtin"; readonly key: string }
  | { readonly kind: "imported"; readonly digest: string; readonly faceIndex?: number };

export interface PortableFontPreferenceV1 {
  readonly version: 1;
  /** Omitted for the global preference. */
  readonly bookId?: string;
  readonly font: PortableFontRef;
  readonly weight?: number;
  /** Normalize the legacy body mode to smart before writing. */
  readonly publisherMode?: "smart" | "preserve" | "uniform";
}

/** Multiple faces may share one asset digest. Face indices start at zero. */
export interface PortableFontFaceV1 {
  readonly version: 1;
  readonly digest: string;
  readonly faceIndex: number;
  readonly family: string;
  readonly name: string;
  readonly weight?: number;
  readonly weightMin?: number;
  readonly weightMax?: number;
  readonly style?: "normal" | "italic" | "oblique";
  readonly stretch?: string | number;
}

export interface PortableReadingHabitsV1 {
  readonly version: 1;
  /** Zero disables idle pause. Null selects the reader default. */
  readonly idlePauseMinutes?: number | null;
  readonly dailyGoalMinutes?: number;
  readonly defaultHighlightStyle?: "fill" | "line" | "wave";
  readonly targetLang?: string;
  readonly activeTranslationProfileId?: string | null;
}

/** Native JSON for Argon2id + XChaCha20-Poly1305. Byte arrays are
 * unsigned octets. Authentication binds the profile outside the payload. */
export interface EncryptedCredentialEnvelopeV1 {
  readonly version: 1;
  readonly mCost: number;
  readonly tCost: number;
  readonly pCost: number;
  /** Exactly 16 bytes. */
  readonly salt: readonly number[];
  /** Exactly 24 bytes. */
  readonly nonce: readonly number[];
  /** Includes the authentication tag. */
  readonly ciphertext: readonly number[];
}

/** Pre-native declaration for legacy readers only. Never upload this DTO directly. */
export interface LegacyEncryptedCredentialEnvelopeV1 {
  readonly version: 1;
  readonly alg: "argon2id-xchacha20-poly1305";
  readonly kdf: {
    readonly salt: string;
    readonly memoryKiB: number;
    readonly iterations: number;
    readonly parallelism: number;
  };
  readonly nonce: string;
  readonly ciphertext: string;
  readonly binding: {
    readonly partitionId: string;
    readonly profileId: string;
    readonly providerKind: PortableTranslationProfileV1["kind"];
    readonly baseUrlDigest: string;
  };
}

export type ReadableCredentialEnvelopeV1 =
  EncryptedCredentialEnvelopeV1 | LegacyEncryptedCredentialEnvelopeV1;
