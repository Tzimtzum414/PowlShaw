// Run after building @powlshaw/client. Only seed the browser port, never a native library.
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
  for (const width of [390, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      hasTouch: width === 390,
    });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript((width) => {
      if (localStorage.ps_v3_books) return;
      const put = (key, value) => localStorage.setItem("ps_v3_" + key, JSON.stringify(value));
      put("appearance", {
        themePreference: width === 390 ? "dark" : "light",
        interfacePaper: "gallery",
        paperMist: true,
      });
      put("typography", {
        fontSizePx: width === 1280 ? 24 : 18,
        twoColumnDesktop: true,
        pageTurnMode: "none",
        nightPaper: "obsidian",
      });
      const chapters = Array.from({ length: 21 }, (_, index) => {
        const title = "插图 " + (index + 1);
        const imageUrl =
          "data:image/svg+xml," +
          encodeURIComponent(
            '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="540"><rect width="100%" height="100%" fill="#647b89"/><text x="300" y="300" fill="white" font-size="72">' +
              (index + 1) +
              "</text></svg>",
          );
        const paragraphs = [{ id: "fig" + index, index: 0, text: "", imageUrl }];
        if (index === 20)
          for (let i = 1; i <= 6; i++)
            paragraphs.push({ id: "p" + i, index: i, text: "这是一段短章正文。" });
        return {
          key: "c" + index,
          index,
          title,
          html: "",
          wordCount: paragraphs.length - 1,
          paragraphs,
        };
      });
      put("books", [
        {
          id: "pages",
          title: "插图翻页",
          origin: "local",
          format: "FIXED_EPUB",
          stableIdentity: "pages",
          author: "测试",
          storageMode: "copy",
          bindingStatus: "ready",
          groupIds: [],
          currentChapterIndex: 0,
          currentChapterTitle: chapters[0].title,
          totalChapters: chapters.length,
          completedChapterKeys: [],
          progressPercent: 0,
          isFinished: false,
          importedAt: "2026-01-01T00:00:00Z",
          offlineReady: true,
          fileSizeBytes: 1000,
        },
      ]);
      put("chapters_pages", chapters);
    }, width);
    await page.goto(server.resolvedUrls.local[0]);
    await page.locator("[data-shelf-book]").first().click();
    const at = async (index) => {
      await page.locator('[data-reader-chapter="' + index + '"] .reader-figure').waitFor();
      assert.equal(await page.locator("dialog[open]").count(), 0);
    };
    const click = (x, y) => (width === 390 ? page.touchscreen.tap(x, y) : page.mouse.click(x, y));
    const figure = page.locator(".reader-figure");
    await at(0);
    const coords = async () => {
      const b = await figure.boundingBox();
      return [b.x + b.width / 2, b.y + b.height / 2];
    };
    const [x, y] = await coords();
    await click(x, y);
    await page.locator(".reader-top").waitFor();
    assert.equal(await page.locator("dialog[open]").count(), 0);
    await click(x, y);
    await page.locator(".reader-top").waitFor({ state: "hidden" });
    await click(x, y);
    await click(x, y);
    const lightbox = page.getByRole("dialog", { name: "插图灯箱" });
    await lightbox.waitFor();
    await lightbox.getByRole("button", { name: "放大" }).click();
    await lightbox.getByRole("button", { name: "关闭灯箱" }).click();
    await at(0);
    await figure.press("Enter");
    await lightbox.waitFor();
    await lightbox.getByRole("button", { name: "关闭灯箱" }).click();
    await click(width * 0.8, y);
    await at(1);
    await click(width * 0.2, y);
    await at(0);
    const touch = width === 390 ? await page.context().newCDPSession(page) : null;
    if (touch) {
      const pinch = async (type, radius) =>
        touch.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: radius
            ? [
                { id: 1, x: x - radius, y },
                { id: 2, x: x + radius, y },
              ]
            : [],
        });
      await pinch("touchStart", 40);
      await lightbox.waitFor();
      await pinch("touchMove", 92);
      await pinch("touchEnd", 0);
      await page.waitForFunction(
        () =>
          new DOMMatrix(getComputedStyle(document.querySelector("dialog[open] img")).transform).a >
          2,
      );
    } else {
      await page.mouse.dblclick(width * 0.8, y);
      await lightbox.waitFor();
      assert.equal(
        await lightbox
          .locator("img")
          .evaluate((img) => new DOMMatrix(getComputedStyle(img).transform).a),
        2,
      );
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 60, y);
      await page.mouse.up();
      assert.ok(
        await lightbox
          .locator("img")
          .evaluate((img) => new DOMMatrix(getComputedStyle(img).transform).e > 0),
      );
    }
    await lightbox.getByRole("button", { name: "关闭灯箱" }).click();
    await at(0);
    for (let i = 0; i < 20; i++) {
      if (i % 2 === 0) await click(width * 0.8, y);
      else if (touch) {
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x, y }],
        });
        await touch.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x: x - 52, y }],
        });
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x - 21, y, { steps: 3 });
        await page.mouse.up();
      }
      await at(i + 1);
    }
    const frame = page.locator(".reader-frame");
    if (width === 1280) {
      await page.locator(".reader-frame[data-spread][data-balanced]").waitFor();
      assert.equal(
        await page.locator(".reader-track").evaluate((el) => getComputedStyle(el).columnCount),
        "2",
      );
      await page.mouse.click(x, 600);
      await page.getByRole("button", { name: "目录", exact: true }).click();
      await page.getByRole("button", { name: "固定在右侧" }).click();
      await page.locator(".reader-frame[data-columns-narrow]").waitFor();
      await page.getByRole("button", { name: "取消固定" }).click();
      await page.locator(".reader-frame[data-spread][data-balanced]").waitFor();
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 600, height: 844 });
      await page.locator(".reader-frame[data-columns-narrow]").waitFor();
      await page.setViewportSize({ width, height: 844 });
      await page.locator(".reader-frame[data-spread][data-balanced]").waitFor();
    } else assert.equal(await frame.getAttribute("data-spread"), null);
    if (width === 1280) {
      const more = page.getByRole("button", { name: "更多阅读选项" });
      if (!(await more.isVisible())) await page.mouse.click(x, 600);
      await more.click();
      await page.getByRole("switch", { name: "全屏阅读", exact: true }).click();
      await page.waitForFunction(() => document.fullscreenElement?.matches(".ps-reader-root"));
      await page.evaluate(() => document.exitFullscreen());
      assert.equal(
        await page.evaluate(() => localStorage.getItem("ps_v3_reader_fullscreen")),
        "on",
      );
      if (!(await more.isVisible())) await page.mouse.click(x, 600);
      if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
      await page.getByRole("button", { name: "尚未全屏，点此重试" }).click();
      await page.waitForFunction(() => document.fullscreenElement?.matches(".ps-reader-root"));
    }
    const text = frame.locator('[data-para-index="1"]').first();
    await text.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const toolbar = page.getByRole("toolbar", { name: "选区操作" });
    await toolbar.waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector(".ps-selection-overlay");
      if (!el?.matches(":popover-open")) return false;
      const rect = el.getBoundingClientRect();
      const source = window.getSelection().getRangeAt(0).getBoundingClientRect();
      return (
        rect.left >= 0 &&
        rect.right <= innerWidth &&
        rect.top >= 0 &&
        rect.bottom <= innerHeight &&
        (rect.top >= source.bottom ||
          rect.bottom <= source.top ||
          rect.left >= source.right ||
          rect.right <= source.left)
      );
    });
    if (width === 1280)
      assert.equal(await toolbar.evaluate((el) => document.fullscreenElement?.contains(el)), true);
    assert.equal(await toolbar.locator(".ps-ink-button").count(), 5);
    const media = await page.context().newCDPSession(page);
    const transparency = (value) =>
      media.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-transparency", value }],
      });
    await transparency("reduce");
    assert.equal(
      await toolbar
        .locator(".ps-dock-capsule")
        .evaluate((el) => getComputedStyle(el).backdropFilter),
      "none",
    );
    await transparency("no-preference");
    assert.equal(
      await toolbar
        .locator(".ps-dock-capsule")
        .evaluate((el) => getComputedStyle(el).backdropFilter),
      "blur(10px)",
    );
    await page.screenshot({
      animations: "disabled",
      path: join(tmpdir(), "ps2e-dock-" + width + ".png"),
    });
    const styleButton = toolbar.locator(".ps-dock-swatches button:not(.ps-ink-button)").first();
    await styleButton.click();
    assert.equal(await page.evaluate(() => window.getSelection().toString()), "这是一段短章正文。");
    await page.keyboard.press("Escape");
    const custom = toolbar.getByRole("button", { name: "自选颜色" });
    await custom.click();
    const picker = page.getByRole("dialog", { name: "自选颜色" });
    const hex = picker.getByRole("textbox", { name: "HEX" });
    await toolbar.waitFor({ state: "hidden" });
    await hex.fill("url(x)");
    assert.equal(await picker.getByRole("button", { name: "应用" }).isDisabled(), true);
    await hex.fill("#95b7c9");
    await picker.getByRole("button", { name: "波浪线" }).click();
    await page.screenshot({
      animations: "disabled",
      path: join(tmpdir(), "ps2e-picker-" + width + ".png"),
    });
    await picker.getByRole("button", { name: "应用" }).click();
    const painted = text.locator('mark[data-style="wave"]');
    await painted.waitFor();
    const stored = () => page.evaluate(() => JSON.parse(localStorage.ps_v3_marks)[0]);
    assert.equal((await stored()).customColor, "#95B7C9");
    assert.equal((await stored()).color, "gray");
    assert.equal(
      await painted.evaluate(
        (el) => getComputedStyle(el).color === getComputedStyle(el.parentElement).color,
      ),
      true,
    );
    await toolbar.locator('[aria-label^="浅红划线"]').click();
    await page.waitForFunction(() => !JSON.parse(localStorage.ps_v3_marks)[0].customColor);
    await custom.click();
    await picker.getByRole("button", { name: "#95B7C9" }).click();
    await picker.getByRole("button", { name: "底色" }).click();
    await picker.getByRole("button", { name: "应用" }).click();
    await text.locator('mark[data-style="fill"]').waitFor();
    assert.equal((await stored()).customColor, "#95B7C9");
    await toolbar.getByRole("button", { name: "写笔记" }).click();
    const note = page.getByRole("dialog", { name: "写笔记" });
    await note.getByRole("textbox").fill("标注保留自选色");
    await note.getByRole("button", { name: "自选颜色" }).click();
    assert.equal(await hex.inputValue(), "#95B7C9");
    await hex.fill("#714FD5");
    await picker.getByRole("button", { name: "直线" }).click();
    await picker.getByRole("button", { name: "应用" }).click();
    await note.getByRole("button", { name: "保存", exact: true }).click();
    await note.waitFor({ state: "hidden" });
    assert.equal((await stored()).customColor, "#714FD5");
    assert.equal((await stored()).style, "line");
    await text.locator('mark[data-style="line"]').click();
    await custom.waitFor();
    assert.equal(await custom.getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    await toolbar.waitFor({ state: "hidden" });
    await page.screenshot({ path: join(tmpdir(), "ps2a-" + width + ".png") });
    await page.reload();
    await page.locator("[data-shelf-book]").first().click();
    await text.locator('mark[data-style="line"]').waitFor();
    assert.equal((await stored()).customColor, "#714FD5");
    assert.equal((await stored()).note, "标注保留自选色");
    assert.deepEqual(errors, []);
    console.log(width, "20 image turns, reverse, lightbox, keyboard and mixed page passed");
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
