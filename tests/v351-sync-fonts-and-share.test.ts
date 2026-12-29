// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  classifyCloudNetworkError,
  driveCallback,
  driveFailure,
} from "../apps/client/src/features/profile/cloudPresets";
import {
  canonicalFamilyName,
  extractExplicitVariant,
  findReadingFont,
  sampleSentence,
} from "../apps/client/src/lib/local-fonts";
import {
  ReaderFontFaces,
  readingFonts,
} from "../apps/client/src/components/reading/ReaderFontFaces";
import { createReaderShare, salonExcerptSeed } from "../apps/client/src/reader/readerShare";
import type { CustomReadingFont } from "../apps/client/src/ports/types";

describe("v3.5.1 cloud sync China proxy & OneDrive diagnostics", () => {
  it("classifies offline, connection_reset, proxy_error and OneDrive custom client errors", () => {
    expect(classifyCloudNetworkError("offline")).toContain("离线");
    expect(classifyCloudNetworkError("connection_reset 10054")).toContain("重置");
    expect(classifyCloudNetworkError("proxy_error socks5")).toContain("自动检测本机代理");
    const unconfigured = driveFailure({ code: "onedrive_not_configured" }, "onedrive");
    expect(unconfigured.kind).toBe("configuration");
    expect(unconfigured.message).toContain("自定义 Microsoft 应用编号");
    expect(driveFailure({ code: "invalid_custom_client_id" }, "onedrive").message).toContain(
      "UUID",
    );
  });

  it("validates trimmed manual callback URLs for desktop loopback and mobile scheme", () => {
    expect(
      driveCallback(
        "  com.powlshaw.app://oauth/onedrive?code=abc123&nonce=1234567890abcdef  ",
        "onedrive",
      ),
    ).toEqual({
      nonce: "1234567890abcdef",
      code: "abc123",
      error: null,
    });
    expect(
      driveCallback(
        "http://127.0.0.1:43210/oauth/gdrive?code=xyz&nonce=1234567890abcdef",
        "gdrive",
      ),
    ).toEqual({
      nonce: "1234567890abcdef",
      code: "xyz",
      error: null,
    });
    expect(
      driveCallback("com.powlshaw.app://oauth/gdrive?code=xyz&nonce=1234567890abcdef", "onedrive"),
    ).toBeNull();
  });

  it("allows safe Chinese technical terms in SyncErrorNotice while blocking URLs and stack traces", () => {
    const src = readFileSync("apps/client/src/features/profile/SyncHistoryPanel.tsx", "utf8");
    expect(src).toContain("SOCKS5h?");
    expect(src).toContain("Google Drive|OneDrive|WebDAV");
    expect(src).toContain("https?:\\/\\/");
  });
});

describe("v3.5.1 font R/M/B aggregation, CSS validity & copyright specimen filter", () => {
  it("strips R/M/B/W04/GB/Chinese suffixes while preserving SC/TC script markers", () => {
    expect(canonicalFamilyName("方正屏显雅宋-R.ttf")).toBe("方正屏显雅宋");
    expect(canonicalFamilyName("方正屏显雅宋-M.ttf")).toBe("方正屏显雅宋");
    expect(canonicalFamilyName("方正屏显雅宋-B.ttf")).toBe("方正屏显雅宋");
    expect(canonicalFamilyName("苍耳今楷01-W04.ttf")).toBe("苍耳今楷01");
    expect(canonicalFamilyName("京華老宋体_v2.0.ttf")).toBe("京華老宋体");
    expect(canonicalFamilyName("FZPingXianYaSongS-R-GB")).toBe("FZPingXianYaSongS");
    expect(canonicalFamilyName("Source Han Serif SC Light")).toBe("Source Han Serif SC");
    expect(canonicalFamilyName("Source Han Serif TC Bold")).toBe("Source Han Serif TC");
    expect(extractExplicitVariant("方正屏显雅宋-M.ttf")).toMatchObject({
      code: "M",
      weight: 500,
    });
  });

  it("aggregates multi-file R/M/B custom fonts into one family with independent per-file CSS faces", () => {
    const files: CustomReadingFont[] = [
      {
        id: "f-r",
        name: "方正屏显雅宋-R",
        family: "FZPingXianYaSongS-R-GB",
        familyGroup: "方正屏显雅宋",
        originalFamily: "FZPingXianYaSongS",
        variantCode: "R",
        variantLabel: "R · 常规",
        fileName: "方正屏显雅宋-R.ttf",
        url: "asset://localhost/font/r",
        bytes: 1000,
        weight: 400,
        italic: false,
      },
      {
        id: "f-m",
        name: "方正屏显雅宋-M",
        family: "FZPingXianYaSongS-M-GB",
        familyGroup: "方正屏显雅宋",
        originalFamily: "FZPingXianYaSongS",
        variantCode: "M",
        variantLabel: "M · 中等",
        fileName: "方正屏显雅宋-M.ttf",
        url: "asset://localhost/font/m",
        bytes: 1000,
        weight: 400, // Deliberate OS/2 400 collision!
        italic: false,
      },
      {
        id: "f-b",
        name: "方正屏显雅宋-B",
        family: "FZPingXianYaSongS-B-GB",
        familyGroup: "方正屏显雅宋",
        originalFamily: "FZPingXianYaSongS",
        variantCode: "B",
        variantLabel: "B · 粗体",
        fileName: "方正屏显雅宋-B.ttf",
        url: "asset://localhost/font/b",
        bytes: 1000,
        weight: 700,
        italic: false,
      },
    ];
    const all = readingFonts(files);
    const custom = all.filter((f) => f.source === "custom");
    expect(custom).toHaveLength(1);
    expect(custom[0]!.label).toBe("方正屏显雅宋");
    expect(custom[0]!.subtitle).toBe("FZPingXianYaSongS");
    expect(custom[0]!.variants).toHaveLength(3);
    expect(custom[0]!.variants!.map((v) => v.label)).toEqual(["R · 常规", "M · 中等", "B · 粗体"]);
    // Selecting non-primary variant resolves via findReadingFont to its own CSS face
    const resolvedM = findReadingFont(all, "f-m");
    expect(resolvedM?.cssFamily).toContain("PowlShawCustom_f-m");

    const css = String(ReaderFontFaces({ fonts: files }).props.children);
    expect(css).not.toContain("font-style:Regular");
    expect(css).not.toContain("font-style:Bold");
    expect(css).toContain("font-style:normal");
    expect(css).toContain("PowlShawCustom_f-r");
    expect(css).toContain("PowlShawCustom_f-m");
    expect(css).toContain("PowlShawCustom_f-b");
  });

  it("filters out copyright, ISBN, CIP metadata while preserving original English sentences in English books", () => {
    expect(
      sampleSentence([
        { index: 0, id: "0", text: "Copyright © 2023 by SDX Joint Publishing Company" },
        { index: 1, id: "1", text: "图书在版编目（CIP）数据 ISBN 978-7-108-00000-0" },
        { index: 2, id: "2", text: "版权所有，未经许可不得翻印。" },
        { index: 3, id: "3", text: "正文第一句用于测试字体效果。正文第二句。" },
      ]),
    ).toBe("正文第一句用于测试字体效果。");

    // Pure English book should display its own original English prose sentence, not Chinese fallback
    expect(
      sampleSentence([
        { index: 0, id: "0", text: "Copyright © 2024 Example Press. All rights reserved." },
        { index: 1, id: "1", text: "ISBN 978-0-123456-78-9" },
        {
          index: 2,
          id: "2",
          text: "It was a bright cold day in April, and the clocks were striking thirteen. Winston Smith walked briskly home.",
        },
      ]),
    ).toBe("It was a bright cold day in April, and the clocks were striking thirteen.");

    // Falls back to plain functional preview sentence if all paragraphs are copyright metadata
    const fallback = sampleSentence([
      {
        index: 0,
        id: "0",
        text: "Copyright © 2023 by SDX Joint Publishing Company. All rights reserved.",
      },
    ]);
    expect(fallback).toBe("中文正文排版预览，包含标点、数字 123 与 English。");
    expect(fallback).not.toMatch(/copyright|sdx|微风|素纸|晨光/i);
  });
});

describe("v3.5.1 minimalist reader overlays & in-reader share state machine", () => {
  it("removes FontComparison and 永字 swatch from ReaderTypographyDrawer, renders font names in own typeface, and removes DisplayOptions from ReaderHud menu", () => {
    const drawer = readFileSync("apps/client/src/reader/ReaderTypographyDrawer.tsx", "utf8");
    const hud = readFileSync("apps/client/src/reader/ReaderHud.tsx", "utf8");
    const css = readFileSync("apps/client/src/reader/reader.css", "utf8");
    expect(drawer).not.toContain("FontComparison");
    expect(drawer).not.toContain("对比字体");
    expect(drawer).not.toContain("永字");
    expect(drawer).toContain("fontFamily: faceCssFamily");
    expect(drawer).toContain("fontWeight: faceWeight");
    expect(drawer).toContain("listed.length > 10");
    expect(css).toContain("font-synthesis-weight: none");
    expect(hud).not.toContain("<DisplayOptions");
    expect(hud).not.toContain("当前段引导");
  });

  it("preserves reader across guest login resume, publish, cancel, and revokes synchronously on D94", async () => {
    let gen = 1;
    let signedIn = false;
    let currentTicket = null as ReturnType<ReturnType<typeof createReaderShare>["peek"]>;
    const ctrl = createReaderShare(
      (next) => {
        currentTicket = next;
      },
      () => gen,
      () => signedIn,
    );
    const localBook = {
      id: "book-1",
      origin: "local" as const,
      stableIdentity: "local:abc",
      title: "看不见的城市",
      author: "卡尔维诺",
    };
    const coBook = { ...localBook, id: "co-1", origin: "coreading" as const };
    const req = {
      destination: "circle" as const,
      quote: "城市不会泄露自己的过去。",
      chapterKey: "ch1",
      chapterIndex: 0,
      visible: () => true,
    };

    // Co-reading books cannot use ordinary excerpt sharing
    expect(ctrl.begin(req, coBook, true, () => true)).toBe(false);

    // Guest begins in auth phase without closing reader
    expect(ctrl.begin(req, localBook, false, () => true)).toBe(true);
    expect(currentTicket?.phase).toBe("auth");

    // Committed guest login increments generation and resumes to compose without auto-publish
    gen += 1;
    signedIn = true;
    expect(ctrl.resume(currentTicket!)).toBe(true);
    expect(currentTicket?.phase).toBe("compose");

    // Pending result keeps editor open for retry
    const pendingRes = await ctrl.publish(currentTicket!, async () => "pending", vi.fn());
    expect(pendingRes).toBe("pending");
    expect(currentTicket).not.toBeNull();

    // Confirmed publish closes editor and triggers commit callback
    const committed = vi.fn();
    const okRes = await ctrl.publish(currentTicket!, async () => "published", committed);
    expect(okRes).toBe("published");
    expect(committed).toHaveBeenCalledOnce();
    expect(currentTicket).toBeNull();

    // D94 revocation synchronously closes matching active share
    expect(ctrl.begin(req, localBook, true, () => true)).toBe(true);
    expect(currentTicket).not.toBeNull();
    ctrl.revoke(new Set(["book-1"]));
    expect(currentTicket).toBeNull();

    expect(salonExcerptSeed("月落乌啼", "枫桥夜泊")).toBe("> 月落乌啼\n\n—— 摘自《枫桥夜泊》\n\n");
  });
});
