import { quickMargins, storedTypography, publisherEdits } from "../apps/client/src/lib/typography";
vi.mock("@/reader/mark-ranges", () => import("../apps/client/src/reader/mark-ranges"));
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_READER_TYPOGRAPHY_V2 as defaults,
  mergeReaderTypography,
  typographyScales,
  type TypographyField,
} from "../packages/contracts/src";
import { applyBookTypographyPatch } from "../apps/client/src/lib/bookTypography";
import {
  delayedSave,
  fieldPatch,
  fieldValue,
  legacySize,
  resolveTypography,
  typographyVars,
  typographyValue,
} from "../apps/client/src/lib/typography";
import { DEFAULT_TYPOGRAPHY_PREFS as base } from "../apps/client/src/ports/client-port";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("round trips all precise numeric controls at both limits and every tick", () => {
  expect(typographyValue(resolveTypography(base))).toEqual(defaults);
  expect(typographyVars(resolveTypography(base))).not.toHaveProperty("--type-top");
  expect(typographyVars(resolveTypography(base))).not.toHaveProperty("--type-bottom");
  expect(resolveTypography({ ...base, lineHeight: 2.08 }).typographyV2?.paragraph?.lineHeight).toBe(
    2.08,
  );
  for (const [key, [min, max, step, initial]] of Object.entries(typographyScales)) {
    const field = key as TypographyField;
    expect(fieldValue(defaults, field)).toBe(initial);
    for (let i = 0; i <= Math.round((max - min) / step); i++) {
      const n = Math.round((min + step * i) * 100) / 100;
      const value = mergeReaderTypography(defaults, fieldPatch(field, n));
      expect(fieldValue(value, field)).toBe(n);
    }
  }
  expect(legacySize(47.5)).toBe(28);
  expect(legacySize(12)).toBe(13);
});

it("keeps migrated choices under sparse book edits and clears only requested leaves", () => {
  const global = resolveTypography({
    ...base,
    fontKey: "wenkai",
    fontSizePx: 23,
    marginPreset: "wide",
    twoColumnDesktop: false,
    typographyV2: { version: 2, layout: { margins: { left: 135 } }, font: { weight: 450 } },
  });
  expect(global.typographyV2?.font).toMatchObject({
    size: 23,
    weight: 450,
    publisherMode: "smart",
  });
  expect(global.typographyV2?.layout?.columns).toBe("single");
  const book = applyBookTypographyPatch(
    { marginLevel: "compact", fontSizePx: 21, spreadColumns: 2 },
    {
      typographyV2: {
        version: 2,
        font: { size: 47.5 },
        paragraph: { wordSpacing: 0.45 },
        layout: { margins: { top: 0 } },
        navigation: { motionSpeed: "slow" },
      },
    },
  );
  const prefs = resolveTypography(global, book);
  expect(prefs.fontSizePx).toBe(47.5);
  expect(typographyVars(prefs)).toMatchObject({
    "--type-word": "0.45em",
    "--type-top": "0px",
    "--type-speed": 1.55,
  });
  const reset = applyBookTypographyPatch(book, { resetFields: ["left", "size", "columns"] });
  expect(reset).toEqual({
    typographyV2: {
      version: 2,
      paragraph: { wordSpacing: 0.45 },
      layout: { margins: { right: 18, top: 0 } },
      navigation: { motionSpeed: "slow" },
    },
  });
  const final = resolveTypography(global, reset);
  expect(final.fontSizePx).toBe(23);
  expect(final.typographyV2?.layout?.margins?.bottom).toBeUndefined();
  expect(final.typographyV2?.layout).toMatchObject({
    columns: "single",
    margins: { left: 135, right: 18, top: 0 },
  });
  expect(resolveTypography(global, applyBookTypographyPatch(book, null))).toEqual(global);
});

it("flushes only the latest preview after 300 ms or immediately at exit", () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const saver = delayedSave(),
    save = vi.fn();
  saver.schedule(() => save(1));
  vi.advanceTimersByTime(200);
  saver.schedule(() => save(2));
  vi.advanceTimersByTime(299);
  expect(save).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  saver.schedule(() => save(3));
  saver.flush();
  vi.advanceTimersByTime(300);
  expect(save.mock.calls).toEqual([[2], [3]]);
});

it("retains paused local values and only shadows explicit publisher fields", () => {
  const global = storedTypography(base);
  const saved = { enabled: false, typographyV2: { version: 2 as const, font: { size: 33 } } };
  expect(resolveTypography(global, saved).fontSizePx).toBe(base.fontSizePx);
  expect(publisherEdits(global, saved).font?.size).toBeUndefined();
  expect(resolveTypography(global, { ...saved, enabled: true }).fontSizePx).toBe(33);
  const asym = { left: 18, right: 32, top: 20, bottom: 24 };
  expect(quickMargins(asym, 20, false)).toEqual({ left: 20, right: 34 });
  expect(quickMargins(asym, 20, true)).toEqual({ left: 20, right: 20 });
});
