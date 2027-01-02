// node tests/e2e/reader-v310-room.mjs  (no Next server, account, or network required)
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { projectReadingChapter } from "../../packages/contracts/src/dto/reading-projection.ts";
import {
  isValidReaderInlineAnchor,
  READER_CLASSIFIER_VERSION,
  READER_CONTENT_VERSION,
  READER_SEMANTIC_VERSION,
} from "../../packages/contracts/src/reader/annotation-semantics.ts";

const web = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { chromium } = web("@playwright/test");
const { compile } = web("tailwindcss");
const { rolldown } = createRequire(web.resolve("vitest"))("rolldown");
const src = fileURLToPath(new URL("../../apps/web/src/", import.meta.url));
const read = (path) => readFileSync(join(src, path), "utf8");
const url = "http://127.0.0.1/reading/room-fixture/1";
const note = "原注开头。" + "潮汐随月相变化。".repeat(160) + "原注末行。";
const illustration =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150"><rect width="300" height="150" fill="gray"/></svg>',
  );

// The marker splits a highlighted quotation. Its printed number is present in the
// imported HTML, but must never consume an offset or receive a bubble underline.
const anchor = { type: "text", label: "①", startUtf16: 5, endUtf16: 6 };
const workbench = {
  book: {
    slug: "room-fixture",
    title: "潮汐",
    bookAuthor: "测试",
    accessMode: "enrolled_only",
    totalChapters: 1,
  },
  viewerEnrollment: {
    isEnrolled: true,
    canWriteBubbles: true,
    lastChapterIndex: 1,
    lastScrollParagraph: 0,
    completedChapterIndices: [],
    spoilerLockEnabled: false,
  },
  tocChapters: [],
  coReaderOptions: [],
  currentChapter: {
    chapterIndex: 1,
    title: "潮声",
    wordCount: 860,
    prevChapterIndex: null,
    nextChapterIndex: null,
    isFinalChapter: true,
    sanitizedHtml:
      "<p>岸<ruby>𠮷<rt>吉</rt></ruby> 潮<sup>①</sup>声渐远</p>" +
      '<p><img alt="潮汐图" width="300" height="150" src="' +
      illustration +
      '"></p>' +
      '<p>图标<img alt="[37]" src="' +
      illustration +
      '"></p>' +
      "<p>索引[3]</p>" +
      "<p>江边月色。".concat("沿岸的潮声起伏。".repeat(5), "</p>").repeat(85),
    semanticsStatus: "ready",
    semantics: {
      version: 1,
      contentVersion: READER_CONTENT_VERSION,
      semanticVersion: READER_SEMANTIC_VERSION,
      classifierVersion: READER_CLASSIFIER_VERSION,
      semanticGeneration: 1,
      inlineRefs: [
        {
          channel: "annotation",
          kind: "footnote",
          id: "tide-ref",
          definitionId: "tide",
          paragraphIndex: 0,
          anchor,
        },
        {
          channel: "annotation",
          kind: "footnote",
          id: "icon-ref",
          definitionId: "tide",
          paragraphIndex: 2,
          anchor: { type: "image", occurrence: 1, offsetUtf16: 2, label: "[37]" },
        },
        {
          channel: "annotation",
          kind: "index",
          id: "locator-ref",
          definitionId: "locator",
          paragraphIndex: 3,
          anchor: { type: "text", label: "[3]", startUtf16: 2, endUtf16: 5 },
        },
      ],
      annotationBodies: {
        tide: {
          id: "tide",
          body: note,
          source: "第一章",
          definitionLocation: {
            chapterKey: "chapter-1",
            chapterIndex: 0,
            startParagraphIndex: 0,
            endParagraphIndex: 0,
            startUtf16: 0,
            endUtf16: 1,
          },
        },
        locator: {
          id: "locator",
          kind: "index",
          body: "",
          previewKind: "candidates",
          candidates: ["潮汐释义甲", "潮汐释义乙"].map((body, i) => ({
            id: "choice-" + i,
            label: "[3]",
            body,
            previewKind: "definition",
            target: {
              type: "text",
              chapterKey: "chapter-1",
              chapterIndex: 0,
              paragraphIndex: i,
              startUtf16: 0,
            },
          })),
        },
      },
      indexEntries: [],
      imageOccurrences: [
        {
          occurrence: 0,
          classifierVersion: READER_CLASSIFIER_VERSION,
          semantic: "illustration",
          action: "zoom",
          placement: "block",
          paragraphIndex: 1,
          mediaRef: "wave",
        },
        {
          occurrence: 1,
          classifierVersion: READER_CLASSIFIER_VERSION,
          semantic: "note-marker",
          action: "annotation",
          placement: "inline",
          paragraphIndex: 2,
          offsetUtf16: 2,
          targetRefId: "icon-ref",
          alt: "[37]",
          mediaRef: "wave",
        },
      ],
    },
  },
  bubbles: [
    {
      bubbleRef: "wave",
      isMine: false,
      isChapterNote: false,
      displayName: "读者",
      visibility: "co_reading_shared",
      noteText: "读者批注",
      anchor: {
        paragraphIndex: 0,
        start: 4,
        end: 6,
        exact: "潮声",
        prefix: "岸𠮷 ",
        suffix: "渐远",
      },
    },
  ],
};

// Use the real room, reading gestures, shell registration and highlight registry.
// Only replace unrelated navigation, copy, drawers and account services.
const shell = `
  import { createRoot } from "react-dom/client";
  import { ReadingRoomClient } from "./components/reading/ReadingRoomClient";
  import { BookShellControlsProvider, useBookShellOverrides } from "./lib/ui/book-shell-context";
  import { useBookGestures } from "./lib/ui/book-layout";
  function Toolbar() {
    useBookGestures(true, false, location.pathname);
    const toggle = useBookShellOverrides()?.bubblesToggle;
    return toggle && <button id="toggle" aria-pressed={toggle.pressed}
      onClick={toggle.onClick}>{toggle.label}</button>;
  }
  localStorage.setItem("ps-reading-guide-dismissed", "1");
  createRoot(document.querySelector("main")).render(
    <BookShellControlsProvider>
      <Toolbar />
      <ReadingRoomClient initialWorkbench={${JSON.stringify(workbench)}} ownAuthors={[]} />
    </BookShellControlsProvider>
  );
`;
const empty = "export default () => null;";
const mocks = {
  "./reading-notes.module.css": "export default new Proxy({}, { get: (_, key) => key });",
  "next/navigation":
    "export const useRouter = () => ({ push() { throw Error('Unexpected navigation') } });",
  "@/lib/ui/site-copy-context": `
    const reading = { workBubblesToggleOn: "隐藏批注", workBubblesToggleOff: "显示批注" };
    export const useSiteCopy = () => ({pages: {reading, work:{}}, errors:{}});
    export const useExtraCopy = () => ({reading});
  `,
  "@/config/site-copy":
    "export const formatSiteCopy = value => value ?? '', SITE_COPY = {}, P2_UI_COPY = {};",
  "@/lib/ui/use-offline-reading-sync": "export const useOfflineReadingSync = () => undefined;",
  "@/lib/ui/auth-cookie":
    "export const syncClientAccountScope = () => {}, getClientAccountScope = () => null;",
  "./auth-cookie": "export const getClientAccountScope = () => null;",
  "@/components/primitives": `
    export { MarginBubbleDrop } from "@/components/primitives/MarginBubbleDrop";
    const noop = () => null;
    export {noop as ArictiaButton, noop as Fleuron, noop as Icon, noop as PaperButton,
      noop as RouteHeadingFocus, noop as StatusNotice};
  `,
  "@/components/primitives/IntentLink": empty,
  "@/components/primitives/Avatar": "export const Avatar = () => null;",
  "@/components/editorial/BreadcrumbBar": "export const BreadcrumbBar = () => null;",
};
for (const name of [
  "ExcerptShareDialog",
  "BubbleNotesDrawer",
  "TocOverlayDrawer",
  "SelectionFloatBar",
]) {
  mocks["./" + name] = "export const " + name + " = () => null;";
}

async function fixture() {
  const entry = join(src, "room-fixture.tsx");
  const classes = new Set();
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    onLog(level, log, handler) {
      if (log.code !== "MODULE_LEVEL_DIRECTIVE") handler(level, log);
    },
    transform: {
      jsx: { runtime: "automatic" },
      define: { "process.env.NODE_ENV": '"production"' },
    },
    resolve: { alias: { "@": src } },
    plugins: [
      {
        name: "room-fixture",
        resolveId(id) {
          if (id === entry) return entry;
          if (Object.hasOwn(mocks, id)) return "\0" + id;
          if (id.startsWith("@/config/")) throw Error("Unmocked catalog import");
        },
        load(id) {
          if (id === entry) return shell;
          if (id.startsWith("\0")) return { code: mocks[id.slice(1)], moduleType: "js" };
        },
        transform(code, id) {
          if (id.endsWith(".tsx") || id.endsWith("readingImageGestures.ts")) {
            for (const token of code.split(/[\s"`{}]+/)) classes.add(token);
          }
        },
      },
    ],
  });
  try {
    const { output } = await bundle.generate({ format: "iife", codeSplitting: false });
    const script = output.find((item) => item.type === "chunk" && item.isEntry);
    assert.ok(script);
    const compiler = await compile(
      [
        readFileSync(web.resolve("tailwindcss/index.css"), "utf8"),
        read("styles/tokens.css"),
        read("styles/globals.css").replace(/^@import .*$/gm, ""),
      ].join("\n"),
    );
    const css = compiler.build([...classes]) + read("components/reading/reading-notes.module.css");
    return { css, code: script.code };
  } finally {
    await bundle.close();
  }
}

async function run(assets) {
  const executablePath = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ].find(existsSync);
  const browser = await chromium.launch({ executablePath });
  try {
    await exercise(browser, assets);
  } finally {
    await browser.close();
  }
}

// Use the actual chapter DOM ranges, including split ranges across the marker.
async function paintedQuote(page) {
  return page.evaluate(() =>
    ["ps-bubble-quote", "ps-bubble-quote-active"]
      .flatMap((name) => Array.from(CSS.highlights.get(name) ?? [], (range) => range.toString()))
      .join(""),
  );
}

const scroll = (page) => page.evaluate(() => window.scrollY);
const focused = (element) => element.evaluate((el) => document.activeElement === el);

async function annotation(page, mobile) {
  const toggle = page.locator("#toggle");
  const drop = page.locator('.ps-reading-chapter-prose [data-bubble-ui="true"] button');
  const marker = page.getByRole("button", { name: /原注.*①/ });
  await drop.waitFor();
  const endnotes = page.locator("section[data-reading-endnotes]");
  await endnotes.waitFor();
  assert.ok((await endnotes.innerText()).includes(note), "extracted note collapsed");
  assert.equal(await endnotes.locator("li").count(), 1, "index leaked into endnotes");
  const backlink = endnotes.locator('[data-backlink="1:tide-ref"]');
  for (const control of [endnotes.locator("li > button").first(), backlink]) {
    await control.click();
    assert.ok(await focused(marker), "endnote did not reach exact source");
    await page.getByRole("button", { name: "返回章末注释" }).click();
    assert.ok(await focused(backlink), "return did not restore endnote");
  }
  assert.equal(await paintedQuote(page), "潮声");
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  await toggle.click();
  await drop.waitFor({ state: "detached" });
  assert.equal(await paintedQuote(page), "");
  assert.equal(
    await page.evaluate(() => localStorage.getItem("ps-hide-bubbles:room-fixture")),
    "1",
  );

  if (mobile) {
    const rect = await marker.boundingBox();
    assert.ok(rect.width >= 44 && rect.height >= 44, "small marker touch target");
  }
  await marker.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: /原注.*①/ });
  await dialog.waitFor();
  assert.ok(
    await dialog.evaluate((el) => el.matches(":modal") && el.contains(document.activeElement)),
  );
  const box = await dialog.boundingBox();
  const { width, height } = page.viewportSize();
  assert.ok(Math.abs(box.x + box.width / 2 - width / 2) <= 2, "card off horizontal centre");
  assert.ok(Math.abs(box.y + box.height / 2 - height / 2) <= 2, "card off vertical centre");
  const close = dialog.getByRole("button", { name: "关闭", exact: true });
  if (mobile) {
    const rect = await close.boundingBox();
    assert.ok(rect.width >= 44 && rect.height >= 44, "small close touch target");
  }

  const initial = await scroll(page);
  // A full traversal in each direction must not activate any background control.
  const stops = await dialog.locator('button:enabled, [tabindex="0"], a[href]').count();
  assert.ok(stops >= 2);
  for (const key of ["Tab", "Shift+Tab"]) {
    for (let i = 0; i <= stops; i++) {
      await page.keyboard.press(key);
      assert.ok(await page.evaluate(() => document.hasFocus()), key + " left the page");
      assert.ok(
        await dialog.evaluate((el) => el.contains(document.activeElement)),
        key + " escaped card",
      );
    }
  }
  assert.ok((await dialog.innerText()).includes(note), "truncated note");
  assert.ok(
    await dialog.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    }),
    "long note cannot scroll to end",
  );
  await page.keyboard.press("ArrowRight");
  await page.mouse.move(width / 2, height / 2);
  await page.mouse.wheel(0, height);
  await page.waitForTimeout(400);
  assert.equal(await scroll(page), initial, "reader moved behind note");
  await page.keyboard.press("Escape");
  await page.locator("dialog[aria-labelledby]").waitFor({ state: "detached" });
  assert.ok(await focused(marker), "Escape failed to restore marker focus");
  assert.equal(await drop.count(), 0);
  await marker.click();
  await close.click();
  await page.locator("dialog[aria-labelledby]").waitFor({ state: "detached" });
  assert.ok(await focused(marker), "close button failed to restore marker focus");
  const icon = page.locator('img[data-note-ref="icon-ref"]');
  assert.equal(await icon.getAttribute("alt"), "[37]");
  assert.equal(await icon.getAttribute("aria-label"), "原注");
  await icon.click();
  const iconCard = page.getByRole("dialog", { name: "原注", exact: true });
  await iconCard.waitFor();
  assert.ok((await iconCard.innerText()).includes(note));
  assert.ok(!(await iconCard.innerText()).includes("[37]"));
  await page.keyboard.press("Escape");
  await iconCard.waitFor({ state: "detached" });
  assert.ok(await focused(icon));
  const locator = page.locator('[data-note-ref="locator-ref"]');
  await locator.click();
  const choices = page.getByRole("dialog", { name: "索引", exact: true });
  await choices.waitFor();
  const radios = choices.getByRole("radio");
  assert.equal(await radios.count(), 2);
  assert.equal(await choices.getByRole("button", { name: "复制" }).count(), 0);
  await choices.getByRole("region").focus();
  await page.keyboard.press("Tab");
  assert.ok(await focused(radios.first()), "Tab skipped unselected candidates");
  await page.keyboard.press("ArrowDown");
  assert.ok(await radios.last().isChecked());
  await choices.getByRole("button", { name: "复制" }).waitFor();
  await page.keyboard.press("Escape");
  await choices.waitFor({ state: "detached" });
  assert.ok(await focused(locator));
  await toggle.click();
  await drop.waitFor();
  assert.equal(await paintedQuote(page), "潮声", "toggle shifted the highlight");
  assert.equal(await drop.count(), 1);
}

async function gesture(page, mobile) {
  const image = page.locator('.ps-reading-chapter-prose img[alt="潮汐图"]');
  await image.waitFor();
  await image.evaluate(async (el) => {
    await el.decode();
    el.scrollIntoView({ block: "center", behavior: "instant" });
  });
  const rect = await image.boundingBox();
  const available = await image.evaluate((el) => el.parentElement.clientWidth);
  assert.ok(Math.abs(rect.width - available) <= 1, "illustration not using prose width");
  assert.ok(Math.abs(rect.width - 2 * rect.height) <= 1, "illustration aspect ratio");
  const x = rect.x + 0.8 * rect.width;
  const y = rect.y + rect.height / 2;
  const initial = await scroll(page);
  const preview = page.locator("dialog:modal img");
  if (mobile) {
    await page.touchscreen.tap(x, y);
    await page.touchscreen.tap(x, y);
  } else await page.mouse.dblclick(x, y);
  await preview.waitFor();
  // Wait past the single-tap window, including any competing shell listener.
  await page.waitForTimeout(400);
  assert.equal(await scroll(page), initial, "double click also turned a page");
  const scale = () => preview.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
  const initialZoom = await scale();
  assert.ok(initialZoom > 1, "lightbox opened without magnification");
  if (mobile) {
    const cdp = await page.context().newCDPSession(page);
    try {
      const pinch = (type, radius) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: radius
            ? [-1, 1].map((sign, id) => ({ x: 180 + sign * radius, y: 320, id }))
            : [],
        });
      await pinch("touchStart", 35);
      for (const radius of [46, 58, 80]) await pinch("touchMove", radius);
      await pinch("touchEnd", 0);
      assert.ok((await scale()) > initialZoom, "pinch failed to magnify");
    } finally {
      await cdp.detach();
    }
  }
  await page.keyboard.press("ArrowRight");
  assert.equal(await scroll(page), initial, "reader moved behind lightbox");
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });

  const height = page.viewportSize().height;
  async function oneTurn(label) {
    await page.waitForTimeout(420);
    const delta = (await scroll(page)) - initial;
    assert.ok(delta >= height * 0.65 && delta <= height, label + " scroll delta " + delta);
    assert.equal(await page.locator("dialog:modal").count(), 0, label + " opened dialog");
  }
  if (mobile) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
  await oneTurn("single tap");
  if (!mobile) return;

  await page.evaluate((top) => window.scrollTo({ top, behavior: "instant" }), initial);
  const cdp = await page.context().newCDPSession(page);
  try {
    const touch = (type, xs) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: xs.map((x, id) => ({ x, y, id })),
      });
    await touch("touchStart", [x]);
    for (const distance of [15, 45, 80, 110]) await touch("touchMove", [x - distance]);
    await touch("touchEnd", []);
    await oneTurn("left swipe");
  } finally {
    await cdp.detach();
  }
  assert.equal(await paintedQuote(page), "潮声");
}

async function exercise(browser, assets) {
  for (const mobile of [false, true]) {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: mobile,
      hasTouch: mobile,
      reducedMotion: "reduce",
      serviceWorkers: "block",
      offline: true,
    });
    try {
      await context.route("**/*", (route) => {
        const request = route.request();
        if (request.url() === url && request.isNavigationRequest()) {
          return route.fulfill({
            contentType: "text/html; charset=utf-8",
            body: `<!doctype html><html lang="zh-CN" data-theme="${mobile ? "dark" : "light"}"
              data-reading-paper-night="obsidian"><meta name="viewport" content="width=device-width">
              <body><main data-reading-surface="true"></main></body></html>`,
          });
        }
        if (request.url().startsWith(new URL(url).origin + "/api/")) {
          return route.fulfill({ json: { bookmarks: [], defaultMarkPublic: false } });
        }
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(url);
      await page.addStyleTag({ content: assets.css });
      await page.addScriptTag({ content: assets.code });
      await annotation(page, mobile);
      await gesture(page, mobile);
      assert.deepEqual(errors, []);
      console.log(mobile ? "Touch / obsidian passed" : "Desktop / day passed");
    } finally {
      await context.close();
    }
  }
}

const projected = projectReadingChapter(workbench.currentChapter);
assert.equal(projected?.originalNotes[0]?.status, "resolved");
assert.ok(isValidReaderInlineAnchor("岸𠮷 潮①声渐远", anchor));
assert.equal(projected.imageOccurrences[0]?.action, "zoom");
const assets = await fixture();
console.log("Validated chapter semantics and compiled offline reading room");
if (!process.argv.includes("--check-fixture")) await run(assets);
