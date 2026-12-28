// Serve the local seed-local fixture and pass its enrolled reader's session in PS_QA_SESSION.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const { chromium } = createRequire(new URL("../../apps/web/package.json", import.meta.url))(
  "@playwright/test",
);
const origin = new URL(process.env.PS_QA_URL ?? "http://127.0.0.1:3198").origin;
assert.equal(new URL(origin).hostname, "127.0.0.1");
const out = join(tmpdir(), "ps-phase2h", "web");
mkdirSync(out, { recursive: true });
const executablePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
].find((p) => p && existsSync(p));
const browser = await chromium.launch({ executablePath });
try {
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
    [1024, 768],
    [360, 800],
  ]) {
    for (const dark of [false, true]) {
      const mobile = width < 640,
        key = width + "-" + (dark ? "dk2" : "day");
      const ctx = await browser.newContext({
        viewport: { width, height },
        hasTouch: mobile,
        isMobile: mobile,
        colorScheme: dark ? "dark" : "light",
        reducedMotion: "reduce",
      });
      const errors = [];
      const page = await ctx.newPage();
      page.setDefaultTimeout(9000);
      page.setDefaultNavigationTimeout(60000);
      page.on("pageerror", (e) => errors.push(e.message.slice(0, 150)));
      await ctx.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      );
      await ctx.addInitScript(
        ({ dark, mobile }) => {
          localStorage.setItem("ps-theme", dark ? "dark" : "light");
          localStorage.setItem("ps-paper", "gallery");
          localStorage.setItem("ps-reading-guide-dismissed", "1");
          if (mobile) Object.defineProperty(window, "queryLocalFonts", { value: undefined });
        },
        { dark, mobile },
      );
      const shot = async (name) => {
        await page.waitForTimeout(250);
        await page.screenshot({ path: join(out, key + "-" + name + ".png") });
        assert.ok(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          key + name + " overflow",
        );
      };
      const button = (name) => page.getByRole("button", { name, exact: true });
      const more = page.locator("summary:visible").filter({ hasText: "更多排版" });
      const open = async () => {
        await button(mobile ? "阅读设置" : "排版与纸色").click();
        await more.waitFor();
      };
      try {
        await page.goto(origin + "/home");
        await page
          .locator('html[data-paper="gallery"][data-theme="' + (dark ? "dark" : "light") + '"]')
          .waitFor();
        await page.waitForTimeout(700);
        await page.keyboard.press("Control+k");
        await page.locator(".ps-search-modal-input").waitFor();
        assert.equal(await page.locator('form[role="search"] kbd').count(), 0);
        await page.locator(".ps-search-modal-input").evaluate((el) => {
          const hint = document.getElementById(el.getAttribute("aria-describedby"));
          if (!hint || hint.offsetWidth > 1)
            throw Error("keyboard hint should be screen-reader only");
        });
        await shot("search");
        const search = page.locator(".ps-search-modal-input");
        await search.fill("test");
        await button("清空检索词").click();
        assert.equal(await search.inputValue(), "");
        assert.ok(await search.evaluate((el) => el === document.activeElement));
        await page.goto(origin + "/works/winter-keepsake");
        const author = page.locator(".ps-work-body");
        await author.waitFor();
        await shot("work");
        const original = await author.evaluate((n) => getComputedStyle(n).fontFamily);
        await open();
        await more.click();
        assert.equal(await button("当前段引导").getAttribute("aria-pressed"), "false");
        await button("按屏翻页").click();
        await page
          .getByRole("button", { name: /系统黑体/ })
          .first()
          .click();
        assert.equal(await author.evaluate((n) => getComputedStyle(n).fontFamily), original);
        await page.reload();
        await author.waitFor();
        await page.waitForTimeout(500);
        await author.evaluate((el) => {
          const gallery = document.createElement("div");
          gallery.className = "ps-long-gallery-flow";
          gallery.style.minHeight = "300vh";
          const image = document.createElement("img");
          image.id = "gallery-test";
          image.style.cssText = "display:block;width:100%;height:140px";
          gallery.append(image);
          el.before(gallery);
          image.scrollIntoView({ block: "center", behavior: "instant" });
        });
        const gallery = page.locator("#gallery-test");
        const right = { position: { x: (await gallery.boundingBox()).width - 10, y: 70 } };
        const initial = await page.evaluate(() => scrollY);
        await gallery.dblclick(right);
        await page.waitForTimeout(400);
        assert.equal(await page.evaluate(() => scrollY), initial);
        await gallery.click(right);
        await page.waitForFunction((y) => scrollY > y + 100, initial);
        assert.ok(process.env.PS_QA_SESSION, "Set PS_QA_SESSION for the local enrolled fixture");
        await ctx.addCookies([
          { url: origin, name: "ps_session", value: process.env.PS_QA_SESSION, httpOnly: true },
          { url: origin, name: "ps_logged_in", value: "1" },
        ]);
        await page.goto(origin + "/reading/shared-morning/1");
        const prose = page.locator(".ps-reading-chapter-prose");
        await prose.waitFor();
        await shot("reading");
        await open();
        await shot("settings");
        assert.equal(
          await page.getByText("行距", { exact: true }).filter({ visible: true }).count(),
          1,
        );
        const leading = page.getByRole("spinbutton", { name: "行距", exact: true });
        assert.equal(await leading.count(), 1);
        if (width === 1280) {
          const panel = page.locator(".ps-paper-popover:popover-open");
          const box = await panel.boundingBox();
          assert.ok(box.y >= 0 && box.y + box.height <= height, JSON.stringify(box));
          assert.equal(await panel.evaluate((n) => n.scrollTop), 0);
          const fontBox = await panel.getByRole("button", { name: /系统黑体/ }).boundingBox();
          assert.ok(fontBox.y + fontBox.height <= box.y + box.height);
        }
        await leading.fill("1.81");
        await leading.press("Enter");
        await button("紧凑").click();
        assert.equal(await leading.inputValue(), "");
        assert.equal(await button("紧凑").getAttribute("aria-pressed"), "true");
        await more.click();
        assert.equal(await button("当前段引导").getAttribute("aria-pressed"), "false");
        await button("当前段引导").click();
        for (const [name, v] of [
          ["版宽", "512"],
          ["行距", "1.75"],
          ["段距", "0.65"],
          ["页边距", "18"],
        ]) {
          const field = page.getByRole("spinbutton", { name, exact: true });
          await field.fill(v);
          await field.press("Enter");
        }
        await shot("layout");
        const metrics = await prose.evaluate((n) => {
          const s = getComputedStyle(n);
          return [
            parseFloat(s.lineHeight) / parseFloat(s.fontSize),
            parseFloat(getComputedStyle(n.querySelector("p")).marginBottom),
            n.clientWidth,
          ];
        });
        assert.ok(
          Math.abs(metrics[0] - 1.75) < 0.01 && metrics[1] > 0 && metrics[2] <= 512,
          JSON.stringify(metrics),
        );
        await page.locator("summary:visible").filter({ hasText: "本地字体" }).click();
        if (mobile) {
          await page
            .getByText(/此浏览器无法浏览本机字体/)
            .filter({ visible: true })
            .first()
            .scrollIntoViewIfNeeded();
          await shot("fallback");
          const font = "C:/Windows/Fonts/arial.ttf";
          if (existsSync(font)) {
            const [chooser] = await Promise.all([
              page.waitForEvent("filechooser"),
              button("导入本地字体").click(),
            ]);
            await chooser.setFiles(font);
            await page.locator('html[data-reading-font="custom"]').waitFor();
          }
        } else {
          const empty = width === 1024 && !dark;
          if (empty)
            await page.evaluate(() => {
              Object.defineProperty(window, "queryLocalFonts", { value: async () => [] });
            });
          else if (dark)
            await page.evaluate(() =>
              Object.defineProperty(window, "queryLocalFonts", {
                value: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
              }),
            );
          else await ctx.grantPermissions(["local-fonts"], { origin });
          await button("浏览本机字体").click();
          if (empty) await page.getByText(/系统未返回可用字体/).waitFor();
          else if (dark) await page.getByText(/未能获得本机字体/).waitFor();
          else await page.getByRole("button", { name: /Arial/i }).first().waitFor();
          await shot("fonts");
        }
        await page.reload();
        await prose.waitFor();
        await page.waitForTimeout(700);
        await page.evaluate(() => window.scrollTo(0, 0));
        await prose.evaluate((n) => {
          const image = document.createElement("img");
          image.alt = "QA";
          image.id = "qa-inline-image";
          image.style.cssText = "display:block;width:100%;height:100px";
          n.prepend(image);
          // The seed chapter can contain just one paragraph.
          for (let i = 0; i < 65; i++) {
            const p = document.createElement("p");
            p.textContent = "回归测试段落 " + i;
            n.append(p);
          }
        });
        const picture = page.locator("#qa-inline-image");
        await picture.scrollIntoViewIfNeeded();
        const before = await page.evaluate(() => scrollY);
        const rect = await picture.boundingBox();
        await picture.click({ position: { x: rect.width - 10, y: 50 } });
        await page.waitForFunction((y) => scrollY > y + 100, before);
        await picture.evaluate((el) => {
          el.remove();
          window.scrollTo({ top: 0, behavior: "instant" });
        });
        await page.keyboard.press("ArrowRight");
        await page.waitForFunction(() => scrollY > 0);
        await page.waitForSelector("[data-reading-current]");
        await shot("guide");
        await page.locator("[data-reading-current]").evaluate((el) => {
          const line = getComputedStyle(el, "::before");
          if (
            getComputedStyle(el).backgroundImage !== "none" ||
            line.borderInlineStartWidth !== "1px" ||
            parseFloat(line.height) > parseFloat(getComputedStyle(el).lineHeight)
          )
            throw Error("guide should be a single short line");
        });
        await prose.evaluate((n) => {
          const para = n.querySelector("p");
          para.scrollIntoView({ block: "center", behavior: "instant" });
          const range = new Range();
          range.setStart(para.firstChild, 2);
          range.setEnd(para.firstChild, 9);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
        });
        const bar = page.locator("[data-selection-float-bar]:popover-open");
        await bar.waitFor();
        await shot("selection");
        if (mobile) {
          await page.evaluate(() => {
            Object.defineProperty(visualViewport, "height", {
              configurable: true,
              value: innerHeight * 0.58,
            });
            visualViewport.dispatchEvent(new Event("resize"));
          });
          const bounds = await bar.boundingBox();
          assert.ok(
            bounds.y >= 0 && bounds.y + bounds.height <= height * 0.58 + 1,
            JSON.stringify(bounds),
          );
          await page.evaluate(() => {
            delete visualViewport.height;
            visualViewport.dispatchEvent(new Event("resize"));
          });
        }
        await button("本机标注").click();
        await page.keyboard.press("ArrowRight");
        await bar.getByRole("button", { name: "浅绿" }).waitFor();
        const custom = bar.getByLabel("自选颜色");
        const dot = bar.locator(".ps-mark-custom span");
        assert.deepEqual(
          await dot.evaluate((el) => [
            el.offsetWidth,
            el.offsetHeight,
            getComputedStyle(el).borderRadius,
          ]),
          [20, 20, "50%"],
        );
        assert.ok(await custom.evaluate((el) => el.offsetWidth >= 44 && el.offsetHeight >= 44));
        await custom.focus();
        assert.equal(await dot.evaluate((el) => getComputedStyle(el).outlineStyle), "solid");
        const color = dark ? "#ffffff" : "#000000";
        await custom.fill(color);
        await shot("colors");
        await button("应用").click();
        const verifyMark = async () => {
          await page.waitForFunction(
            (hex) => [...CSS.highlights.keys()].some((key) => key.endsWith("-" + hex)),
            color.slice(1),
          );
          const ratios = await prose.evaluate((root, hex) => {
            const name = [...CSS.highlights.keys()].find((key) => key.endsWith("-" + hex));
            const ranges = [...CSS.highlights.get(name)];
            if (
              !ranges.length ||
              ranges.some(
                (r) => r.collapsed || r.startContainer.parentElement.closest(".ps-block-heimu"),
              )
            )
              throw Error("invalid painted range");
            const rule = document.adoptedStyleSheets
              .flatMap((sheet) => [...sheet.cssRules])
              .find((r) => r.selectorText === "::highlight(" + name + ")");
            const ctx = document.createElement("canvas").getContext("2d");
            function luminance(value) {
              ctx.fillStyle = value;
              ctx.fillRect(0, 0, 1, 1);
              const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data]
                .map((n) => n / 255)
                .map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4));
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            }
            const bg = luminance(rule.style.backgroundColor);
            return ["--ink-primary", "--ink-secondary"].map((token) => {
              const ink = luminance(getComputedStyle(root).getPropertyValue(token).trim());
              return (Math.max(ink, bg) + 0.05) / (Math.min(ink, bg) + 0.05);
            });
          }, color.slice(1));
          assert.ok(
            ratios.every((r) => r >= 4.5),
            JSON.stringify(ratios),
          );
        };
        await verifyMark();
        await page.reload();
        await verifyMark();
        const quote = await page.evaluate(() => [...[...CSS.highlights.values()][0]][0].toString());
        await prose.evaluate((el) => el.querySelector("p").firstChild.insertData(0, "修订前言"));
        await page.waitForFunction(
          (text) =>
            [...CSS.highlights.values()].some((group) =>
              [...group].some((r) => r.toString() === text),
            ),
          quote,
        );
        await shot("reloaded");
        if (width === 1280) {
          await prose.evaluate((el) => {
            const node = el.querySelector("p").firstChild;
            const range = new Range();
            range.setStart(node, 4);
            range.setEnd(node, 6);
            getSelection().removeAllRanges();
            getSelection().addRange(range);
          });
          await button("本机标注").click();
          await button("蓝灰").click();
          for (const night of [dark, !dark]) {
            await page.evaluate(
              (isDark) => (document.documentElement.dataset.theme = isDark ? "dark" : "light"),
              night,
            );
            await page.waitForFunction(
              (suffix) => [...CSS.highlights.keys()].some((name) => name.endsWith(suffix)),
              night ? "-afb6c3" : "-a5adba",
            );
            await verifyMark();
          }
        }
        assert.deepEqual(errors, []);
        console.log(key, "passed", metrics);
      } catch (error) {
        await page.screenshot({ path: join(out, key + "-error.png") });
        console.error(key, page.url(), errors);
        throw error;
      } finally {
        await ctx.close();
      }
    }
  }
} finally {
  await browser.close();
}
