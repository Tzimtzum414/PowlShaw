import { expect, it } from "vitest";
import {
  DEFAULT_READER_TYPOGRAPHY_V2 as defaults,
  migrateReaderTypographyV1,
  mergeReaderTypography,
  mergeTypographyOverrides,
  resetTypographyField,
  typographyOverrideSchema,
  normalizeCustomMarkColor,
  publisherStyleManifestSchema,
} from "../packages/contracts/src/index";

it("reads old preferences, preserving explicit switches and quantizing decimal ticks", () => {
  expect(migrateReaderTypographyV1({})).toEqual(defaults);
  const fromV1 = migrateReaderTypographyV1({
    usePublisherStyles: false,
    fontKey: "wenkai",
    lineHeight: 1.85000000001,
    marginPreset: "wide",
    twoColumnDesktop: false,
    pageTurnMode: "slide",
  });
  expect(fromV1.font).toMatchObject({ publisherMode: "uniform", family: "wenkai" });
  expect(fromV1.layout).toMatchObject({ columns: "single", margins: { left: 40, right: 40 } });
  expect(fromV1.navigation.turnMode).toBe("slide");
  expect(fromV1.paragraph.lineHeight).toBe(1.85);
  expect(defaults.layout.columns).toBe("auto");
});
it("keeps per-book overrides sparse through merge, serialization and reset", () => {
  const next = mergeTypographyOverrides(
    { version: 2, font: { weight: 450 }, layout: { margins: { right: 8 } } },
    { version: 2, font: { size: 18.51 }, layout: { margins: { left: 0 } } },
  );
  expect(next).toEqual({
    version: 2,
    font: { weight: 450, size: 18.5 },
    layout: { margins: { left: 0, right: 8 } },
  });
  const reset = resetTypographyField(JSON.parse(JSON.stringify(next)), "left");
  expect(reset.layout?.margins).toEqual({ right: 8 });
  expect(mergeReaderTypography(defaults, reset).layout.margins).toEqual({
    left: 26,
    right: 8,
    top: 32,
    bottom: 30,
  });
  for (const bad of [
    { version: 3 },
    { version: 2, font: { weight: 800 } },
    { version: 2, layout: { margins: { bottom: 121 } } },
    { version: 2, navigation: { turnMode: "script" } },
  ])
    expect(typographyOverrideSchema.safeParse(bad).success).toBe(false);
});
it("accepts only structured book styles and declared font refs", () => {
  const fonts = ["body", "heading"];
  const manifest = {
    version: 1,
    fontRefs: fonts,
    styles: {
      body: { fontRef: "body" },
      heading: { fontRef: "heading", semanticRole: "heading", relativeFontSize: 1.5 },
    },
  };
  expect(publisherStyleManifestSchema.parse(manifest)).toEqual(manifest);
  for (const style of [
    { fontRef: "missing" },
    { fontRef: "../x" },
    { css: "body{}" },
    { onClick: "alert()" },
    { position: "fixed" },
    { fontWeight: 800 },
  ])
    expect(
      publisherStyleManifestSchema.safeParse({ ...manifest, styles: { test: style } }).success,
    ).toBe(false);
});
it("keeps legacy palette colors and rejects CSS in optional overrides", () => {
  expect(normalizeCustomMarkColor("#ab01cF")).toBe("#AB01CF");
  for (const invalid of [
    "#fff",
    "#ffffffaa",
    "red",
    " #ffffff",
    "url(x)",
    "#123456;",
    "var(--a)",
    null,
  ])
    expect(() => normalizeCustomMarkColor(invalid)).toThrow();
});
