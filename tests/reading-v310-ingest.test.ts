import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { projectReadingChapter } from "@powlshaw/contracts";
import { zipSync } from "../apps/web/node_modules/fflate";
import sharp from "../apps/web/node_modules/sharp";
import {
  decodeHtmlEntities,
  sanitizeEpubHtml,
  splitEpub,
  type EpubChapter,
} from "../apps/web/src/lib/server/epub-splitter";
import { enrollReadingBook } from "../apps/web/src/server/reading/enroll";
import { buildReadingChapterSnapshot } from "../apps/web/src/server/reading/chapter-snapshots";
import { epubSnapshotBuilder } from "../apps/web/src/server/reading/chapter-snapshots/epub";
import { loadReadingWorkbench } from "../apps/web/src/server/reading/workbench";
import type { StorageProvider } from "../apps/web/src/server/storage";
import { createUploadJob } from "../apps/web/src/server/uploads/jobs";
import { processUploadJob } from "../apps/web/src/server/uploads/pipeline";
import fixtures from "./fixtures/reader-v310.json";
import { createP2Database, seedReadingBook, seedUser } from "./helpers/p2-db";

vi.mock("server-only", () => ({}));

function epub(documents: Record<string, string>, images: Record<string, Uint8Array> = {}) {
  const files: Record<string, Uint8Array> = {
    mimetype: Buffer.from("application/epub+zip"),
    "META-INF/container.xml": Buffer.from(
      '<container><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
  };
  const manifest: string[] = [];
  const spine: string[] = [];
  for (const [href, body] of Object.entries(documents)) {
    const id = `c${spine.length}`;
    manifest.push(`<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="${id}"/>`);
    files[`OPS/${href}`] = Buffer.from(
      `<html xmlns:epub="http://www.idpf.org/2007/ops"><body>${body}</body></html>`,
    );
  }
  for (const [href, image] of Object.entries(images)) {
    manifest.push(`<item id="i${manifest.length}" href="${href}" media-type="image/png"/>`);
    files[`OPS/${href}`] = image;
  }
  files["OPS/book.opf"] = Buffer.from(
    `<package><manifest>${manifest.join("")}</manifest><spine>${spine.join("")}</spine></package>`,
  );
  return zipSync(files);
}

const { S01, S02, S04, S05, E02, E10 } = fixtures.cases;

function semantics(chapter: EpubChapter) {
  expect(chapter.semantics).toMatchObject({ chapterIndex: chapter.index });
  return chapter.semantics!;
}

function marker(label: string, href = "#fn1") {
  return `<a epub:type="noteref" href="${href}">${label}</a>`;
}

async function parseOne(body: string) {
  const chapters = await splitEpub(epub({ "one.xhtml": body }));
  expect(chapters).toHaveLength(1);
  const chapter = chapters[0]!;
  return {
    ...semantics(chapter),
    title: chapter.title,
    visible: decodeHtmlEntities(chapter.html.replace(/<[^>]*>/gu, "")),
  };
}

// Resume from serialized staging, where a shared definition has lost object identity.
async function snapshots(documents: Record<string, string>) {
  const chapters = (await splitEpub(epub(documents))).map(({ index, title, html, semantics }) => ({
    index,
    title,
    html,
    semantics: JSON.parse(JSON.stringify(semantics)) as NonNullable<EpubChapter["semantics"]>,
  }));
  expect(chapters).toHaveLength(Object.keys(documents).length);
  const populate = epubSnapshotBuilder(chapters, new Map());
  return chapters.map((chapter) => {
    const snapshot = buildReadingChapterSnapshot(chapter, "EPUB", [], populate);
    if (!snapshot) throw new Error(`Invalid snapshot for chapter ${chapter.index}`);
    const projection = projectReadingChapter(snapshot);
    if (!projection) throw new Error("Invalid chapter projection");
    return {
      ...snapshot.semantics,
      html: chapter.html,
      staged: chapter.semantics,
      originalNotes: projection.originalNotes,
    };
  });
}

describe("v3.10 co-reading EPUB annotations", () => {
  it("restores a nested print index with local and cross-document page links after staging", async () => {
    const full = "渡口的来历。".repeat(90) + "末字𠮷é";
    const [east, west] = await snapshots({
      "east.xhtml":
        '<h2 id="east">东岸</h2><p>𠮷 <span epub:type="pagebreak" id="page12" title="12"/>' +
        full +
        '</p><p>参看 <a href="west.xhtml#ferry">渡口</a> 和 <a href="#page12">12</a>。</p>',
      "west.xhtml":
        '<h2>西岸</h2><p><span role="doc-pagebreak" id="page12" aria-label="12"/>新渡。</p>' +
        '<section epub:type="index"><ul><li id="ferry"><span epub:type="index-term">渡口</span> ' +
        '<a epub:type="index-locator" href="east.xhtml#page%31%32">12</a>，<a href="#page12">12</a>' +
        '<ul><li><span class="index-term">支流</span> <a class="index-locator" href="#bank">附图</a></li></ul>' +
        '</li></ul></section><p id="bank">详见东岸地图。</p>',
    });
    expect(west!.staged.indexEntries).toHaveLength(2);
    expect(west!.indexEntries).toHaveLength(1);
    const entry = west!.indexEntries[0]!;
    expect(entry).toMatchObject({
      term: "渡口",
      paragraphIndex: 2,
      pages: [
        {
          printedPageLabel: "12",
          target: { type: "text", chapterIndex: 0, paragraphIndex: 1, startUtf16: 3 },
        },
        {
          printedPageLabel: "12",
          target: { type: "text", chapterIndex: 1, paragraphIndex: 1, startUtf16: 0 },
        },
      ],
      subentries: [
        { term: "支流", pages: [{ printedPageLabel: "附图", target: { paragraphIndex: 3 } }] },
      ],
    });
    const bodies = west!.annotationBodies;
    const [a, b] = entry.pages.map((page) => bodies[page.definitionId!]!);
    expect(a).toMatchObject({
      kind: "index",
      body: full,
      completeness: "complete",
      definitionLocation: { chapterIndex: 0, startUtf16: 3, endUtf16: 3 + full.length },
    });
    expect(b?.body).toBe("新渡。");
    expect(west!.inlineRefs.map((r) => r.anchor.label)).toEqual([
      "渡口",
      "12",
      "12",
      "支流",
      "附图",
    ]);
    expect(east!.inlineRefs.map((r) => r.anchor.label)).toEqual(["渡口", "12"]);
    expect(east!.originalNotes.map((n) => n.definition?.body)).toEqual(["渡口 12，12", full]);
    for (const ref of [...east!.inlineRefs, ...west!.inlineRefs]) {
      expect(ref).toMatchObject({ channel: "annotation", kind: "index", anchor: { type: "text" } });
      expect(ref).toHaveProperty("sourceRange");
    }
    expect(JSON.stringify(west!.indexEntries)).not.toContain(".xhtml");
  });

  it("keeps restarted printed labels as candidates and never guesses an absent fragment", async () => {
    const [first, index] = await snapshots({
      "one.xhtml": '<p id="page12">第一卷。</p><h2 id="ch">第一章</h2><p>年份 2024</p>',
      "two.xhtml":
        '<p><span epub:type="pagebreak" title="１２"/>第二卷。</p>' +
        '<section role="doc-index"><p>航线 <span epub:type="index-locator">12</span>，' +
        '<a href="one.xhtml#page404">12</a></p><p>水路 xiv，98–99</p></section>' +
        '<p><a href="one.xhtml#ch">第一章</a><a href="one.xhtml">目录</a>合计 12</p>',
    });
    expect(first!.indexEntries).toEqual([]);
    const [route, printed] = index!.indexEntries;
    expect(route?.term).toBe("航线");
    expect(route!.pages[0]).toMatchObject({
      previewKind: "candidates",
      candidates: [{ body: "第一卷。" }, { body: "第二卷。" }],
    });
    expect(route!.pages[0]).not.toHaveProperty("target");
    expect(route!.pages[1]).toMatchObject({
      previewKind: "unavailable",
      missingReason: "target_missing",
    });
    expect(printed?.pages.map((p) => p.printedPageLabel)).toEqual(["xiv", "98–99"]);
    expect(printed!.pages.every((p) => !p.target)).toBe(true);
    expect(index!.inlineRefs.map((r) => r.anchor.label)).toEqual([
      "航线",
      "12",
      "12",
      "水路",
      "xiv",
      "98–99",
    ]);
    expect(index!.originalNotes.some((note) => note.status === "candidates")).toBe(true);
    expect(index!.inlineRefs.every((ref) => ref.channel === "annotation")).toBe(true);
  });

  it("keeps visible page markers out of the definition and preserves each wrapped locator", async () => {
    const long = "开埠以后，渡口迁往西岸。".repeat(48) + "原文止𠮷";
    const [chapter] = await snapshots({
      "one.xhtml":
        '<p>见<a epub:type="index-term" href="#place">渡口</a>和<a href="#pg2">ii</a>。</p>' +
        '<p><span role="doc-pagebreak" id="pg2">ii</span>' +
        long +
        "</p>" +
        '<div id="detail"><p>上段。</p><p>下段。</p></div>' +
        '<section class="index"><p id="place"><span class="index-term">渡口</span> ' +
        '<span epub:type="index-locator"><a href="#pg2">ii</a>，<a href="#detail">附录</a></span></p></section>',
    });
    expect(chapter!.indexEntries).toHaveLength(1);
    expect(chapter!.inlineRefs.map((r) => r.anchor.label)).toEqual([
      "渡口",
      "ii",
      "渡口",
      "ii",
      "附录",
    ]);
    expect(chapter!.inlineRefs[0]).toMatchObject({
      presentation: "term",
      originalKind: "index_reference",
    });
    expect(chapter!.inlineRefs[1]).toMatchObject({
      originalKind: "page_reference",
      printedPageLabel: "ii",
    });
    const pages = chapter!.indexEntries[0]!.pages;
    expect(pages.map((p) => chapter!.annotationBodies[p.definitionId!]!.body)).toEqual([
      long,
      "上段。\n下段。",
    ]);
    expect(pages[1]?.definitionLocation).toMatchObject({
      startParagraphIndex: 2,
      endParagraphIndex: 3,
    });
  });

  it("does not classify TOCs, chapter titles, ordinary numbers or outside URLs as index links", async () => {
    const [chapter] = await snapshots({
      "one.xhtml":
        '<h2 id="ch">第一章</h2><p id="page7">正文</p>' +
        '<nav epub:type="toc"><p><a href="#page7">7</a></p></nav>' +
        '<p><a href="#ch">第一章</a> 价钱 7，2024 <a href="https://example.invalid/#page7">7</a></p>' +
        '<section class="index"><p><a href="#ch">第一章</a></p></section>',
    });
    expect(chapter!.indexEntries).toEqual([]);
    expect(chapter!.inlineRefs).toEqual([]);
    expect(chapter!.annotationBodies).toEqual({});
  });

  it("makes definition lists and div rows clickable without shifting a following footnote", async () => {
    const full = "旧河道的来历。".repeat(70) + "原注止𠮷";
    const [chapter] = await snapshots({
      "one.xhtml":
        '<p id="page3">原文。</p><dl role="doc-index"><dt id="river">河道</dt>' +
        "<dd>" +
        full +
        ' <a href="#page3">3</a></dd></dl>' +
        '<div class="index-entry"><span class="index-term">港口</span> <a href="#page3">3</a></div>' +
        '<p>见<a href="#river">河道</a>' +
        marker("①") +
        '</p><aside epub:type="footnote" id="fn1">原注。</aside>',
    });
    expect(chapter!.indexEntries.map((e) => e.term)).toEqual(["河道", "港口"]);
    expect(chapter!.inlineRefs.map((r) => [r.paragraphIndex, r.anchor.label])).toEqual([
      [1, "河道"],
      [2, "3"],
      [3, "港口"],
      [3, "3"],
      [4, "河道"],
      [4, "①"],
    ]);
    expect(
      chapter!.originalNotes.find((n) => n.references.some((r) => r.anchor.label === "①"))
        ?.definition?.body,
    ).toBe("原注。");
    expect(chapter!.annotationBodies[chapter!.indexEntries[0]!.id]?.body).toBe(
      "河道\n" + full + " 3",
    );
    expect(chapter!.html).not.toContain("原注。</aside>");
  });

  it("binds a standalone locator and a printed-only label without treating prose numbers as links", async () => {
    const [chapter] = await snapshots({
      "one.xhtml":
        '<p><span role="doc-pagebreak" id="pb9"/>水岸。</p>' +
        '<p><a epub:type="index-locator" href="#pb9">9</a></p>' +
        '<p>第9页</p><section epub:type="index"><p>渡口 第９頁</p></section>',
    });
    expect(chapter!.inlineRefs.map((r) => r.anchor.label)).toEqual(["9", "渡口", "第９頁"]);
    expect(chapter!.originalNotes.filter((n) => n.definition?.body === "水岸。")).toHaveLength(2);
    expect(chapter!.indexEntries[0]?.pages[0]).toMatchObject({
      printedPageLabel: "第９頁",
      target: { paragraphIndex: 0 },
    });
  });

  it("S01 restores a complete rich note without appending the return link", async () => {
    const { input, expected } = S01;
    const { references, notes, visible } = await parseOne(
      `<p>渡口<a id="fnref1" epub:type="noteref" href="#fn1"><sup>[1]</sup></a>。</p>
       <aside id="fn1" epub:type="footnote"><strong>渡口</strong>即旧津。<br/><em>见县志。</em>
       <a role="doc-backlink" href="#fnref1">返回</a></aside>`,
    );
    expect(visible.trim()).toBe(input.text);
    expect(references).toMatchObject([
      {
        ...input.anchor,
        status: "resolved",
        candidates: [0],
        target: { path: "OPS/one.xhtml", fragment: "fn1" },
      },
    ]);
    expect(notes).toMatchObject([
      {
        text: expected.body,
        kind: "footnote",
        chapterIndex: 1,
        definitionLocation: {
          chapterKey: "chapter-1",
          chapterIndex: 0,
          startParagraphIndex: 1,
          startUtf16: 0,
        },
        backlinks: [{ path: "OPS/one.xhtml", fragment: "fnref1" }],
      },
    ]);
  });

  it("preserves both ends of a multi-paragraph definition removed between prose blocks", async () => {
    const [page] = await snapshots({
      "text.xhtml": `<p>渡口${marker("[1]")}。</p>
        <aside id="fn1"><p>渡口即旧津。</p><p>见县志。</p></aside><p>潮起。</p>`,
    });
    expect(page!.html.replace(/<[^>]+>|\s/gu, "")).toBe("渡口[1]。潮起。");
    expect(page!.originalNotes).toMatchObject([
      {
        status: "resolved",
        definition: { body: S01.expected.body },
        definitionLocation: {
          chapterKey: "chapter-1",
          chapterIndex: 0,
          startParagraphIndex: 1,
          endParagraphIndex: 2,
          startUtf16: 0,
          endUtf16: "见县志。".length,
        },
      },
    ]);
  });

  it("S02 keeps h5 prose and UTF-16 positions after a supplementary character and combining mark", async () => {
    const { input, expected } = S02;
    const [prefix, label, suffix] = expected.parts;
    const { references, visible, title } = await parseOne(
      `<h5>${prefix}${marker(label!)}${suffix}</h5><aside id="fn1">桥名。</aside>`,
    );
    expect(title).not.toBe(input.text);
    expect(visible.trim()).toBe(input.text);
    expect(references).toMatchObject([{ ...input.anchor, status: "resolved" }]);
    const { startUtf16, endUtf16 } = references[0]!;
    expect(input.text.slice(startUtf16, endUtf16)).toBe(label);
    expect(input.badStartsUtf16).not.toContain(startUtf16);
  });

  it("S04 maps chapter-end notes back to actual markers in non-numeric order", async () => {
    const { input, expected } = S04;
    const prose = input.paragraphs
      .map(
        (p) =>
          "<p>" +
          p.replace(
            /\[(\d+)\]/gu,
            (label, n) => `<a id="fnref${n}" epub:type="noteref" href="#fn${n}">${label}</a>`,
          ) +
          "</p>",
      )
      .join("");
    const definitions = input.endnotes
      .map(
        ({ body }, i) =>
          `<li id="fn${i + 1}">${body}<a role="doc-backlink" href="#fnref${i + 1}">回</a></li>`,
      )
      .join("");
    const { references, notes, endnotes, visible } = await parseOne(
      `${prose}<section epub:type="endnotes"><ol>${definitions}</ol></section>`,
    );
    expect(visible.trim()).toBe(input.paragraphs.join(""));
    expect(endnotes.map((i) => notes[i]!.text)).toEqual(input.endnotes.map((n) => n.body));
    expect(references.map((ref) => ref.label)).toEqual(["[1]", "[3]", "[2]", "[4]", "[5]"]);
    for (const [i, index] of endnotes.entries()) {
      const { paragraphIndex, startUtf16 } = expected.targets[i]!;
      const offset = input.paragraphs.slice(0, paragraphIndex).join("").length + startUtf16;
      const ref = references.find((r) => r.id === notes[index]!.backlinks[0]?.fragment);
      expect(ref).toMatchObject({
        label: input.endnotes[i]!.label,
        startUtf16: offset,
        candidates: [index],
      });
    }
  });

  it("aligns h5 prose between two paragraphs without shifting either following marker", async () => {
    const [prefix, label, suffix] = S02.expected.parts;
    const [page] = await snapshots({
      "text.xhtml": `<p>序言</p><h5>${prefix}${marker(label!)}${suffix}</h5>
        <p>下一段${marker("[2]", "#fn2")}</p><aside id="fn1">桥名</aside><aside id="fn2">后注</aside>`,
    });
    expect(page!.staged.references.map((ref) => ref.sourceLocation)).toEqual([
      { paragraphIndex: 1, offsetUtf16: S02.input.anchor.startUtf16 },
      { paragraphIndex: 2, offsetUtf16: 3 },
    ]);
    expect(page!.inlineRefs).toMatchObject([
      { paragraphIndex: 1, anchor: { type: "text", ...S02.input.anchor } },
      { paragraphIndex: 2, anchor: { type: "text", label: "[2]", startUtf16: 3, endUtf16: 6 } },
    ]);
  });

  it("keeps both cross-chapter backlinks in reading order with their own UTF-16 anchors", async () => {
    const pages = await snapshots({
      "text/a.xhtml":
        '<p>𠮷甲<a id="r1" epub:type="noteref" href="../notes.xhtml#fn1">[1]</a>乙</p>',
      "text/b.xhtml":
        '<p>引言</p><p>丙<a id="r2" role="doc-noteref" href="../notes.xhtml#fn1">[1]</a>丁</p>',
      "notes.xhtml": `<section role="doc-endnotes"><p id="fn1">首<em>条</em>说明<a role="doc-backlink" href="text/b.xhtml#r2">乙</a><a role="doc-backlink" href="text/a.xhtml#r1">甲</a></p></section>`,
    });
    const links = pages.slice(0, 2).map((page, chapterIndex) => {
      const startUtf16 = chapterIndex === 0 ? 3 : 1;
      const anchor = { type: "text", label: "[1]", startUtf16, endUtf16: startUtf16 + 3 };
      expect(page.inlineRefs).toMatchObject([
        {
          channel: "annotation",
          paragraphIndex: chapterIndex,
          anchor,
          target: { chapterKey: "chapter-3", chapterIndex: 2 },
        },
      ]);
      return {
        refId: page.inlineRefs[0]!.id,
        chapterKey: `chapter-${chapterIndex + 1}`,
        chapterIndex,
        paragraphIndex: chapterIndex,
        anchor,
      };
    });
    expect(links[0]!.refId).not.toBe(links[1]!.refId);
    const id = pages[2]!.originalNotes[0]!.definitionId;
    const location = {
      chapterKey: "chapter-3",
      chapterIndex: 2,
      startParagraphIndex: 0,
      endParagraphIndex: 0,
      startUtf16: 0,
      endUtf16: "首条说明".length,
    };
    for (const page of pages) {
      expect(page.html).not.toContain("说明");
      expect(page.staged.notes).toMatchObject([{ definitionLocation: location }]);
      expect(page.originalNotes).toMatchObject([
        {
          status: "resolved",
          definitionId: id,
          definitionLocation: location,
          backlinks: links,
          definition: { body: "首条说明", definitionLocation: location, backlinks: links },
        },
      ]);
    }
    expect(pages[2]!.inlineRefs).toEqual([]);
  });

  it("keeps an empty point inside the last paragraph at its actual UTF-16 end", async () => {
    const [page] = await snapshots({
      "text.xhtml": `<p>序言</p><p>𠮷岸${marker("")}</p><aside id="fn1">岸边原注</aside>`,
    });
    const anchor = { type: "point", offsetUtf16: "𠮷岸".length, label: "" };
    expect(page!.inlineRefs).toMatchObject([{ paragraphIndex: 1, anchor }]);
    expect(page!.originalNotes).toMatchObject([
      {
        status: "resolved",
        definition: { body: "岸边原注" },
        backlinks: [{ refId: page!.inlineRefs[0]!.id, paragraphIndex: 1, anchor }],
      },
    ]);
  });

  it("marks an unmappable trailing point target_missing without binding the beginning of the chapter", async () => {
    const [source, notes] = await snapshots({
      "text.xhtml": `<p>序言</p><p>最后一句</p>${marker("", "notes.xhtml#fn1")}`,
      "notes.xhtml": '<aside id="fn1" role="doc-endnote">仍可阅读的原注</aside>',
    });
    expect(source!.staged.references).toMatchObject([{ sourceLocation: null, candidates: [0] }]);
    expect(source!.inlineRefs).toEqual([]);
    for (const page of [source!, notes!]) {
      expect(page.originalNotes).toMatchObject([
        {
          status: "missing",
          missingReason: "target_missing",
          references: [],
          definition: { body: "仍可阅读的原注", missingReason: "target_missing" },
        },
      ]);
      expect(page.originalNotes[0]!.definition?.backlinks ?? []).toEqual([]);
      expect(page.originalNotes[0]!.definition).not.toHaveProperty("target");
    }
  });

  it("matches the importer sample for repeated printed [5] without picking a winner", async () => {
    // ps_importer/tests/v310_notes.rs · repeated_numbers_under_a_notes_heading_keep_distinct_targets
    const [page] = await snapshots({
      "chapter.xhtml":
        "<p>𠮷甲[3]乙[5]丙</p><h2>注释</h2><p>[3] 注三</p><p>[5] 重复</p><p>[5] 歧义</p>",
    });
    // Only the source document has paragraphs 2–4. They are no longer prose targets.
    expect(page!.html).not.toMatch(/注三|重复|歧义/u);
    expect(page!.staged.notes).toMatchObject(
      ["注三", "重复", "歧义"].map((text, index) => ({
        text,
        definitionLocation: {
          chapterKey: "chapter-1",
          chapterIndex: 0,
          startParagraphIndex: index + 2,
          endParagraphIndex: index + 2,
          startUtf16: 4,
          endUtf16: 4 + text.length,
        },
      })),
    );
    const target = (paragraphIndex: number) => ({
      type: "text",
      chapterIndex: 0,
      chapterKey: "chapter-1",
      paragraphIndex,
      startUtf16: 4,
      endUtf16: 6,
    });
    expect(page!.inlineRefs).toMatchObject([
      {
        paragraphIndex: 0,
        anchor: { label: "[3]", startUtf16: 3, endUtf16: 6 },
        target: target(2),
      },
      {
        paragraphIndex: 0,
        anchor: { label: "[5]", startUtf16: 7, endUtf16: 10 },
        previewKind: "candidates",
      },
    ]);
    expect(page!.inlineRefs[1]).not.toHaveProperty("target");
    expect(page!.originalNotes.filter((n) => n.status === "resolved")).toMatchObject([
      {
        definitionLocation: page!.staged.notes[0]!.definitionLocation,
        definition: { body: "注三" },
        references: [page!.inlineRefs[0]],
      },
    ]);
    const note = page!.originalNotes.find((n) => n.status === "candidates");
    expect(note?.candidates).toMatchObject([
      {
        body: "重复",
        target: target(3),
        definitionLocation: page!.staged.notes[1]!.definitionLocation,
      },
      {
        body: "歧义",
        target: target(4),
        definitionLocation: page!.staged.notes[2]!.definitionLocation,
      },
    ]);
    expect(new Set(note!.candidates.map((c) => c.id)).size).toBe(2);
  });

  it("S05 flattens nested quotation wrappers into one definition", async () => {
    const { body } = S05.input;
    const { references, notes, visible } = await parseOne(
      `<p>碑文${marker("[1]")}</p><blockquote><aside id="fn1" role="doc-footnote"><blockquote>${body}</blockquote></aside></blockquote>`,
    );
    expect(visible.trim()).toBe("碑文[1]");
    expect(notes.map((n) => n.text)).toEqual([body]);
    expect(references).toMatchObject([{ status: "resolved", candidates: [0] }]);
  });

  it("resolves an explicit cross-chapter path despite a same-id decoy and retains an orphan", async () => {
    const chapters = await splitEpub(
      epub({
        "text/a.xhtml": `<p>出发${marker("1", "../notes/b.xhtml#fn%31")}</p><aside id="fn1">同名误配</aside>`,
        "notes/b.xhtml": `<section epub:type="endnotes"><ol>
        <li id="fn1">远处的注释</li><li id="fn2">没有回链的原注</li></ol></section>`,
      }),
    );
    expect(chapters).toHaveLength(2);
    const a = semantics(chapters[0]!);
    const b = semantics(chapters[1]!);
    const ref = a.references[0]!;
    expect(ref).toMatchObject({
      status: "resolved",
      target: { path: "OPS/notes/b.xhtml", fragment: "fn1" },
    });
    expect(ref.candidates.map((i) => a.notes[i])).toMatchObject([
      { text: "远处的注释", chapterIndex: 2 },
    ]);
    expect(b.endnotes.map((i) => b.notes[i]!.text)).toEqual(["远处的注释", "没有回链的原注"]);
  });

  it("retains distinct candidates and source positions instead of selecting the first", async () => {
    const { references, notes } = await parseOne(
      `<p>海图${marker("②", "#fn2")}</p><aside id="fn2"><p>甲本原注</p></aside><aside id="fn2"><p>乙本补注</p></aside>`,
    );
    const ref = references[0]!;
    expect(ref.status).toBe("ambiguous");
    const candidates = ref.candidates.map((i) => notes[i]!);
    expect(candidates.map((n) => n.text)).toEqual(["甲本原注", "乙本补注"]);
    expect(candidates[0]!.startUtf16).toBeLessThan(candidates[1]!.startUtf16);
  });

  it.each(["#", "#fn1", "absent.xhtml#fn1"])(
    "does not borrow another chapter's only same-number note for %s",
    async (href) => {
      const chapters = await splitEpub(
        epub({
          "a.xhtml": `<p>没有可靠目标${marker("①", href)}</p>`,
          "b.xhtml": '<aside epub:type="footnote" id="fn1">别章原注</aside>',
        }),
      );
      const { references, notes } = semantics(chapters[0]!);
      expect(references).toMatchObject([{ label: "①", status: "missing", candidates: [] }]);
      expect(notes).toEqual([]);
      expect(chapters[0]!.html).toContain("没有可靠目标");
      expect(JSON.stringify(chapters[0])).not.toContain("别章原注");
      expect(chapters[1]!.html.trim()).not.toBe("");
      expect(chapters[1]!.html).not.toContain("别章原注");
      const local = semantics(chapters[1]!);
      expect(local.endnotes.map((index) => local.notes[index]!.text)).toEqual(["别章原注"]);
    },
  );

  it("keeps an empty point anchor without inserting a label into the original paragraph", async () => {
    const { references, notes, visible } = await parseOne(
      `<p>岸边${marker("", "#pin")}潮起</p><aside role="doc-footnote"><a id="pin"/>空锚点后的原注</aside>`,
    );
    expect(references).toMatchObject([
      { startUtf16: 2, endUtf16: 2, status: "resolved", candidates: [0] },
    ]);
    expect(notes[0]!.text).toBe("空锚点后的原注");
    expect(visible).toBe("岸边潮起");
  });

  it("excludes hidden controls and preserves a long note through the final grapheme", async () => {
    const { prefix, unit, repeat, suffix } = E02.input;
    const body = prefix + unit.repeat(repeat) + suffix;
    const { references, notes } = await parseOne(
      `<div data-bubble-ui="true"><aside id="fn1">控件文字</aside></div>
       <template><aside id="fn1">模板文字</aside></template>
       <p>原文${marker("1")}</p><aside id="fn1">${body}</aside>`,
    );
    expect(references).toMatchObject([{ status: "resolved", candidates: [0] }]);
    expect(notes.map((n) => n.text)).toEqual([body]);
  });
});

function memoryStorage(): StorageProvider {
  const objects = new Map<string, Uint8Array>();
  const noNetwork = async (): Promise<never> => {
    throw new Error("Unexpected external storage request");
  };
  return {
    mode: "r2",
    signGetUrl: noNetwork,
    signPutUrl: noNetwork,
    signHeadUrl: noNetwork,
    async putObject(bucket, key, body) {
      const bytes = new Uint8Array(body);
      objects.set(`${bucket}/${key}`, bytes);
      return {
        bucket,
        key,
        byteSize: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    },
    async getObject(bucket, key) {
      return objects.get(`${bucket}/${key}`) ?? null;
    },
    async headObject(bucket, key) {
      const value = objects.get(`${bucket}/${key}`);
      return value ? { byteSize: value.byteLength } : null;
    },
    async deleteObject(bucket, key) {
      objects.delete(`${bucket}/${key}`);
    },
  };
}

async function illustratedBook() {
  const png = await sharp({ create: { width: 48, height: 24, channels: 3, background: "white" } })
    .png()
    .toBuffer();
  return epub(
    {
      "text/ch.xhtml": `<p>港<img class="gaiji" src="../art.png" alt="𠮷"/>口<a epub:type="noteref" href="#fn1"><img src="../art.png" alt="[1]"/></a></p>
      <p><img class="formula" role="math" src="../art.png" alt="a+b=c"/></p>
      <p><img class="ornament" role="presentation" src="../art.png" alt=""/></p>
      <figure><img src="../art.png" width="1" height="1" alt="渡口全景"/><figcaption>海湾全景</figcaption></figure>
      <aside id="fn1">图标指向的原注</aside>`,
    },
    { "art.png": png },
  );
}

it("E10 extracts roles from each XHTML context before the sanitizer discards publisher classes", async () => {
  const [chapter] = await splitEpub(await illustratedBook());
  const { images } = semantics(chapter!);
  expect(images).toMatchObject(
    E10.input.images.map(({ alt }, occurrence) => ({
      order: occurrence,
      occurrence,
      alt,
      path: "OPS/art.png",
      semantic: E10.expected.kinds[occurrence],
      reference: occurrence === 1 ? 0 : null,
    })),
  );
  expect(chapter!.html).not.toMatch(/class=|role=|epub:type=/u);
});

it("keeps five image roles separate on one deduplicated asset through upload, SQL and Web readback", async () => {
  const bytes = await illustratedBook();
  const [chapter] = await splitEpub(bytes);
  const info = semantics(chapter!);
  expect(info.references).toMatchObject([{ status: "resolved", candidates: [0] }]);
  expect(info.images.map((image) => image.reference)).toEqual([null, 0, null, null, null]);

  const { client } = await createP2Database();
  try {
    const uploader = await seedUser(client, { role: "admin" });
    const reader = await seedUser(client);
    const slug = "harbour";
    const bookId = await seedReadingBook(client, {
      slug,
      uploadedById: uploader,
      accessMode: "enrolled_only",
    });
    const expectedMime = "application/epub+zip";
    const job = await createUploadJob(client, {
      uploaderUserId: uploader,
      purpose: "reading_book",
      targetEntityId: bookId,
      expectedMime,
      declaredBytes: bytes.byteLength,
    });
    const storage = memoryStorage();
    await storage.putObject("staging", job.stagingKey, bytes, { contentType: expectedMime });
    expect(await processUploadJob(job.jobId, { client, storage })).toMatchObject({
      status: "committed",
    });
    const { rows } = await client.execute({
      sql: "SELECT chapter_index,sanitized_html FROM reading_chapters WHERE book_id=?",
      args: [bookId],
    });
    expect(rows).toHaveLength(1);
    const html = String(rows[0]!["sanitized_html"]);
    expect(sanitizeEpubHtml(chapter!.html)).toBe(chapter!.html);
    expect(html).not.toContain("图标指向的原注");
    expect(html).toContain("海湾全景");
    expect(html).not.toContain("../art.png");
    const assets = await client.execute({
      sql: "SELECT file_name FROM media_assets WHERE owner_type='reading_book' AND owner_id=? AND chapter_index=1 AND status='active'",
      args: [bookId],
    });
    expect(assets.rows).toHaveLength(1);
    const url = `/api/private/media/books/${bookId}/${assets.rows[0]!["file_name"]}`;
    const images = html.match(/<img\b[^>]*>/gu) ?? [];
    expect(images).toHaveLength(5);
    for (const [i, tag] of images.entries()) {
      expect(tag).toContain(`src="${url}"`);
      expect(tag).toContain('width="48"');
      expect(tag).toContain('height="24"');
      expect(tag).toContain(`alt="${E10.input.images[i]!.alt}"`);
    }
    expect((await loadReadingWorkbench(client, reader, slug, 1)).ok).toBe(false);
    expect((await enrollReadingBook(client, reader, { bookSlug: slug, authorSlug: null })).ok).toBe(
      true,
    );
    const result = await loadReadingWorkbench(client, reader, slug, 1);
    const mediaRef = assets.rows[0]!["file_name"];
    expect(result).toMatchObject({
      ok: true,
      workbench: {
        currentChapter: {
          chapterIndex: 1,
          sanitizedHtml: html,
          semanticsStatus: "ready",
          semantics: {
            inlineRefs: [
              { channel: "annotation", anchor: { type: "image", occurrence: 1, offsetUtf16: 2 } },
            ],
            imageOccurrences: E10.input.images.map(({ action, alt }, occurrence) => ({
              occurrence,
              mediaRef,
              alt,
              semantic: E10.expected.kinds[occurrence],
              action,
              placement: E10.expected.blockIndices.includes(occurrence) ? "block" : "inline",
              width: 48,
              height: 24,
            })),
          },
        },
      },
    });
    if (!result.ok) throw new Error("Missing workbench");
    const saved = result.workbench.currentChapter.semantics!;
    const ref = saved.inlineRefs[0]!;
    if (ref.channel !== "annotation") throw new Error("Missing original note");
    expect(ref.anchor).toMatchObject({ type: "image", occurrence: 1, label: "" });
    expect(saved.imageOccurrences[1]!.alt).toBe("[1]");
    expect(saved.imageOccurrences.map((image) => image.targetRefId)).toEqual([
      undefined,
      ref.id,
      undefined,
      undefined,
      undefined,
    ]);
    expect(projectReadingChapter(result.workbench.currentChapter)?.originalNotes).toMatchObject([
      {
        status: "resolved",
        definition: { id: ref.definitionId, body: "图标指向的原注" },
        backlinks: [{ refId: ref.id, chapterIndex: 0, paragraphIndex: 0, anchor: ref.anchor }],
      },
    ]);
  } finally {
    client.close();
  }
});
