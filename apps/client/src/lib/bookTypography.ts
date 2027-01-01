import {
  marginWidths,
  mergeClientTypography,
  normalizeTypographyOverride,
  resetClientTypographyFields,
  type ClientBookTypography,
  type ClientTypographyField,
} from "./typography";
import type { BookTypographyPatch } from "@/ports/types";

type BookPatch = Omit<BookTypographyPatch, "resetField" | "resetFields"> &
  ClientBookTypography & {
    resetField?: ClientTypographyField;
    resetFields?: readonly ClientTypographyField[];
  };

// Clear a mirrored v1 field too, otherwise it would shadow the global value after reset.
const legacyFields: Partial<Record<ClientTypographyField, keyof ClientBookTypography>> = {
  family: "fontFamily",
  size: "fontSizePx",
  publisherMode: "usePublisherStyles",
  lineHeight: "lineHeight",
  columns: "spreadColumns",
  writingDirection: "layoutMode",
  turnMode: "pageTurnAnimation",
};

export function applyBookTypographyPatch(
  current: ClientBookTypography | null,
  patch: BookPatch | null,
): ClientBookTypography | null {
  if (patch === null) return null;
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean")
    throw new Error("本书排版开关无效");
  const { resetField, resetFields = [], typographyV2, ...changes } = patch;
  const fields = resetField ? [resetField, ...resetFields] : resetFields;
  const next = { ...current, ...changes };
  if (typographyV2)
    next.typographyV2 = mergeClientTypography(next.typographyV2 ?? { version: 2 }, typographyV2);

  // Apply resets last so the same patch cannot restore a stale mirror.
  if (next.marginLevel && (fields.includes("left") || fields.includes("right"))) {
    const width = marginWidths[next.marginLevel];
    next.typographyV2 = mergeClientTypography(
      { version: 2, layout: { margins: { left: width, right: width } } },
      next.typographyV2 ?? { version: 2 },
    );
    delete next.marginLevel;
  }
  for (const key of fields) {
    const field = legacyFields[key];
    if (field) delete next[field];
  }
  // Keep a version-only row so persistence overwrites the last removed V2 field.
  if (next.typographyV2)
    next.typographyV2 = normalizeTypographyOverride(
      resetClientTypographyFields(next.typographyV2, fields),
    );
  return next;
}

export { activeBookTypography } from "@powlshaw/contracts";

if (import.meta.vitest) {
  const { it, expect } = import.meta.vitest;
  it("clears both book font representations without restoring a stale mirror", () => {
    const current = {
      enabled: true,
      fontFamily: "sans",
      fontSizePx: 20,
      usePublisherStyles: true,
      typographyV2: {
        version: 2,
        font: { family: "default", size: 20.5, weight: 550, publisherMode: "preserve" },
      },
    } as const;
    const clean = applyBookTypographyPatch(current, {
      fontFamily: "default",
      resetField: "family",
      resetFields: ["size", "weight", "publisherMode"],
    });
    expect(clean).toEqual({ enabled: true, typographyV2: { version: 2 } });
    expect(applyBookTypographyPatch(current, null)).toBeNull();
    expect(current.typographyV2.font.size).toBe(20.5);
  });
}
