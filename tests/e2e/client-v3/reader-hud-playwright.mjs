// Real browser layout + local persistence. No native account or remote calls.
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
  for (const width of [1920, 360, 390, 768, 1280]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 360 ? 800 : 844 },
      hasTouch: width < 640,
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.addInitScript((width) => {
      const put = (key, v) => localStorage.setItem("ps_v3_" + key, JSON.stringify(v));
      localStorage.setItem("powlshaw:reader-gesture-hint-seen", "1");
      put("appearance", {
        themePreference: width === 390 ? "dark" : "light",
        interfacePaper: "washi",
        paperMist: true,
      });
      put("typography", {
        fontSizePx: 18,
        pageTurnMode: "none",
        showHeaderFooterMeta: true,
      });
      if (width === 1920)
        put("typography.v2", { version: 2, font: { size: 48 }, layout: { columns: "double" } });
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
        paragraphs: Array.from({ length: index ? 1 : 60 }, (_, i) => ({
          id: String(i),
          index: i,
          text: index
            ? "山谷渐渐安静下来。"
            : "天还没亮，渡口的小店已经开门了。岸边的石阶上留着一线潮痕，第一班船正从对岸缓缓驶来。",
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
      if (width === 390) {
        chapters[0].paragraphs[0].text = "江岸〔1〕雾色散开，风从海上来。";
        chapters[0].paragraphs[0].footnotes = [
          {
            label: "〔1〕",
            startUtf16: 2,
            endUtf16: 5,
            id: "n",
            body: "摘自《江岸手记》。\n\n第二段保留换行。",
            kind: "citation",
            targetChapterIndex: 1,
            targetParagraphIndex: 0,
          },
        ];
      }
      put("chapters_shore", chapters);
    }, width);
    const button = (name) => page.getByRole("button", { name, exact: true });
    const shot = async (name) => {
      await page.waitForTimeout(280);
      await page.screenshot({ path: join(tmpdir(), "ps2f-" + width + "-" + name + ".png") });
    };
    await page.goto(server.resolvedUrls.local[0]);
    const book = page.locator("[data-shelf-book]").first();
    await book.waitFor();
    if (width === 360) {
      await page.keyboard.press("Control+k");
      const global = page.getByPlaceholder("搜索书籍、正文或笔记…");
      await global.waitFor();
      assert.equal(await page.locator("dialog[open] kbd").count(), 0);
      assert.equal(await button("清空搜索").count(), 0);
      await shot("global");
      await global.fill("渡口");
      await button("清空搜索").click();
      await global.press("Escape");
      await global.waitFor({ state: "hidden" });
      await button("搜索书架").click();
      const shelf = page.getByPlaceholder("搜索书架…");
      await shelf.fill("渡口");
      await button("清空搜索").click();
      await button("收起书架搜索").click();
    }
    await book.click();
    const canvas = page.locator(".reader-canvas");
    const frame = page.locator(".reader-frame");
    const hud = page.locator(".reader-top");
    const center = async () => {
      await page.mouse.click(width / 2, 390);
      await hud.waitFor();
    };
    await frame.waitFor();
    const folio = page.locator(".reader-folio");
    await folio.waitFor();
    assert.match(await folio.innerText(), /^1 \/ \d+$/);
    assert.equal((await folio.boundingBox()).height, 22);
    if (width === 360) {
      // Exercise live OS overrides without changing the stored typography.
      const geometry = await canvas.evaluate((el) => {
        const root = document.documentElement;
        const initial = root.dataset.platform;
        const frame = el.querySelector(".reader-frame");
        const read = () => {
          const css = getComputedStyle(frame);
          return [parseFloat(css.top), parseFloat(css.bottom)];
        };
        const results = {};
        el.style.setProperty("--ps-safe-top", "51px");
        el.style.setProperty("--reader-bottom", "34px");
        for (const platform of ["ios", "android", "windows", "macos", "linux"]) {
          root.dataset.platform = platform;
          const base = read();
          el.dataset.chromeHidden = "true";
          el.dataset.folioVisible = "false";
          const quiet = read();
          el.dataset.metaVisible = "true";
          el.dataset.folioVisible = "true";
          const running = read();
          el.style.setProperty("--type-top", "2px");
          el.style.setProperty("--type-bottom", "0px");
          const clamped = read();
          el.dataset.metaVisible = "false";
          el.dataset.folioVisible = "false";
          const custom = read();
          results[platform] = [base, quiet, running, clamped, custom];
          el.dataset.chromeHidden = "false";
          el.dataset.folioVisible = "true";
          el.style.removeProperty("--type-top");
          el.style.removeProperty("--type-bottom");
        }
        root.dataset.platform = initial;
        el.style.removeProperty("--ps-safe-top");
        el.style.removeProperty("--reader-bottom");
        return results;
      });
      for (const [os, top, full, header, bottom, quiet] of [
        ["ios", 14, 14, 30, 24, 12],
        ["android", 16, 22, 32, 26, 14],
        ["windows", 24, 32, 36, 30, 20],
        ["macos", 26, 34, 38, 32, 22],
        ["linux", 22, 30, 36, 30, 20],
      ]) {
        assert.deepEqual(geometry[os], [
          [51 + top, 34 + bottom],
          [51 + full, 34 + quiet],
          [51 + header, 34 + bottom],
          [79, 56],
          [53, 34],
        ]);
      }
    }
    if (width === 390) {
      const anchor = page.locator(".inline-note-anchor").first();
      await anchor.click();
      const popup = page.getByRole("dialog", { name: "引用 · 〔1〕" });
      await popup.waitFor();
      assert.equal(await popup.locator("p").count(), 2);
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "hidden" });
      await anchor.click();
      await button("跳到原文 →").click();
      await page.locator('.reader-canvas[data-reader-chapter="1"]').waitFor();
      await button("收起返回提示").click();
      await button("返回原位置").waitFor({ state: "hidden" });
      await center();
      await button("清除返回点").waitFor();
      await button("返回原位置").click();
      await anchor.waitFor();
    }
    if (width === 1920) {
      await page.locator(".reader-frame[data-manual-spread][data-spread]").waitFor();
      const metrics = await page
        .locator(".reader-track")
        .evaluate((el) => ({ width: el.clientWidth, size: getComputedStyle(el).fontSize }));
      assert.equal(metrics.size, "48px");
      assert.ok(metrics.width > 1440);
      await page.setViewportSize({ width: 1280, height: 844 });
      await page.locator(".reader-frame[data-columns-narrow]").waitFor();
      assert.deepEqual(errors, []);
      console.log(width, "48px manual double column and narrow fallback", metrics);
      await page.close();
      continue;
    }
    await shot("reading");
    const beforeHud = await frame.boundingBox();
    await center();
    assert.deepEqual(await frame.boundingBox(), beforeHud);
    const heading = await page.locator(".reader-chapter-title").first().boundingBox();
    const header = await hud.boundingBox();
    assert.ok(heading.y >= beforeHud.y && header.height >= 44);
    assert.equal(await hud.locator(".ps-tabular").count(), 0);
    const progress = page.getByRole("slider", { name: "全书进度" });
    assert.equal(
      await progress.evaluate((el) => el.style.getPropertyValue("--range-pct")),
      (await progress.inputValue()) + "%",
    );
    assert.equal(
      await page.locator(".reader-scrubber-percent").textContent(),
      (await progress.inputValue()) + "%",
    );
    await shot("hud");
    for (const [selector, height] of [
      [".reader-top", 52],
      [".reader-scrubber", 48],
      [".reader-bottom nav", 52],
    ]) {
      const box = await page.locator(selector).boundingBox();
      assert.equal(box.height, height, selector);
    }
    if (width === 360) {
      await hud.waitFor({ state: "hidden", timeout: 4200 });
      await center();
      await button("添加书签").focus();
      await page.waitForTimeout(3200);
      assert.ok(await hud.isVisible());
      await page.keyboard.press("ArrowUp");
      await page.locator(".reader-stage").focus();
      await hud.waitFor({ state: "hidden", timeout: 4300 });
      await center();
      await button("搜索").click();
      const search = page.getByPlaceholder("搜索本书…");
      await search.waitFor();
      assert.equal(await button("清空搜索").count(), 0);
      await search.fill("渡口");
      await button("下一个").waitFor();
      await search.press("ArrowDown");
      assert.equal(await page.locator("#book-hit-1").getAttribute("aria-current"), "true");
      await shot("search");
      await search.press("Enter");
      await search.waitFor({ state: "hidden" });
      await page.getByRole("button", { name: "返回原位置" }).click();
      await center();
    }
    await button("更多阅读选项").click();
    const menu = page.locator(".reader-menu");
    await menu.waitFor();
    assert.deepEqual(await menu.locator("h3").allTextContents(), [
      "阅读显示",
      "阅读工具",
      "内容操作",
    ]);
    await shot("more");
    const modes = menu.getByRole("group", { name: "页码显示" });
    for (const [label, mode] of [
      ["本章", "chapter"],
      ["关", "off"],
      ["全书", "book"],
    ]) {
      const choice = modes.getByRole("button", { name: label, exact: true });
      await choice.click();
      assert.equal(await choice.getAttribute("aria-pressed"), "true");
      assert.equal(await page.evaluate(() => localStorage.getItem("ps_v3_reader_folio")), mode);
      assert.equal(await folio.count(), mode === "off" ? 0 : 1);
    }
    await button("专注").click();
    await button("更多阅读选项").click();
    await page.mouse.click(width / 2, 390);
    assert.equal(await canvas.locator(".reader-running:not(.reader-folio)").count(), 0);
    await shot("focus");
    await center();
    await button("排版").click();
    const panel = page.locator(".reader-quick-sheet");
    await panel.waitFor();
    await shot("type");
    const metrics = await panel.evaluate((el) => {
      const scroll = el.querySelector(".ps-drawer-scroll");
      const rect = el.getBoundingClientRect();
      return {
        w: rect.width,
        h: rect.height,
        overflow: scroll.scrollWidth - scroll.clientWidth,
        extra: scroll.scrollHeight - scroll.clientHeight,
        small: [...el.querySelectorAll("button")]
          .filter((b) => b.offsetWidth && (b.offsetWidth < 44 || b.offsetHeight < 44))
          .map((b) => b.innerText),
      };
    });
    console.log(width, JSON.stringify(metrics));
    assert.ok(metrics.overflow <= 1 && metrics.extra <= 1);
    assert.deepEqual(metrics.small, []);
    assert.ok(width < 640 ? metrics.h <= 420 : metrics.w >= 380 && metrics.w <= 420);
    assert.equal(await panel.locator(".reader-paper").count(), 8);
    await button("平移").click();
    await button("双栏").click();
    if (width === 1280) {
      await button("固定").click();
      await page.setViewportSize({ width: 1024, height: 844 });
      await page.locator(".reader-frame[data-columns-narrow]").waitFor();
      await page.getByText("当前可用宽度不足，暂时使用单栏。").waitFor();
      await shot("pin");
      await page.setViewportSize({ width, height: 844 });
      await page.locator(".reader-frame[data-spread]").waitFor();
      await button("取消固定").click();
    }
    await button("竖排").click();
    await page.locator('.reader-frame[data-mode="vertical"]').waitFor();
    assert.equal(await button("双栏").getAttribute("aria-pressed"), "true");
    await button("竖排").click();
    if (width === 390) {
      await button("滚动").click();
      await button("关闭排版与纸色").click();
      await page.locator('.reader-frame[data-mode="scroll"]').waitFor();
      await center();
      await frame.evaluate((el) => {
        el.scrollTop += 160;
      });
      await hud.waitFor({ state: "hidden", timeout: 1500 });
      await center();
      await button("排版").click();
    }
    await button("无动画").click();
    await button("关闭排版与纸色").click();
    await panel.waitFor({ state: "hidden" });
    await center();
    await page.locator(".reader-scrubber-step").last().click();
    await page.locator('.reader-canvas[data-reader-chapter="1"]').waitFor();
    await hud.waitFor({ state: "hidden" });
    const end = page.locator('.reader-finis[data-visible="true"] button:last-child');
    await end.waitFor();
    assert.ok((await end.getAttribute("aria-label")).length > 50);
    assert.equal(await page.locator(".reader-folio").count(), 0);
    assert.equal(await end.innerText(), "下一章");
    const body = await frame.boundingBox();
    const box = await end.boundingBox();
    assert.equal(box.height, 26);
    assert.ok(body.y + body.height <= box.y + 2.5);
    if (width < 640) {
      assert.ok(
        await end.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + 5, rect.bottom - 43);
          return rect.width >= 44 && button.contains(hit);
        }),
      );
    }
    await shot("end");
    await end.click();
    await page.locator('.reader-canvas[data-reader-chapter="2"]').waitFor();
    await end.waitFor();
    assert.equal(await end.innerText(), "读完");
    await shot("finish");
    await end.click();
    await page.locator(".reader-bookplate").waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
