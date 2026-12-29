import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allowIntentPrefetch,
  canRefreshInBackground,
  hasNavigationBudget,
  noteBackgroundFailure,
} from "../apps/web/src/lib/ui/background-requests";

import { browserUpdatePlatform } from "../apps/web/src/lib/ui/app-update-check";

it("selects the browser installer before querying staged releases", () => {
  expect(browserUpdatePlatform("Linux; Android 13", 5)).toBe("android");
  expect(browserUpdatePlatform("Macintosh; Intel Mac OS X", 5)).toBe("ios");
  expect(browserUpdatePlatform("Macintosh; Intel Mac OS X", 0)).toBeUndefined();
  expect(browserUpdatePlatform("Windows NT 10.0", 0)).toBe("windows");
  expect(browserUpdatePlatform("X11; Linux x86_64", 0)).toBe("linux");
});

const start = Date.UTC(2026, 11, 29);
function signal(...values: (number | string)[]) {
  vi.stubGlobal("performance", {
    getEntriesByType: () => [
      {
        serverTiming: values.map((description) => ({
          name: "ps-nav",
          description: String(description),
        })),
      },
    ],
  });
}
afterEach(() => vi.unstubAllGlobals());

describe("optional browser traffic", () => {
  it("defaults to hold for missing, old, ambiguous or unbounded hints", () => {
    for (const hints of [[], ["hold"], [start], [start + 43200001], [start + 1, "hold"]]) {
      signal(...hints);
      expect(hasNavigationBudget(start)).toBe(false);
    }
  });

  it("resumes on intent only while visible, online and healthy, without catching up", () => {
    signal(start + 120000);
    vi.stubGlobal("document", { hidden: true });
    expect(allowIntentPrefetch(start)).toBe(false);
    vi.stubGlobal("document", { hidden: false });
    for (const network of [
      { onLine: false },
      { connection: { effectiveType: "2g" } },
      { connection: { saveData: true } },
    ]) {
      vi.stubGlobal("navigator", network);
      expect(allowIntentPrefetch(start)).toBe(false);
    }
    vi.stubGlobal("navigator", { onLine: true });
    expect(allowIntentPrefetch(start)).toBe(true);
    expect(allowIntentPrefetch(start + 1000)).toBe(false);
    expect(allowIntentPrefetch(start + 3000)).toBe(true);
    expect(allowIntentPrefetch(start + 120000)).toBe(false);
  });

  it("respects Retry-After in both formats and never shortens a longer cooldown", () => {
    noteBackgroundFailure(
      new Response(null, { status: 429, headers: { "Retry-After": "600" } }),
      start,
    );
    noteBackgroundFailure(undefined, start + 1);
    expect(canRefreshInBackground(start + 599999)).toBe(false);
    expect(canRefreshInBackground(start + 600000)).toBe(true);
    noteBackgroundFailure(
      new Response(null, {
        status: 503,
        headers: { "Retry-After": new Date(start + 1200000).toUTCString() },
      }),
      start + 600000,
    );
    expect(canRefreshInBackground(start + 1199999)).toBe(false);
    expect(canRefreshInBackground(start + 1200000)).toBe(true);
  });
});
