// Run after building @powlshaw/client. All screenshots go to the OS temp directory.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
const root = fileURLToPath(new URL("../../../apps/client/", import.meta.url));
const web = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { chromium } = web("@playwright/test");
const { preview } = await import(
  pathToFileURL(createRequire(join(root, "package.json")).resolve("vite")).href
);
const server = await preview({ root, configFile: false, preview: { host: "127.0.0.1", port: 0 } });
let browser;
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: [
      process.env.CHROME_PATH,
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    ].find((p) => p && existsSync(p)),
  });
  for (const width of [390, 768, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 360 ? 800 : 844 },
      hasTouch: width < 640,
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.addInitScript((width) => {
      const put = (key, v) => localStorage.setItem("ps_v3_" + key, JSON.stringify(v));
      localStorage.setItem("ps_v3_reading_focus", "hint");
      localStorage.setItem("powlshaw:reader-gesture-hint-seen", "1");
      put("appearance", {
        themePreference: width === 390 ? "dark" : "light",
        interfacePaper: "washi",
        paperMist: true,
      });
      put("typography", {
        fontSizePx: 18,
        pageTurnMode: "cover",
        twoColumnDesktop: true,
        showHeaderFooterMeta: true,
      });
      const chapters = [
        "第一章  清晨的渡口",
        "第二章  " + "潮声从海堤那边传来".repeat(10),
        "第三章  " + "归来".repeat(27),
      ].map((title, index) => ({
        key: "c" + index,
        index,
        title,
        html: "",
        wordCount: index ? 12 : 2900,
        paragraphs: Array.from({ length: index ? 1 : 600 }, (_, i) => ({
          id: String(i),
          index: i,
          text: index
            ? "山谷渐渐安静下来。"
            : i +
              1 +
              "　天还没亮，渡口的小店已经开门了。岸边的石阶上留着一线潮痕，第一班船正从对岸缓缓驶来。",
        })),
      }));
      put("books", [
        {
          id: "shore",
          title: "渡口手记",
          author: "林溪",
          format: "EPUB",
          origin: "local",
          stableIdentity: "shore",
          storageMode: "copy",
          bindingStatus: "ready",
          groupIds: [],
          currentChapterIndex: 0,
          currentChapterTitle: chapters[0].title,
          totalChapters: 3,
          completedChapterKeys: [],
          progressPercent: 0,
          isFinished: false,
          importedAt: "2026-01-01T00:00:00Z",
          offlineReady: true,
          fileSizeBytes: 1024,
        },
      ]);
      put("chapters_shore", chapters);
    }, width);
    await page.goto(server.resolvedUrls.local[0]);
    await page.locator("[data-shelf-book]").first().click();
    const track = page.locator(".reader-measure > article");
    const sheet = page.locator(".reader-turn-sheet");
    const button = (name) => page.getByRole("button", { name, exact: true });
    const shot = (name) =>
      page.screenshot({ path: join(tmpdir(), "ps2g-" + width + "-" + name + ".png") });
    await track.waitFor();
    // Exercise the clone path with short intact paragraphs. A split block uses slide instead.
    await page.addStyleTag({ content: ".reader-paragraph {break-inside:avoid-column}" });
    await page.evaluate(() => document.fonts.ready);
    await page.locator(".reader-canvas[data-guide-axis]").waitFor();
    const stride = await track.evaluate(
      (el) => el.getBoundingClientRect().width + parseFloat(getComputedStyle(el).columnGap),
    );
    const x = (node = track) =>
      node.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).e);
    const at = async (index) => {
      await page.waitForFunction(
        ({ stride, index }) => {
          const el = document.querySelector(".reader-measure > article");
          return (
            !el.dataset.turning &&
            Math.abs(new DOMMatrix(getComputedStyle(el).transform).e + stride * index) < 1
          );
        },
        { stride, index },
      );
      assert.equal(await sheet.count(), 0);
    };
    const mode = async (name) => {
      await page.mouse.click(width / 2, 390);
      await button("排版").click();
      await button(name).click();
      await button("关闭排版与纸色").click();
      await page.locator(".reader-quick-sheet").waitFor({ state: "hidden" });
      await page.waitForTimeout(230);
      assert.equal(await track.getAttribute("data-turning"), null);
    };
    const client = await page.context().newCDPSession(page);
    const touch = (type, dx = 0) =>
      client.send("Input.dispatchTouchEvent", {
        type,
        touchPoints:
          type === "touchEnd" || type === "touchCancel" ? [] : [{ x: width * 0.6 + dx, y: 360 }],
      });
    async function drag(dx) {
      await touch("touchStart");
      await touch("touchMove", dx);
    }
    const key = (key = "PageDown") => page.keyboard.press(key);
    await at(0);
    if (width === 390) {
      await drag(92);
      assert.ok((await x()) > 0 && (await x()) < 16);
      await touch("touchEnd");
      await at(0);
      await drag(-24);
      assert.equal(await track.getAttribute("data-turning"), "cover");
      assert.ok(Math.abs((await x(sheet)) + 24) < 1);
      assert.ok(Math.abs((await x()) + stride) < 1);
      assert.ok(
        await sheet.evaluate(
          (el) =>
            el.inert &&
            el.ariaHidden === "true" &&
            getComputedStyle(el).pointerEvents === "none" &&
            getComputedStyle(el).userSelect === "none" &&
            el.querySelectorAll(".reader-paragraph").length < 20 &&
            !!el.querySelector("[data-para-index]"),
        ),
      );
      await touch("touchEnd");
      await at(0);
      await page.locator(".reader-canvas[data-guide-axis]").waitFor();
      await drag(-108);
      await touch("touchCancel");
      await at(0);
      await drag(-140);
      await shot("drag");
      await touch("touchEnd");
      await at(1);
      await key("PageUp");
      await at(0);
    }
    async function pauseTurn(effect, duration) {
      const result = await page.evaluate(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
        const track = document.querySelector(".reader-measure > article");
        const node = document.querySelector(".reader-turn-sheet") ?? track;
        const animation = node.getAnimations()[0];
        if (!animation) return null;
        animation.pause();
        const duration = animation.effect.getTiming().duration;
        animation.currentTime = duration * 0.25;
        return [track.dataset.turning, duration];
      });
      assert.deepEqual(result, [effect, duration]);
      await shot(effect);
    }
    const finish = () =>
      page.evaluate(() =>
        document
          .querySelector(".reader-measure")
          .getAnimations({ subtree: true })
          .forEach((a) => a.finish()),
      );
    await pauseTurn("cover", width === 390 ? 210 : 180);
    assert.ok(Math.abs((await x()) + stride) < 1);
    assert.ok((await x(sheet)) < 0 && (await x(sheet)) > -stride);
    await finish();
    await at(1);
    await page.locator(".reader-canvas[data-guide-axis]").waitFor();
    assert.ok(
      await track.locator("[data-focused]").evaluate((el) => el.getBoundingClientRect().right > 0),
    );
    if (width === 390) {
      // Model a pending image inside the next spread without changing its geometry.
      await track.evaluate((el) => {
        const box = el.parentElement.getBoundingClientRect();
        const step = box.width + parseFloat(getComputedStyle(el).columnGap);
        const next = Array.from(el.children).find((node) => {
          const left = node.getBoundingClientRect().left;
          return left >= box.left + step - 1 && left < box.right + step;
        });
        const pending = document.createElement("img");
        pending.hidden = true;
        pending.id = "pending";
        next.append(pending);
      });
      await pauseTurn("slide", 230);
      assert.equal(await sheet.count(), 0);
      await finish();
      await at(2);
      await track.locator("#pending").evaluate((el) => el.remove());
      await key("PageUp");
      await at(1);
      // A single paragraph split across columns must never be cloned for cover.
      await track.evaluate((el) => {
        const block = Array.from(el.children).find(
          (node) => node.getBoundingClientRect().left >= innerWidth,
        );
        const long = document.createElement("div");
        long.id = "split-paragraph";
        long.className = "reader-paragraph";
        long.style.breakInside = "auto";
        long.textContent = "跨栏长段".repeat(600);
        block.before(long);
      });
      assert.ok(
        await track.locator("#split-paragraph").evaluate((el) => el.getClientRects().length > 1),
      );
      await pauseTurn("slide", 230);
      assert.equal(await sheet.count(), 0);
      await finish();
      await at(2);
      await key("PageUp");
      await at(1);
      await track.locator("#split-paragraph").evaluate((el) => el.remove());
    }
    await mode("平移");
    await at(1);
    await pauseTurn("slide", width === 390 ? 230 : 200);
    assert.equal(await sheet.count(), 0);
    assert.ok((await x()) < -stride && (await x()) > -2 * stride);
    await finish();
    await at(2);
    if (width === 390) {
      await drag(-65);
      assert.ok(Math.abs((await x()) + 2 * stride + 65) < 1);
      await touch("touchEnd");
      await at(3);
      await key("PageUp");
      await at(2);
    }
    for (const k of ["PageDown", "PageDown", "PageUp", "PageDown", "PageDown", "PageUp"])
      await key(k);
    await at(4);
    await page.mouse.move(width / 2, 390);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, 120);
    await at(7);
    await mode("无动画");
    await key();
    assert.equal(await track.getAttribute("data-turning"), null);
    await at(8);
    await mode("覆盖");
    await pauseTurn("cover", width === 390 ? 210 : 180);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await at(9);
    await key();
    assert.equal(await track.getAttribute("data-turning"), null);
    await at(10);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    assert.equal(
      await page.locator(".ps-reader-root").evaluate((el) => getComputedStyle(el).opacity),
      "1",
    );
    await pauseTurn("cover", width === 390 ? 210 : 180);
    await page.setViewportSize({ width: width - 32, height: 780 });
    await sheet.waitFor({ state: "detached" });
    await page.locator(".reader-canvas[data-guide-axis]").waitFor();
    assert.equal(await track.getAttribute("data-turning"), null);
    if (width === 390) {
      // Cross two chapter boundaries in one event loop, including a reverse turn.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.evaluate(() => {
        const el = document.querySelector(".reader-measure > article");
        const gap = parseFloat(getComputedStyle(el).columnGap);
        const stride = el.getBoundingClientRect().width + gap;
        const remaining =
          Math.ceil((el.scrollWidth + gap - 2) / stride) -
          1 +
          Math.round(new DOMMatrix(getComputedStyle(el).transform).e / stride);
        for (let i = 0; i < remaining + 2; i++)
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }));
      });
      await page.locator('[data-reader-chapter="2"] .reader-finis[data-visible=true]').waitFor();
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.mouse.click(180, 390);
      await page.locator(".reader-top").waitFor();
      await key();
      await at(0);
      assert.ok(await page.locator(".reader-top").isVisible());
      assert.equal(await page.locator(".reader-bookplate").count(), 0);
      await key("PageUp");
      await page.locator('[data-reader-chapter="1"]').waitFor();
      await page.locator(".reader-top").waitFor({ state: "hidden" });
    }
    assert.deepEqual(errors, []);
    console.log(width, "cover, slide, none, reduced motion, focus, burst, resize passed");
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
