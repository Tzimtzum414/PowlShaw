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
      const open = async () => {
        await button(mobile ? "阅读设置" : "排版与纸色").click();
        await button("按屏翻页").waitFor();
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
        await page.goto(origin + "/works/winter-keepsake");
        const author = page.locator(".ps-work-body");
        await author.waitFor();
        await shot("work");
        const original = await author.evaluate((n) => getComputedStyle(n).fontFamily);
        await open();
        await button("按屏翻页").click();
        await page
          .getByRole("button", { name: /系统黑体/ })
          .first()
          .click();
        assert.equal(await author.evaluate((n) => getComputedStyle(n).fontFamily), original);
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
          if (dark)
            await page.evaluate(() =>
              Object.defineProperty(window, "queryLocalFonts", {
                value: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
              }),
            );
          else await ctx.grantPermissions(["local-fonts"], { origin });
          await button("浏览本机字体").click();
          if (dark) await page.getByText(/未能获得本机字体/).waitFor();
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
        await prose.evaluate((n) => {
          const para = Array.from(n.querySelectorAll("p")).find(
            (el) => el.getBoundingClientRect().top > innerHeight * 0.65,
          );
          const range = new Range();
          range.selectNodeContents(para);
          getSelection().removeAllRanges();
          getSelection().addRange(range);
        });
        const bar = page.locator("[data-selection-float-bar]:popover-open");
        await bar.waitFor();
        await shot("selection");
        await button("本机标注").click();
        await page.keyboard.press("ArrowRight");
        await bar.getByRole("button", { name: "浅绿" }).waitFor();
        await bar.getByLabel("自选颜色").fill("#5cb3a2");
        await shot("colors");
        await button("应用").click();
        await page.waitForFunction(() => CSS.highlights.has("ps-mark-5cb3a2"));
        await page.reload();
        await page.waitForFunction(() => CSS.highlights.has("ps-mark-5cb3a2"));
        const painted = await page.evaluate(() => {
          const ranges = [...CSS.highlights.get("ps-mark-5cb3a2")];
          return (
            ranges.length > 0 &&
            ranges.every(
              (range) =>
                !range.collapsed && !range.startContainer.parentElement.closest(".ps-block-heimu"),
            )
          );
        });
        assert.ok(painted);
        await shot("reloaded");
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
