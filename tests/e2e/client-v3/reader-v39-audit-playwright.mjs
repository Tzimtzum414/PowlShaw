import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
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

const shotDir = process.env.V39_SHOT_DIR || "";
if (shotDir) mkdirSync(shotDir, { recursive: true });

const server = await preview({ root, configFile: false, preview: { host: "127.0.0.1", port: 0 } });
let browser;

function makeChapters() {
  const tocParagraphs = [
    { id: "t0", index: 0, text: "目录" },
    ...Array.from({ length: 16 }, (_, idx) => ({
      id: `t${idx + 1}`,
      index: idx + 1,
      text: String(idx + 1),
      inlineRefs: [
        {
          id: `nav-toc-${idx + 1}`,
          channel: "navigation",
          kind: "toc",
          anchor: {
            type: "text",
            startUtf16: 0,
            endUtf16: String(idx + 1).length,
            label: String(idx + 1),
          },
          target: {
            type: "chapter",
            chapterKey: idx === 0 ? "ch-epigraph" : "ch-ada",
            chapterIndex: idx === 0 ? 1 : 2,
          },
        },
      ],
    })),
  ];

  const epigraphChapter = {
    index: 1,
    key: "ch-epigraph",
    title: "我们撰写本书，只献给你们——教义与学识的宠儿。请…",
    titleMetadata: {
      navigationTitle: "我们撰写本书，只献给你们——教义与学识的宠儿。请…",
      source: "opening",
      display: "none",
    },
    wordCount: 180,
    html: `<blockquote><p>我们撰写本书，只献给你们——教义与学识的宠儿。请你们仔细阅读这本书，心无旁骛地思考我们分布和安排在不同地方的图谋和意向吧；我们将其隐藏在某个地方，又在另一个地方揭示出来，以便你们以自己的睿智认识和理解它。</p><p style="text-align:right">海因里希·科尔内留斯·阿格里帕·冯·内特斯海姆《论隐秘哲学》3，65</p></blockquote><p>迷信招致噩运。</p><p style="text-align:right">雷蒙德·斯穆里安《公元前五千年》1.3.8.</p>`,
    paragraphs: [
      {
        id: "e0",
        index: 0,
        text: "我们撰写本书，只献给你们——教义与学识的宠儿。请你们仔细阅读这本书，心无旁骛地思考我们分布和安排在不同地方的图谋和意向吧；我们将其隐藏在某个地方，又在另一个地方揭示出来，以便你们以自己的睿智认识和理解它。",
      },
      {
        id: "e1",
        index: 1,
        text: "海因里希·科尔内留斯·阿格里帕·冯·内特斯海姆《论隐秘哲学》3，65",
      },
      { id: "e2", index: 2, text: "迷信招致噩运。" },
      { id: "e3", index: 3, text: "雷蒙德·斯穆里安《公元前五千年》1.3.8." },
    ],
    publisher: {
      manifest: {
        version: 2,
        fontRefs: [],
        styles: {
          epi: { semanticRole: "epigraph", fontStyle: "italic", textIndent: 0 },
          attr: {
            semanticRole: "attribution",
            textAlign: "right",
            textIndent: 0,
            fontStyle: "italic",
          },
          epi2: { semanticRole: "epigraph", textIndent: 0 },
        },
      },
      fonts: {},
      layout: {
        documentRole: "epigraph",
        groups: [
          { id: "g-epi-1", kind: "epigraph", start: 0, endExclusive: 2 },
          { id: "g-epi-2", kind: "epigraph", start: 2, endExclusive: 4 },
        ],
        paragraphs: {
          0: { styleId: "epi", role: "epigraph", groupId: "g-epi-1" },
          1: { styleId: "attr", role: "attribution", groupId: "g-epi-1" },
          2: { styleId: "epi2", role: "epigraph", groupId: "g-epi-2" },
          3: { styleId: "attr", role: "attribution", groupId: "g-epi-2" },
        },
      },
    },
  };

  const adaBody =
    "“所有幸福的家庭不尽相同；每个不幸的家庭却多少相似。”一位俄罗斯文豪在一部著名小说的第一页便开宗明义（《安娜·阿尔卡季耶维奇·卡列尼娜》，由R.G.斯通洛厄转译为英文，芒特泰伯有限公司出版，一八八〇年）。此说与以下即将展开的故事——一部家族纪事——却无甚关联，或许故事第一部分倒是和托尔斯泰的另一篇作品《童年与祖国》（Detstvo i Otrochestvo，庞休斯出版社，一八五八年）较为接近。¹";
  const adaPara2 =
    "凡的外婆达莉娅（“多莉”）·杜尔曼若夫是布拉多[1]州长、彼得·泽姆斯基王子的女儿。多莉给她女儿们起的名字就充分彰显了这一点——阿卡和玛丽娜（“为什么不叫托凡娜[5]⁴呢？”好脾气的且已长出顶级⁵角叉[6]的将军疑惑地问道，同时有节制地大笑着，随即又装作超然地轻咳一声止住了笑——他很畏惧夫人的肝火）。";
  const quote1 =
    "这是文中一段较长的正式引用内容，测试智能排版下同组多段长引用合并为一条平直克制无圆角弯钩的细竖线，字体与字号跟随正文保持和谐统一。";
  const quote2 = "这是同一引用组的第二段，以及紧随其后的右对齐出处署名，必须留在同一组内不断线。";
  const quoteAttr = "——纳博科夫《阿达》";

  const idx1 = adaBody.indexOf("¹");
  const idxB1 = adaPara2.indexOf("[1]");
  const idxB5 = adaPara2.indexOf("[5]");
  const idxS4 = adaPara2.indexOf("⁴");
  const idxS5 = adaPara2.indexOf("⁵");
  const idxB6 = adaPara2.indexOf("[6]");

  const adaChapter = {
    index: 2,
    key: "ch-ada",
    title: "1",
    titleMetadata: {
      navigationTitle: "1",
      source: "heading",
      display: "existing_heading",
      headingParagraphIndex: 0,
      headingLevel: 1,
    },
    wordCount: 900,
    html: `<h1>1</h1><p>${adaBody.replace("Detstvo i Otrochestvo", "<em>Detstvo i Otrochestvo</em>")}</p><p>${adaPara2}</p><blockquote><p>${quote1}</p><p>${quote2}</p><p style="text-align:right">${quoteAttr}</p></blockquote>`,
    annotationBodies: {
      d_author_1: { id: "d_author_1", body: "作者原注 1：托尔斯泰《童年与少年》的戏仿。" },
      d_trans_1: { id: "d_trans_1", body: "译注 [1]：布拉多（Brado），虚构北美行政区。" },
      d_trans_5: { id: "d_trans_5", body: "译注 [5]：托凡娜为十七世纪意大利著名毒药师。" },
      d_author_4: { id: "d_author_4", body: "作者原注 4：谐音双关，与托尔斯泰呼应。" },
      d_author_5: { id: "d_author_5", body: "作者原注 5：鹿角分支术语。" },
      d_trans_6: { id: "d_trans_6", body: "译注 [6]：暗指戴绿帽子的双关。" },
    },
    paragraphs: [
      { id: "a0", index: 0, text: "1" },
      {
        id: "a1",
        index: 1,
        text: adaBody,
        inlineRefs: [
          {
            id: "ref-a-1",
            channel: "annotation",
            kind: "footnote",
            definitionId: "d_author_1",
            seriesKey: "sup",
            anchor: { type: "text", startUtf16: idx1, endUtf16: idx1 + 1, label: "¹" },
          },
        ],
      },
      {
        id: "a2",
        index: 2,
        text: adaPara2,
        inlineRefs: [
          {
            id: "ref-t-1",
            channel: "annotation",
            kind: "footnote",
            definitionId: "d_trans_1",
            seriesKey: "bracket",
            anchor: { type: "text", startUtf16: idxB1, endUtf16: idxB1 + 3, label: "[1]" },
          },
          {
            id: "ref-t-5",
            channel: "annotation",
            kind: "footnote",
            definitionId: "d_trans_5",
            seriesKey: "bracket",
            anchor: { type: "text", startUtf16: idxB5, endUtf16: idxB5 + 3, label: "[5]" },
          },
          {
            id: "ref-a-4",
            channel: "annotation",
            kind: "footnote",
            definitionId: "d_author_4",
            seriesKey: "sup",
            anchor: { type: "text", startUtf16: idxS4, endUtf16: idxS4 + 1, label: "⁴" },
          },
          {
            id: "ref-a-5",
            channel: "annotation",
            kind: "footnote",
            definitionId: "d_author_5",
            seriesKey: "sup",
            anchor: { type: "text", startUtf16: idxS5, endUtf16: idxS5 + 1, label: "⁵" },
          },
          {
            id: "ref-t-6",
            channel: "annotation",
            kind: "footnote",
            definitionId: "d_trans_6",
            seriesKey: "bracket",
            anchor: { type: "text", startUtf16: idxB6, endUtf16: idxB6 + 3, label: "[6]" },
          },
        ],
      },
      { id: "a3", index: 3, text: quote1 },
      { id: "a4", index: 4, text: quote2 },
      { id: "a5", index: 5, text: quoteAttr },
      ...Array.from({ length: 14 }, (_, i) => ({
        id: `pad${i}`,
        index: 6 + i,
        text: `第 ${i + 1} 补充长段落，用于测试在 14px 到 40px 各种字号组合下的横排滚动零溢出、分页无半行截断以及真实列原点稳定。一八六九年四月二十三日，在烟雨蒙蒙、温暖翠绿的卡卢加，芳龄二十五的阿卡与曼哈顿银行家结婚，窗外松涛阵阵。`,
      })),
    ],
    publisher: {
      manifest: {
        version: 2,
        fontRefs: [],
        styles: {
          h1: { semanticRole: "heading", headingLevel: 1 },
          body: { semanticRole: "body" },
          em: { fontStyle: "italic" },
          q: {
            semanticRole: "quote",
            textIndent: 0,
            fallbackFamily: "kaiti",
            relativeFontSize: 1.15,
          },
          qa: { semanticRole: "attribution", textAlign: "right", textIndent: 0 },
        },
      },
      fonts: {},
      layout: {
        groups: [{ id: "g-quote-1", kind: "quote", start: 3, endExclusive: 6 }],
        paragraphs: {
          0: { styleId: "h1", role: "heading", headingLevel: 1 },
          1: {
            styleId: "body",
            runs: [
              {
                start: adaBody.indexOf("Detstvo i Otrochestvo"),
                end: adaBody.indexOf("Detstvo i Otrochestvo") + "Detstvo i Otrochestvo".length,
                styleId: "em",
                semantic: "em",
              },
            ],
          },
          2: { styleId: "body" },
          3: { styleId: "q", role: "quote", groupId: "g-quote-1" },
          4: { styleId: "q", role: "quote", groupId: "g-quote-1" },
          5: { styleId: "qa", role: "attribution", groupId: "g-quote-1" },
        },
      },
    },
  };

  return [
    {
      index: 0,
      key: "ch-toc",
      title: "目录",
      titleMetadata: {
        navigationTitle: "目录",
        source: "heading",
        display: "existing_heading",
        headingParagraphIndex: 0,
        headingLevel: 1,
      },
      wordCount: 40,
      html: "<h1>目录</h1>",
      paragraphs: tocParagraphs,
      publisher: {
        manifest: {
          version: 2,
          fontRefs: [],
          styles: {
            h1: { semanticRole: "heading", headingLevel: 1, textAlign: "center" },
            toc: { semanticRole: "toc", textIndent: 0 },
          },
        },
        fonts: {},
        layout: {
          documentRole: "toc",
          paragraphs: Object.fromEntries([
            [0, { styleId: "h1", role: "heading", headingLevel: 1 }],
            ...Array.from({ length: 16 }, (_, i) => [i + 1, { styleId: "toc", role: "toc" }]),
          ]),
        },
      },
    },
    epigraphChapter,
    adaChapter,
  ];
}

try {
  browser = await chromium.launch({ headless: true, executablePath });
  const chapters = makeChapters();

  async function openBook(
    viewport,
    theme,
    pageTurnMode,
    publisherMode,
    startChapter = 0,
    fontSizePx = 18,
  ) {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(
      ({ chapters, theme, pageTurnMode, publisherMode, startChapter, fontSizePx }) => {
        const put = (key, v) => localStorage.setItem("ps_v3_" + key, JSON.stringify(v));
        put("appearance", {
          themePreference: theme,
          interfacePaper: "gallery",
        });
        put("typography", {
          fontSizePx,
          pageTurnMode,
          dayPaper: "warm",
          nightPaper: "obsidian",
          usePublisherStyles: publisherMode === "preserve",
          typographyV2: {
            version: 2,
            font: { family: "default", size: fontSizePx, weight: 400, publisherMode },
            navigation: { turnMode: pageTurnMode, motionSpeed: "standard" },
          },
        });
        put("books", [
          {
            id: "v39-audit",
            title: "阿达与傅科摆回归样书",
            origin: "local",
            format: "EPUB",
            stableIdentity: "v39-audit",
            author: "测试样书",
            storageMode: "copy",
            bindingStatus: "ready",
            groupIds: [],
            currentChapterIndex: startChapter,
            currentChapterTitle: chapters[startChapter].title,
            totalChapters: chapters.length,
            completedChapterKeys: [],
            progressPercent: 0,
            isFinished: false,
            importedAt: "2027-01-01T00:00:00Z",
            offlineReady: true,
            fileSizeBytes: 2048,
          },
        ]);
        put("chapters_v39-audit", chapters);
      },
      { chapters, theme, pageTurnMode, publisherMode, startChapter, fontSizePx },
    );
    await page.goto(server.resolvedUrls.local[0]);
    await page.locator("[data-shelf-book]").first().click();
    await page.locator('.reader-canvas[data-placed="true"]').waitFor();
    return { page, errors };
  }

  // 1. Directory vs Notes + Click Jump + Return Chip (390x844 mobile)
  {
    const { page, errors } = await openBook(
      { width: 390, height: 844 },
      "light",
      "scroll",
      "smart",
      0,
      18,
    );
    const tocLinks = await page.locator('.reader-internal-link[data-kind="toc"]').count();
    const wrongNotes = await page.locator(".inline-note-anchor").count();
    assert.equal(tocLinks, 16, "All 16 TOC entries must render as internal navigation links");
    assert.equal(wrongNotes, 0, "TOC page must have 0 footnote red-dotted anchors");
    if (shotDir) await page.screenshot({ path: join(shotDir, "01-toc-mobile-390.png") });

    // Click TOC "2" -> jumps straight to Ada chapter (index 2)
    await page.locator('.reader-internal-link[data-kind="toc"]').nth(1).click();
    await page.locator('.reader-canvas[data-reader-chapter="2"][data-placed="true"]').waitFor();
    const noteAnchors = await page.locator(".inline-note-anchor").count();
    assert.equal(noteAnchors, 6, "All 6 multi-series notes (¹, [1], [5], ⁴, ⁵, [6]) must render");

    // Click adjacent [5] -> opens popover -> close -> verify ZERO lingering red focus outline
    // and ZERO sudden scroll jump from browser label->button scroll-into-view.
    const beforeScrollTop = await page.locator(".reader-frame").evaluate((el) => el.scrollTop);
    await page.locator('.inline-note-anchor[data-inline-ref-id="ref-t-5"]').click();
    const dialog = page.locator("dialog.inline-note-popover[open]");
    await dialog.waitFor();
    await page.waitForTimeout(240);
    const afterScrollTop = await page.locator(".reader-frame").evaluate((el) => el.scrollTop);
    assert.ok(
      Math.abs(afterScrollTop - beforeScrollTop) <= 2,
      `Tapping inline footnote must not jump scrollTop (${beforeScrollTop} -> ${afterScrollTop})`,
    );
    const dialogRect = await dialog.boundingBox();
    assert.ok(
      dialogRect && dialogRect.y >= 0 && dialogRect.y + dialogRect.height <= 844,
      `Popover must stay inside viewport, got ${JSON.stringify(dialogRect)}`,
    );
    assert.match(await dialog.innerText(), /托凡娜/);
    if (shotDir) await page.screenshot({ path: join(shotDir, "02-note-popover-mobile-390.png") });
    await dialog.getByRole("button", { name: "关闭" }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForTimeout(80);
    const lingeringFocus = await page.locator("[data-note-focus], [data-keyboard-focus]").count();
    assert.equal(lingeringFocus, 0, "Closing popover after pointer tap must leave 0 focus boxes");

    // Also tap adjacent ⁴ independently
    await page.locator('.inline-note-anchor[data-inline-ref-id="ref-a-4"]').click();
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /谐音双关/);
    await dialog.getByRole("button", { name: "关闭" }).click();
    await dialog.waitFor({ state: "hidden" });
    if (shotDir) await page.screenshot({ path: join(shotDir, "03-ada-notes-and-quote-390.png") });
    assert.deepEqual(errors, []);
    await page.close();
  }

  // 2. Horizontal jitter & overflow check across font sizes 14..40px on 390x844 scroll mode
  for (const size of [14, 18, 22, 28, 36, 40]) {
    const { page, errors } = await openBook(
      { width: 390, height: 844 },
      "light",
      "scroll",
      "smart",
      2,
      size,
    );
    const metrics = await page.locator(".reader-frame").evaluate((el) => {
      el.scrollLeft = 24;
      el.dispatchEvent(new Event("scroll"));
      return {
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        scrollLeft: el.scrollLeft,
        overflowX: getComputedStyle(el).overflowX,
      };
    });
    assert.equal(metrics.overflowX, "hidden", `size ${size}: scroll mode must lock overflow-x`);
    assert.ok(
      metrics.scrollWidth <= metrics.clientWidth + 1,
      `size ${size}: scrollWidth (${metrics.scrollWidth}) must not exceed clientWidth (${metrics.clientWidth})`,
    );
    assert.equal(metrics.scrollLeft, 0, `size ${size}: scrollLeft must remain 0`);
    assert.deepEqual(errors, []);
    await page.close();
  }

  // 3. Paged mode zero half-line clip check + DK2 obsidian dark screenshot
  {
    const { page, errors } = await openBook(
      { width: 390, height: 844 },
      "dark",
      "slide",
      "smart",
      2,
      19,
    );
    if (shotDir) await page.screenshot({ path: join(shotDir, "04-paged-dk2-mobile-390.png") });
    const clipFailures = await page.evaluate(() => {
      const measure = document.querySelector(".reader-measure");
      const clip = measure.getBoundingClientRect();
      const walker = document.createTreeWalker(
        document.querySelector(".reader-track"),
        NodeFilter.SHOW_TEXT,
      );
      const bad = [];
      let n;
      while ((n = walker.nextNode())) {
        if (
          !n.textContent?.trim() ||
          n.parentElement?.closest("[data-ps-skip], .reader-orig-hidden")
        )
          continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) {
          if (r.width <= 0 || r.height <= 0) continue;
          if (r.right <= clip.left + 1 || r.left >= clip.right - 1) continue;
          const overlap = Math.min(r.bottom, clip.bottom) - Math.max(r.top, clip.top);
          if (overlap > 1 && (r.top < clip.top - 1.5 || r.bottom > clip.bottom + 1.5)) {
            bad.push({
              text: n.textContent.slice(0, 12),
              top: r.top,
              bottom: r.bottom,
              clipTop: clip.top,
              clipBottom: clip.bottom,
            });
          }
        }
      }
      return bad;
    });
    assert.equal(
      clipFailures.length,
      0,
      `Paged mode had clipped lines: ${JSON.stringify(clipFailures)}`,
    );
    assert.deepEqual(errors, []);
    await page.close();
  }

  // 4. Three typography modes on Foucault's Pendulum epigraph page (smart / preserve / uniform)
  for (const mode of ["smart", "preserve", "uniform"]) {
    const { page, errors } = await openBook(
      { width: 390, height: 844 },
      "light",
      "slide",
      mode,
      1,
      18,
    );
    // Must NOT synthesize duplicate truncated h1
    const synthH1 = await page.locator("h1.reader-chapter-title").count();
    assert.equal(synthH1, 0, `mode ${mode}: must NOT render synthetic truncated opening h1`);
    // Paragraph border-radius must be 0px (zero vertical-line hooks)
    const radii = await page
      .locator(".reader-paragraph")
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).borderRadius));
    assert.ok(
      radii.every((r) => r === "0px"),
      `mode ${mode}: paragraphs must have 0px border-radius, got ${JSON.stringify(radii)}`,
    );
    // Attribution right-alignment preserved and textIndent 0px across all 3 modes
    const attrStyle = await page.locator('[data-para-index="1"]').evaluate((el) => {
      const p = el.closest("p");
      const s = getComputedStyle(p);
      return { textAlign: s.textAlign, textIndent: s.textIndent, fontStyle: s.fontStyle };
    });
    assert.equal(attrStyle.textAlign, "right", `mode ${mode}: attribution must stay right-aligned`);
    assert.equal(attrStyle.textIndent, "0px", `mode ${mode}: attribution must not get 2em indent`);
    // Epigraph group must NOT draw a red vertical rule in smart or uniform
    if (mode !== "preserve") {
      const leftBorders = await page
        .locator(".reader-paragraph, .reader-flow-group")
        .evaluateAll((els) => els.map((el) => getComputedStyle(el).borderLeftWidth));
      assert.ok(
        leftBorders.every((w) => w === "0px"),
        `mode ${mode}: epigraph page must not draw vertical borders, got ${JSON.stringify(leftBorders)}`,
      );
    }
    if (shotDir) await page.screenshot({ path: join(shotDir, `05-epigraph-${mode}-390.png`) });
    assert.deepEqual(errors, []);
    await page.close();
  }

  // 5. Desktop 1280x800 Ada + long quote group check
  {
    const { page, errors } = await openBook(
      { width: 1280, height: 800 },
      "light",
      "slide",
      "smart",
      2,
      18,
    );
    const groupCount = await page
      .locator('.reader-flow-group[data-kind="quote"][data-rule="subtle"]')
      .count();
    assert.equal(
      groupCount,
      1,
      "Long blockquote + attribution must merge into one subtle-rule group",
    );
    if (shotDir) await page.screenshot({ path: join(shotDir, "06-desktop-smart-1280.png") });
    assert.deepEqual(errors, []);
    await page.close();
  }

  console.log("ALL V3.9 PLAYWRIGHT GEOMETRY & VISUAL ASSERTIONS PASSED!");
} finally {
  await browser?.close();
  server.httpServer.close();
}
