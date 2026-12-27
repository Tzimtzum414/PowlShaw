import {
  mergeTypographyOverrides,
  resetTypographyField,
  type TypographyField,
} from "@powlshaw/contracts";
import type { BookTypographyOverride, BookTypographyPatch } from "@/ports/types";

// Clear a mirrored v1 field too, otherwise it would shadow the global value after reset.
const legacyFields: Partial<Record<TypographyField, keyof BookTypographyOverride>> = {
  family: "fontFamily",
  size: "fontSizePx",
  publisherMode: "usePublisherStyles",
  lineHeight: "lineHeight",
  columns: "spreadColumns",
  writingDirection: "layoutMode",
  turnMode: "pageTurnAnimation",
};

export function applyBookTypographyPatch(
  current: BookTypographyOverride | null,
  patch: BookTypographyPatch | null,
): BookTypographyOverride | null {
  if (!patch) return null;
  const { resetField, typographyV2, ...changes } = patch;
  const next = { ...current };
  if (resetField) {
    const field = legacyFields[resetField];
    if (field) delete next[field];
    if (next.typographyV2) next.typographyV2 = resetTypographyField(next.typographyV2, resetField);
  }
  Object.assign(next, changes);
  if (typographyV2)
    next.typographyV2 = mergeTypographyOverrides(next.typographyV2 ?? { version: 2 }, typographyV2);
  return next;
}
