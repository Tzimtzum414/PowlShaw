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
  const { resetField, resetFields = [], typographyV2, ...changes } = patch;
  const next = { ...current };
  for (const key of resetField ? [resetField, ...resetFields] : resetFields) {
    if ((key === "left" || key === "right") && next.marginLevel) {
      const width = { compact: 18, standard: 26, wide: 40 }[next.marginLevel];
      next.typographyV2 = mergeTypographyOverrides(
        { version: 2, layout: { margins: { left: width, right: width } } },
        next.typographyV2 ?? { version: 2 },
      );
      delete next.marginLevel;
    }
    const field = legacyFields[key];
    if (field) delete next[field];
    if (next.typographyV2) next.typographyV2 = resetTypographyField(next.typographyV2, key);
  }
  Object.assign(next, changes);
  if (typographyV2)
    next.typographyV2 = mergeTypographyOverrides(next.typographyV2 ?? { version: 2 }, typographyV2);
  return next;
}
