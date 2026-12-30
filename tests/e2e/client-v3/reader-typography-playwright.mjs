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
  for (const width of [360, 768, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: width < 640 });
    page.setDefaultTimeout(5500);
    const errors = [];
    page.on("pageerror", (e) => {
      errors.push(e.message);
      console.error(e.message);
    });
    await page.addInitScript((width) => {
      window.queryLocalFonts = async () => [
        { family: "SimSun", fullName: "SimSun", style: "Regular", postscriptName: "SimSun" },
        { family: "Arial", fullName: "Arial", style: "Regular", postscriptName: "Arial" },
      ];
      const put = (k, v) => localStorage.setItem("ps_v3_" + k, JSON.stringify(v));
      if (!localStorage.getItem("ps_v3_reader_folio"))
        localStorage.setItem("ps_v3_reader_folio", "on");
      if (localStorage.ps_v3_books) return;
      put("appearance", {
        themePreference: width === 360 ? "dark" : "light",
        interfacePaper: "gallery",
        paperMist: true,
      });
      put("typography", { nightPaper: "obsidian", fontSizePx: 18, pageTurnMode: "none" });
      put("books", [
        {
          id: "precise",
          title: "排版测试",
          origin: "local",
          format: "TXT",
          author: "测试",
          stableIdentity: "precise",
          storageMode: "copy",
          bindingStatus: "ready",
          groupIds: [],
          currentChapterIndex: 0,
          currentLocator: { chapterIndex: 0, chapterKey: "c0", paragraphIndex: 52, offsetUtf16: 0 },
          currentChapterTitle: "第一章",
          totalChapters: 1,
          completedChapterKeys: [],
          progressPercent: 0,
          isFinished: false,
          importedAt: "2026-01-01T00:00:00Z",
          offlineReady: true,
          fileSizeBytes: 1000,
        },
      ]);
      put("chapters_precise", [
        {
          key: "c0",
          index: 0,
          title: "第一章",
          html: "",
          wordCount: 5000,
          paragraphs: Array.from({ length: 100 }, (_, index) => ({
            id: String(index),
            index,
            text: "这是第一句话。" + "新的一页，继续阅读。Text and spaces. ".repeat(4),
          })),
        },
      ]);
    }, width);
    await page.goto(server.resolvedUrls.local[0]);
    const open = async () => {
      await page.locator("[data-shelf-book]").first().click();
      await page.locator(".reader-track").waitFor();
    };
    if (width === 360) {
      const emulation = await page.context().newCDPSession(page);
      await emulation.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-transparency", value: "no-preference" }],
      });
      const nav = page.locator("nav.ps-nav-mist");
      await nav.getByText("我的", { exact: true }).click();
      const toggle = page.getByRole("switch", { name: "半透明背景" });
      const sample = page.locator(".profile-mist-sample");
      const navStyle = () =>
        nav.evaluate((el) => [
          getComputedStyle(el).backgroundColor,
          getComputedStyle(el).backdropFilter,
        ]);
      await sample.scrollIntoViewIfNeeded();
      const on = await sample.screenshot({
        animations: "disabled",
        path: join(tmpdir(), "ps2e-mist-on.png"),
      });
      assert.equal((await navStyle())[1], "blur(14px)");
      await toggle.click();
      await page.locator("html[data-mist=off]").waitFor();
      assert.deepEqual(await navStyle(), ["rgb(22, 22, 24)", "none"]);
      const off = await sample.screenshot({
        animations: "disabled",
        path: join(tmpdir(), "ps2e-mist-off.png"),
      });
      assert.ok(!on.equals(off), "toggle should change composited pixels");
      await toggle.click();
      await page.locator("html[data-mist=on]").waitFor();
      await page.emulateMedia({ forcedColors: "active" });
      assert.equal((await navStyle())[1], "none");
      await page.emulateMedia({ forcedColors: "none" });
      await nav.getByText("书架", { exact: true }).click();
    }
    await open();
    const button = (name) => page.getByRole("button", { name, exact: true });
    const nameOnly = (name) => name.split(" ")[0];
    const numeric = (name) =>
      page.getByRole("button", { name: new RegExp("^" + nameOnly(name) + "，当前值") });
    const input = (name) =>
      page.getByRole("spinbutton", { name: nameOnly(name) + "精确值", exact: true });
    const edit = async (name, value) => {
      await numeric(name).click();
      const el = input(name);
      await el.fill(value);
      await el.press("Enter");
    };
    const visible = () =>
      page.waitForFunction(() =>
        Array.from(document.querySelector('[data-para-index="52"]').getClientRects()).some(
          (r) => r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight,
        ),
      );
    await visible();
    const media = await page.context().newCDPSession(page);
    await media.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-transparency", value: "no-preference" }],
    });
    const guide = page.locator(".reader-canvas[data-guide-axis]");
    assert.equal(await guide.count(), 0);
    await page.locator('.reader-track[data-reading-focus="off"]').waitFor();
    await page.mouse.click(width / 2, 420);
    const filter = (locator) =>
      page
        .locator(locator)
        .first()
        .evaluate((el) => getComputedStyle(el).backdropFilter);
    assert.equal(await filter(".reader-hud"), "blur(12px)");
    await button("排版").click();
    assert.equal(await filter(".reader-quick-sheet"), "blur(10px)");
    const drawer = page.locator(".reader-quick-sheet");
    const same = drawer.locator('.reader-paper[aria-label*="应用底色"]');
    await same.click();
    await button("恢复跟随应用").click();
    await page.getByText("已同步应用底色", { exact: true }).waitFor();
    if (width !== 360) await button("浅米").click();
    if (width === 1280) {
      for (const [name, rgb] of [
        ["暖白", "rgb(250, 248, 244)"],
        ["浅米", "rgb(242, 237, 228)"],
        ["浅棕", "rgb(234, 224, 209)"],
      ]) {
        const paper = drawer.locator(".reader-paper").filter({ hasText: name });
        assert.equal(await paper.evaluate((el) => getComputedStyle(el).backgroundColor), rgb);
      }
      await drawer.locator(".reader-papers").screenshot({
        animations: "disabled",
        path: join(tmpdir(), "ps2e-papers.png"),
      });
    }
    await button("阅读显示与操作").click();
    const folio = page.getByRole("group", { name: "页码显示" });
    assert.equal(
      await folio.getByRole("button", { name: "全书" }).getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(await page.evaluate(() => localStorage.getItem("ps_v3_reader_folio")), "book");
    await folio.getByRole("button", { name: "本章" }).click();
    const focus = page.getByRole("group", { name: "当前段引导" });
    assert.equal(
      await focus.getByRole("button", { name: "关闭" }).getAttribute("aria-pressed"),
      "true",
    );
    await focus.getByRole("button", { name: "轻提示" }).click();
    await button("返回排版与纸色").click();
    await button("关闭排版与纸色").click();
    await guide.waitFor();
    assert.equal(await guide.evaluate((el) => getComputedStyle(el, "::before").width), "1px");
    await page.screenshot({ path: join(tmpdir(), "ps2e-guide-" + width + ".png") });
    await page.mouse.click(width / 2, 420);
    await button("排版").click();
    await button("阅读显示与操作").click();
    await focus.getByRole("button", { name: "关闭" }).click();
    await guide.waitFor({ state: "detached" });
    await focus.getByRole("button", { name: "柔和高亮" }).click();
    await page.screenshot({ path: join(tmpdir(), "ps2e-drawer-" + width + ".png") });
    await page.keyboard.press("Escape");
    await page.reload();
    await open();
    await page.locator('.reader-track[data-reading-focus="soft"]').waitFor();
    await guide.waitFor();
    await page.mouse.click(width / 2, 420);
    await button("排版").click();
    await button(width < 640 ? "详细排版" : "页边距与栏距").click();
    await page.getByRole("switch", { name: "左右联动" }).click();
    await edit("上页边距 px", "32");
    await edit("下页边距 px", "0");
    const frameInsets = () =>
      page.locator(".reader-frame").evaluate((el) => {
        const style = getComputedStyle(el);
        return [style.top, style.bottom];
      });
    assert.deepEqual(await frameInsets(), ["32px", "22px"]);
    await edit("左页边距 px", "160");
    assert.equal(await numeric("右页边距").textContent(), "160");
    await button("重置页边距组").click();
    assert.deepEqual(await frameInsets(), [
      (await numeric("上页边距").textContent()) + "px",
      (await numeric("下页边距").textContent()) + "px",
    ]);
    assert.equal(await page.evaluate(() => localStorage.getItem("ps_v3_reader_folio")), "chapter");
    assert.equal(await numeric("右页边距").textContent(), "26");
    await page.getByRole("switch", { name: "左右联动" }).click();
    const chooseGroup = async (name) => {
      if (width >= 640) {
        await button("返回排版与纸色").click();
        await button(name).click();
      }
    };
    await chooseGroup("字体与段落");
    await edit("字号 px", "28.5");
    await numeric("字号").click();
    await input("字号 px").press("ArrowUp");
    await input("字号 px").press("Enter");
    await edit("段后距 em", "1.35");
    await edit("字距 em", "-0.03");
    await chooseGroup("页边距与栏距");
    await edit("左页边距 px", "74");
    await page.waitForFunction(
      () => getComputedStyle(document.querySelector(".reader-track")).fontSize === "29px",
    );
    await visible();
    const layout = await page
      .locator(".precise-type")
      .evaluate((el) => [el.clientWidth, el.scrollWidth]);
    assert.ok(layout[0] >= layout[1] - 1, JSON.stringify(layout));
    await page.screenshot({ path: join(tmpdir(), "wp04-" + width + ".png") });
    await button("返回排版与纸色").click();
    const scope = page.locator(".reader-scope");
    await scope.click();
    const enable = page.getByRole("switch", { name: "启用本书独立排版" });
    await enable.click();
    await button(width < 640 ? "详细排版" : "页边距与栏距").click();
    await edit("右页边距 px", "109");
    await chooseGroup("字体与段落");
    await edit("行高", "2.15");
    await button("重置段落组").click();
    assert.equal(await numeric("行高").textContent(), "1.85");
    await button("返回排版与纸色").click();
    const saved = await page.evaluate(() =>
      Object.entries(localStorage)
        .filter(([key]) => key.startsWith("ps_v3_typography.v2:"))
        .map(([, v]) => JSON.parse(v)),
    );
    assert.deepEqual(saved, [{ version: 2, layout: { margins: { right: 109 } } }]);
    const margin = () =>
      page
        .locator(".reader-canvas")
        .evaluate((el) => getComputedStyle(el).getPropertyValue("--type-right").trim());
    await scope.click();
    assert.equal(await margin(), "109px");
    await enable.click();
    assert.equal(await margin(), "26px");
    await enable.click();
    assert.equal(await margin(), "109px");
    await button("恢复全局排版").click();
    await page.waitForFunction(
      () => !Object.keys(localStorage).some((key) => key.startsWith("ps_v3_typography.v2:")),
    );
    assert.equal(await margin(), "26px");
    await button("撤销").click();
    assert.equal(await margin(), "109px");
    await button("恢复全局排版").click();
    await button(width < 640 ? "详细排版" : "页边距与栏距").click();
    assert.equal(await numeric("左页边距").textContent(), "74");
    assert.equal(await numeric("右页边距").textContent(), "26");
    await button("返回排版与纸色").click();
    await page.getByRole("button", { name: /^字体 / }).click();
    await page.locator(".reader-font").filter({ hasText: "系统黑体" }).click();
    await page.waitForFunction(() =>
      document.querySelector(".reader-font[aria-pressed=true]")?.textContent.includes("系统黑体"),
    );
    assert.equal(
      await page
        .locator(".reader-paragraph > p")
        .first()
        .evaluate((el) => getComputedStyle(el).fontSize),
      "29px",
    );
    await button("浏览已安装字体 ›").click();
    if (existsSync("C:/Windows/Fonts/arial.ttf")) {
      await page.getByRole("searchbox").fill("Arial");
      await page.locator(".local-results button").first().click();
      await button("使用这款本机字体").click();
      await button("仍然使用").waitFor();
    }
    await page.getByRole("searchbox").fill("simsun");
    await page.locator(".local-results button").first().click();
    assert.equal(await page.locator(".local-comparison p").first().textContent(), "这是第一句话。");
    if (existsSync("C:/Windows/Fonts/simsun.ttc")) {
      await button("使用这款本机字体").click();
      await page.waitForFunction(() =>
        getComputedStyle(document.querySelector(".reader-track")).fontFamily.includes("PSLocal_"),
      );
      if (width === 1280) {
        const chooser = page.waitForEvent("filechooser");
        await button("导入字体文件 ＋").click();
        await (await chooser).setFiles("C:/Windows/Fonts/simsun.ttc");
        await page
          .locator(".reader-font")
          .filter({ hasText: /^simsun/ })
          .last()
          .click();
        await page.waitForFunction(() =>
          getComputedStyle(document.querySelector(".reader-track")).fontFamily.includes(
            "PowlShawCustom_",
          ),
        );
      }
      await page.keyboard.press("Escape");
      await page.reload();
      await open();
      await page.waitForFunction(
        (prefix) =>
          getComputedStyle(document.querySelector(".reader-track")).fontFamily.includes(prefix),
        width === 1280 ? "PowlShawCustom_" : "PSLocal_",
      );
    }
    assert.deepEqual(errors, []);
    console.log(width, "precision, anchor, sparse reset, font preview and persistence passed");
    await page.close();
  }
} finally {
  await browser?.close();
  await server.close();
}
