// Real mobile and client modals plus the Web/PWA Canvas adapter, using synthetic text only.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const web = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { chromium } = web("@playwright/test");
const output = resolve(process.argv[2] ?? join(tmpdir(), "ps-excerpts"));
await mkdir(output, { recursive: true });
const executablePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find((p) => p && existsSync(p));
const browser = await chromium.launch({ headless: true, executablePath });
const entry = "/excerpt-test.js";
const quote =
  "「昨夜的雨，落在窗前。」 A reader’s notebook.\n\n" + "远山静静，灯光穿过长街。".repeat(62);
const sourceTitle = "冬夜的来信";
const cases = [
  ["short", "短句，留白。", "washi"],
  ["poem", "一、风起\n二、风停\n\n“Small steps,” she said.\n黄昏把灯影留在窗上。", "celadon"],
  ["long", quote, "inkstone"],
  ["limit", "甲乙丙丁".repeat(240), "vermilion"],
];

async function webCards(page) {
  for (const [name, text, style] of cases) {
    const result = await page.evaluate(
      async ({ text, style, sourceTitle }) => {
        const { renderExcerptCardCanvas, exportExcerptCardPngBlob, canvasToPngBlob } =
          await import("/web-excerpt-export.ts");
        const input = {
          sourceTitle,
          sourceAuthor: "示例作者",
          quoteText: text,
          style,
          sourceKind: "reading_book",
          includeNote: true,
          noteText: "摘录与批注分开排版。",
          includeChapter: true,
          chapterTitle: "第一章",
          dateLabel: "2027-01-02",
          columns: "auto",
        };
        const canvas = document.createElement("canvas");
        const summary = await renderExcerptCardCanvas(canvas, input);
        const preview = await canvasToPngBlob(canvas);
        const { blob, summary: exported } = await exportExcerptCardPngBlob(input);
        const bytes = new Uint8Array(await preview.arrayBuffer());
        const saved = new Uint8Array(await blob.arrayBuffer());
        canvas.style.width = "100%";
        canvas.style.height = "auto";
        document.body.replaceChildren(canvas);
        const data = await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.readAsDataURL(blob);
        });
        return {
          same: bytes.length === saved.length && bytes.every((v, i) => v === saved[i]),
          lengths: [bytes.length, saved.length],
          exported,
          data,
          width: canvas.width,
          height: canvas.height,
          summary,
        };
      },
      { text, style, sourceTitle },
    );
    assert.deepEqual(result.summary, result.exported);
    assert.ok(result.same, name + " preview vs export " + result.lengths);
    await page.screenshot({ path: join(output, "web-" + name + "-preview.png"), fullPage: true });
    assert.equal(result.summary.truncated, name === "limit");
    assert.ok(result.width * result.height <= 14000000);
    await writeFile(
      join(output, "web-" + name + ".png"),
      Buffer.from(result.data.split(",")[1], "base64"),
    );
    console.log("web", name, result.width, result.height);
  }
}
async function modals(app) {
  const root = fileURLToPath(new URL("../../../apps/" + app + "/", import.meta.url));
  const { createServer } = await import(
    pathToFileURL(createRequire(join(root, "package.json")).resolve("vite")).href
  );
  const mobile = app === "mobile";
  const server = await createServer({
    root,
    envDir: false,
    resolve: {
      alias: { "@powlshaw/reader-core": resolve(root, "../../packages/reader-core/src/index.ts") },
    },
    optimizeDeps: { entries: ["index.html"] },
    // Cargo writes HTML into src-tauri/target. Never reload the fixture mid-export.
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false },
    plugins: [
      {
        name: "excerpt-test",
        transformIndexHtml(html) {
          return html.replace("/src/main.tsx", entry);
        },
        resolveId(id) {
          if (id === entry) return id;
          if (id === "/web-excerpt-export.ts")
            return resolve(root, "../web/src/lib/ui/excerpt-card-export.ts");
        },
        load(id) {
          if (id === entry)
            return `
      import "/src/styles/${mobile ? "mobile" : "v3-client"}.css";
      import {createElement} from "react";
      import {createRoot} from "react-dom/client";
      import {ExcerptCardModal} from "/src/${mobile ? "components/ExcerptCardModal" : "reader/ExcerptAndLightbox"}.tsx";
      if(location.search!=="?web")createRoot(document.getElementById("root")).render(createElement(ExcerptCardModal,{
        open:true,quote:${JSON.stringify(quote)},bookTitle:${JSON.stringify(sourceTitle)},author:"示例作者",note:"批注".repeat(120),source:{available:true,visibility:"local",canShareNote:true},onClose(){}
      }));`;
        },
      },
    ],
  });
  try {
    await server.listen();
    if (mobile) {
      const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
      // Two fallback renders can also be byte-identical. Check the bundled font responses.
      const fonts = new Set();
      page.on("response", (response) => {
        if (response.ok() && response.headers()["content-type"] === "font/woff2") {
          fonts.add(new URL(response.url()).pathname.split("/").pop().split(".")[0]);
        }
      });
      await page.goto(server.resolvedUrls.local[0] + "?web");
      await webCards(page);
      for (const face of ["PS-CJK-Punct-Display-500", "Newsreader-Italic-latin"]) {
        assert.ok(fonts.has(face), "missing Web font response for " + face);
      }
      await page.close();
    }
    for (const width of [320, 375, 560]) {
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        hasTouch: true,
        deviceScaleFactor: width === 375 ? 2 : 1,
        colorScheme: width === 375 ? "dark" : "light",
      });
      const errors = [];
      page.on("pageerror", (e) => {
        errors.push(e.message);
        console.error(e.message);
      });
      page.setDefaultTimeout(20000);
      page.setDefaultNavigationTimeout(90000);
      await page.goto(server.resolvedUrls.local[0]);
      const img = page.locator(mobile ? "dialog img" : ".ps-share-studio-stage img").first();
      const ready = () => img.evaluate((el) => el.decode());
      await ready();
      if (width === 320)
        await page.evaluate(() => {
          document.documentElement.style.fontSize = "200%";
        });
      const button = (name) => page.getByRole("button", { name, exact: true });
      assert.equal(await button("自动").getAttribute("aria-pressed"), "true");
      if (mobile && width === 320) {
        await button("放大书摘图").click();
        assert.equal((await img.boundingBox()).width, 560);
        await button("放大书摘图").click();
      }
      async function choose(label) {
        const target = button(label);
        if ((await target.getAttribute("aria-pressed")) === "true") return;
        await img.evaluate((el) => {
          window.previousPreview = el.src;
        });
        await target.click();
        await page.waitForFunction(() => {
          const el = document.querySelector("dialog img,.ps-share-studio-stage img");
          return el?.naturalWidth > 0 && el.src !== window.previousPreview;
        });
        await ready();
        assert.equal(await target.getAttribute("aria-pressed"), "true");
      }
      if (width === 375) await choose(mobile ? "墨砚夜读" : "墨黑");
      if (!mobile) {
        // Passing a note to the client does not opt into including it in the PNG.
        await page.getByRole("tab", { name: "内容", exact: true }).click();
        await choose("批注");
        await page.getByRole("tab", { name: "样式", exact: true }).click();
      }
      let single;
      for (const [mode, label] of [
        ["single", "单栏"],
        ["double", "双栏"],
      ]) {
        await choose(label);
        const file = join(output, [app, width, mode].join("-"));
        const box = await img.boundingBox();
        assert.ok(box.width > 0 && box.x >= -1 && box.x + box.width <= width + 1);
        assert.ok(
          await img.evaluate(
            (el) =>
              el.closest("dialog,[role=dialog]").scrollWidth <=
              el.closest("dialog,[role=dialog]").clientWidth + 1,
          ),
        );
        if (mobile) await page.getByText(/正文或批注过长/).waitFor();
        await img.scrollIntoViewIfNeeded();
        await page.screenshot({ path: file + "-preview.png" });
        const data = await img.evaluate(async (el) => {
          if (el.src.startsWith("data:")) return el.src;
          const blob = await (await fetch(el.src)).blob();
          return new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.readAsDataURL(blob);
          });
        });
        const saving = page.waitForEvent("download");
        await button("保存图片").click();
        const download = await saving;
        await download.saveAs(file + ".png");
        const bytes = await readFile(file + ".png");
        assert.ok(
          bytes.equals(Buffer.from(data.split(",")[1], "base64")),
          "preview differs from saved PNG",
        );
        if (mode === "single") single = bytes;
        else assert.ok(!bytes.equals(single), "column switch did not change the PNG");
        const pixels = bytes.readUInt32BE(16) * bytes.readUInt32BE(20);
        assert.ok(pixels <= (mobile ? 1080 * 1440 : 14_000_000));
        if (mobile) assert.equal(bytes.readUInt32BE(16), 1120);
        console.log(
          app,
          width,
          mode,
          bytes.readUInt32BE(16),
          bytes.readUInt32BE(20),
          "preview equals saved PNG",
        );
      }
      await page.reload();
      await ready();
      assert.equal(await button("双栏").getAttribute("aria-pressed"), "true");

      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await server.close();
  }
}
try {
  await modals("mobile");
  await modals("client");
} finally {
  await browser.close();
}
