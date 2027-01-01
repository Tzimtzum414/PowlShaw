// Browser port only. Fulfil the scoped font request from an existing open font.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const web = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const root = fileURLToPath(new URL("../../../apps/client/", import.meta.url));
const client = createRequire(join(root, "package.json"));
const { preview } = await import(pathToFileURL(client.resolve("vite")).href);
const { chromium } = web("@playwright/test");
const executablePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find((p) => p && existsSync(p));
const server = await preview({ root, configFile: false, preview: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath });
  for (const [width, height] of [
    [360, 800],
    [390, 844],
    [1280, 800],
    [420, 800],
  ]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const url = "http://psreader.localhost/v3/" + "a".repeat(32) + "/publisher_f0";
    const delayed = Promise.withResolvers();
    await page.route(url, async (route) => {
      if (width === 420) await delayed.promise;
      return route.fulfill({
        path: join(root, "../web/assets/fonts-source/JetBrainsMono-Variable.ttf"),
        contentType: "font/ttf",
        headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
      });
    });
    await page.addInitScript(
      ({ width, url }) => {
        const put = (key, v) => localStorage.setItem("ps_v3_" + key, JSON.stringify(v));
        put("appearance", {
          themePreference: width === 390 ? "dark" : "light",
          interfacePaper: "gallery",
        });
        put("typography", {
          fontSizePx: 18,
          pageTurnMode: "none",
          nightPaper: "obsidian",
          usePublisherStyles: true,
          typographyV2: { version: 2, font: { publisherMode: "preserve" } },
        });
        const paragraphs = [
          "A letter from the sea",
          "远方的朋友，你好。",
          "春风又绿江南岸明月何时照我还",
          "月",
        ].map((text, index) => ({ text, index, id: "p" + index }));
        const publisher = {
          manifest: {
            version: 1,
            fontRefs: ["f0"],
            styles: {
              s0: { fontRef: "f0", fallbackFamily: "serif" },
              s1: { semanticRole: "letter", fallbackFamily: "cursive", relativeFontSize: 1.2 },
              s2: { semanticRole: "verse", whiteSpace: "pre-wrap", textAlign: "center" },
              s3: { semanticRole: "ruby", writingMode: "vertical-rl" },
              s4: { fontWeight: 600, emphasis: "dot" },
            },
          },
          fonts: { f0: url },
          layout: {
            paragraphs: {
              0: { styleId: "s0" },
              1: { styleId: "s1", runs: [{ start: 0, end: 2, styleId: "s4" }] },
              2: { styleId: "s2", breaks: [7] },
              3: { styleId: "s3" },
            },
          },
        };
        const chapters = [
          {
            index: 0,
            key: "c0",
            title: "海上的信",
            wordCount: 48,
            paragraphs,
            html: "<p>A letter from the sea</p><p>远方的朋友，你好。</p><p>春风又绿江南岸明月何时照我还</p><p><ruby>月<rt>yuè</rt></ruby></p>",
            publisher,
          },
          {
            index: 1,
            key: "c1",
            title: "固定页",
            wordCount: 3,
            paragraphs: ["容器内的首段", "同一容器的下一段"].map((text, index) => ({
              text,
              index,
              id: "page" + index,
            })),
            html: "",
            publisher: {
              ...publisher,
              layout: {
                fixedFlow: {
                  canvas: { width: 800, height: 1000 },
                  containers: [
                    { start: 0, endExclusive: 2, box: { x: 80, y: 150, width: 600, height: 200 } },
                  ],
                },
                paragraphs: { 0: { styleId: "s1" }, 1: { styleId: "s1" } },
              },
            },
          },
        ];
        if (width === 420) {
          const long = Array.from({ length: 90 }, (_, index) => ({
            index,
            id: "line" + index,
            text: "ill lit. ".repeat(12),
          }));
          chapters[0].paragraphs = long;
          chapters[0].html = "";
          publisher.layout.paragraphs = Object.fromEntries(
            long.map((p) => [p.index, { styleId: "s0" }]),
          );
        }
        put("books", [
          {
            id: "letters",
            title: "海上的信",
            origin: "local",
            format: "EPUB",
            stableIdentity: "letters",
            author: "测试",
            storageMode: "copy",
            bindingStatus: "ready",
            groupIds: [],
            currentChapterIndex: 0,
            ...(width === 420
              ? {
                  currentLocator: {
                    chapterIndex: 0,
                    chapterKey: "c0",
                    paragraphIndex: 52,
                    offsetUtf16: 0,
                  },
                }
              : {}),
            currentChapterTitle: chapters[0].title,
            totalChapters: 2,
            completedChapterKeys: [],
            progressPercent: 0,
            isFinished: false,
            importedAt: "2026-01-01T00:00:00Z",
            offlineReady: true,
            fileSizeBytes: 1000,
          },
        ]);
        put("chapters_letters", chapters);
      },
      { width, url },
    );
    await page.goto(server.resolvedUrls.local[0]);
    await page.locator("[data-shelf-book]").first().click();
    await page.locator(".reader-paragraph[data-publisher]").first().waitFor();
    const family = (i) =>
      page
        .locator('[data-para-index="' + i + '"]')
        .evaluate((el) => getComputedStyle(el).fontFamily);
    const installed = (expected) =>
      page.waitForFunction(
        (n) =>
          Array.from(document.fonts).filter((face) => face.family.includes("PSPub_")).length === n,
        expected,
      );
    if (width === 420) {
      const visible = () =>
        page.waitForFunction(() => {
          const rect = document.querySelector('[data-para-index="52"]').getClientRects()[0];
          return (
            rect.x >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
          );
        });
      await visible();
      const before = await page.locator(".reader-track").evaluate((el) => el.scrollWidth);
      delayed.resolve();
      await installed(1);
      await page.waitForFunction(
        (w) => document.querySelector(".reader-track").scrollWidth !== w,
        before,
      );
      await visible();
      assert.deepEqual(errors, []);
      console.log(width, "late font repagination preserved the resumed paragraph");
      await page.close();
      continue;
    }
    await installed(1);
    assert.match(await family(0), /PSPub_/);
    assert.match(await family(1), /cursive/);
    assert.equal(await page.locator("[data-publisher-break]").count(), 1);
    assert.equal(await page.locator("ruby rt").getAttribute("data-rt"), "yuè");
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect?.getTiming().iterations === 1)
          .map((a) => a.finished.catch(() => {})),
      ),
    );
    await page.screenshot({ path: join(tmpdir(), "wp03-" + width + ".png") });
    await page.mouse.click(width / 2, height / 2);
    await page.getByRole("button", { name: "排版", exact: true }).click();
    await page.getByRole("button", { name: "更多排版", exact: true }).click();
    const select = page.getByRole("radiogroup", { name: "原书排版模式" });
    const mode = async (name) => {
      const radio = select.getByRole("radio", { name });
      await radio.click();
      assert.equal(await radio.getAttribute("aria-checked"), "true");
    };
    await mode(/智能排版/);
    await installed(0);
    assert.doesNotMatch(await family(0), /PSPub_/);
    assert.match(await family(1), /Fangsong|FangSong/i);
    await mode(/强制统一排版/);
    assert.equal(await family(0), await family(1));
    assert.equal(await page.locator("ruby rt").count(), 1);
    await mode(/原文排版/);
    await installed(1);
    await page.screenshot({ path: join(tmpdir(), "wp03-drawer-" + width + ".png") });
    await page.keyboard.press("Escape");
    await select.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "关闭排版" }).click();
    await page.mouse.click(width / 2, height / 2);

    await page
      .getByRole("button", { name: /下一章/ })
      .first()
      .click();
    await page.locator(".publisher-canvas").waitFor();
    await installed(0);
    const rect = await page.locator(".publisher-canvas").boundingBox();
    assert.ok(
      rect.width <= width &&
        rect.height <= height &&
        Math.abs(rect.width / rect.height - 0.8) < 0.01,
    );
    const lines = await page
      .locator(".publisher-flow .reader-paragraph p")
      .evaluateAll((nodes) => nodes.map((el) => el.getBoundingClientRect().toJSON()));
    assert.equal(lines.length, 2);
    assert.ok(
      lines[0].height > 0 && lines[1].top >= lines[0].bottom - 0.5,
      "fixed page paragraphs must flow inside the same box",
    );
    await page.keyboard.press("ArrowLeft");
    await installed(1);
    const back = page.getByRole("button", { name: "返回书架" });
    if (!(await back.isVisible())) await page.mouse.click(width / 2, height / 2);
    await back.click();
    await installed(0);
    assert.deepEqual(errors, []);
    console.log(width, "publisher font, smart, uniform, ruby, fixed page and release passed");
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
