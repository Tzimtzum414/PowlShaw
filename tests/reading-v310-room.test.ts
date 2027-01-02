import { createRequire } from "node:module";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  DomUtils,
  parseDocument,
} from "../node_modules/.pnpm/node_modules/htmlparser2/dist/index.js";
import { projectReadingChapter, type MarginBubbleViewDto } from "@powlshaw/contracts";
import { zipSync } from "../apps/web/node_modules/fflate";
import { splitEpub } from "../apps/web/src/lib/server/epub-splitter";
import { epubSnapshotBuilder } from "../apps/web/src/server/reading/chapter-snapshots/epub";
import { ReadingAnnotationModal } from "../apps/web/src/components/reading/ReadingAnnotationModal";
import { POST as rebuild } from "../apps/web/src/app/api/reading/[slug]/rebuild/route";
import { createSession } from "../apps/web/src/server/auth/session-store";
import * as database from "../apps/web/src/server/db";
import {
  ReadingEndnotes,
  type ReadingEndnotesProps,
} from "../apps/web/src/components/reading/ReadingEndnotes";
import { readingNoteCopy } from "../apps/web/src/components/reading/readingNoteCopy";
import {
  collectProseParagraphs,
  rebindChapterBubbles,
} from "../apps/web/src/lib/ui/bubble-anchors";
import {
  buildReadingChapterSnapshot,
  saveReadingSnapshotsInTransaction,
} from "../apps/web/src/server/reading/chapter-snapshots";
import {
  createReadingRebuildQueue,
  requestReadingRebuild,
} from "../apps/web/src/server/reading/reading-rebuild";
import {
  createImageTapArbiter,
  FIT_IMAGE,
  IMAGE_DOUBLE_TAP_MS,
  imageSwipeDirection,
  zoomImage,
} from "../apps/web/src/components/reading/readingImageGestures";
import { resolveBookMedia } from "../apps/web/src/server/media/access";
import { listMarginBubbles } from "../apps/web/src/server/reading/bubble-queries";
import { enrollReadingBook } from "../apps/web/src/server/reading/enroll";
import { loadChapterAccess } from "../apps/web/src/server/reading/permissions";
import { searchReadingBook } from "../apps/web/src/server/reading/search";
import { loadReadingWorkbench } from "../apps/web/src/server/reading/workbench";
import { rebuildBookChapterSearchDocument } from "../apps/web/src/server/search/documents";
import { rebindTextAnchor } from "../packages/contracts/src/algorithms/rebinding";
import { createP2Database, isoAt, seedReadingBook, seedUser } from "./helpers/p2-db";

// Exercise the real transaction and outbox, but never deliver a notification off-machine.
vi.mock("server-only", () => ({}));
// SSR cannot mount a portal. Render its actual children in the result so
// duplicate text in either the controls or the fallback list fails this test.
vi.mock("../apps/web/node_modules/react-dom/index.js", async (original) => ({
  ...(await original<object>()),
  createPortal: (children: unknown) => children,
}));
vi.mock("../apps/web/src/server/reading/revocation-push", async (original) => ({
  ...(await original<typeof import("../apps/web/src/server/reading/revocation-push")>()),
  pushRevocation: vi.fn(),
}));

it("projects chapter and index links into full, in-place print index dialogs", async () => {
  const text = "旧渡在水门西。".repeat(80) + "末字𠮷é";
  const chapters = await splitEpub(
    zipSync({
      "META-INF/container.xml": Buffer.from(
        '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
      ),
      "book.opf": Buffer.from(
        '<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>' +
          '<item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest>' +
          '<spine><itemref idref="a"/><itemref idref="b"/></spine></package>',
      ),
      "a.xhtml": Buffer.from(
        '<body><h2 id="title">旧城</h2><aside epub:type="footnote" id="fn1">旧注</aside>' +
          '<p><span epub:type="pagebreak" id="pg7" title="7"/>' +
          text +
          '</p><p>𠮷 见<a href="b.xhtml#gate">水门</a></p></body>',
      ),
      "b.xhtml": Buffer.from(
        '<body><p id="page8">西门。</p><p class="index-entry"><span epub:type="index-term" id="gate">水门</span> ' +
          '<span epub:type="index-locator"><a href="a.xhtml#pg7">7</a></span>、<a href="#page8">8</a></p>' +
          '<nav><a href="a.xhtml#title">旧城</a></nav></body>',
      ),
    }),
  );
  expect(chapters).toHaveLength(2);
  const populate = epubSnapshotBuilder(chapters, new Map());
  const [body, index] = chapters.map((chapter) => {
    const snapshot = buildReadingChapterSnapshot(chapter, "EPUB", [], populate)!;
    expect(
      snapshot.semantics.inlineRefs.every(
        (ref) => ref.channel === "annotation" && ref.kind === "index",
      ),
    ).toBe(true);
    return projectReadingChapter(snapshot)!;
  });
  expect(index!.indexEntries[0]?.term).toBe("水门");
  expect(body!.originalNotes.find((n) => n.references.length)).toMatchObject({
    status: "resolved",
    definition: { body: "水门 7、8" },
    references: [{ paragraphIndex: 2, anchor: { label: "水门", startUtf16: 4 } }],
  });
  expect(index!.originalNotes.map((n) => n.definition?.body)).toEqual([
    "水门 7、8",
    text,
    "西门。",
  ]);
  const page = index!.originalNotes.find((note) => note.references[0]?.printedPageLabel === "7")!;
  expect(page.status).toBe("resolved");
  expect(page.definitionLocation).toMatchObject({ chapterIndex: 0, startParagraphIndex: 1 });
  const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
  const markup = web("react-dom/server").renderToStaticMarkup(
    web("react").createElement(ReadingAnnotationModal, {
      annotation: {
        id: page.definitionId,
        title: readingNoteCopy.index,
        marker: page.references[0]!.anchor.label,
        body: page.definition!.body,
      },
      onClose: vi.fn(),
      onReparse: vi.fn(),
    }),
  ) as string;
  expect(markup).toContain("<dialog");
  expect(markup).toContain(readingNoteCopy.index);
  expect(markup).toContain(text);
  expect(markup).not.toContain("href=");
});

describe("Web reading room • canonical bubble positions", () => {
  const anchor = {
    paragraphIndex: 1,
    start: 4,
    end: 6,
    exact: "潮声",
    prefix: "岸𠮷 ",
    suffix: "渐远",
  };

  it("counts UTF-16 units and collapsed whitespace, excluding ruby, note markers and badges", () => {
    const paragraph =
      '岸<ruby>𠮷<rt>吉</rt></ruby><sup><a href="#fn1">①</a></sup> \n  潮声渐远<span data-bubble-count>3</span>';
    expect(rebindTextAnchor(["序", paragraph], anchor)).toEqual({
      status: "exact",
      paragraphIndex: 1,
      start: 4,
      end: 6,
    });
  });

  it("follows matching context after an insertion, without guessing between identical quotes", () => {
    const paragraphs = ["序", "窗外潮声又起", "岸𠮷 潮声渐远"];
    expect(rebindTextAnchor(paragraphs, anchor)).toEqual({
      status: "context",
      paragraphIndex: 2,
      start: 4,
      end: 6,
    });
    expect(rebindTextAnchor(paragraphs, { ...anchor, prefix: "", suffix: "" })).toEqual({
      status: "ambiguous_orphaned",
    });
  });

  it("keeps a whole-chapter note off paragraph zero", () => {
    expect(
      rebindTextAnchor(["正文"], {
        paragraphIndex: -1,
        start: 0,
        end: 0,
        exact: "",
        prefix: "",
        suffix: "",
      }),
    ).toEqual({ status: "chapter_note" });
  });

  it.each([
    ["ps-work-body", "works", ["p", "p", "p"], 4],
    ["ps-reading-chapter-prose", "works", ["p", "p", "p"], 4],
    ["ps-reading-chapter-prose", "core", ["h5", "p", "p"], 1],
  ] as const)(
    "preserves /works bubble coordinates in %s under %s",
    (className, zone, tags, start) => {
      // Both the online work and its offline copy use the old paragraph and
      // text rules, even if the author used note-like classes in the prose.
      const tree = parseDocument(
        '<h5>行间标题</h5><p class="footnotes">作者原话</p>' +
          '<p>岸<span data-note-ref="r">[5]</span><sup>①</sup>潮声渐远</p><p>末段</p>',
      );
      const blocks = DomUtils.findAll((el) => el.parent === tree, tree.children);
      const shell = {
        matches: (selector: string) => selector === `[data-shell="book"][data-zone="${zone}"]`,
      };
      const root = {
        matches: (selector: string) => selector === "." + className,
        closest: (selector: string) => (selector === "[data-shell]" ? shell : null),
        querySelectorAll: (selector: string) =>
          blocks.filter((el) => selector.split(/,\s*/u).includes(el.name)),
      } as unknown as HTMLElement;
      for (const el of DomUtils.findAll(() => true, tree.children)) {
        Object.assign(el, {
          localName: el.name,
          parentElement: el.parent === tree ? root : el.parent,
          closest: () => null,
          getAttribute: (key: string) => el.attribs[key] ?? null,
        });
      }
      vi.stubGlobal("Node", { ELEMENT_NODE: 1, TEXT_NODE: 3 });
      vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
      vi.stubGlobal("document", {
        createTreeWalker(block: (typeof blocks)[number]) {
          const leaves = DomUtils.find(
            (node) => node.type === "text",
            block.children,
            true,
            Infinity,
          );
          for (const leaf of leaves) Object.assign(leaf, { parentElement: leaf.parent });
          return { nextNode: () => leaves.shift() ?? null };
        },
      });
      try {
        const paragraphs = collectProseParagraphs(root);
        expect(paragraphs.map((p) => p.localName)).toEqual(tags);
        expect(paragraphs[0]).toBe(blocks[zone === "core" ? 0 : 1]);
        const bubble = {
          bubbleRef: "saved",
          isChapterNote: false,
          anchor: { ...anchor, start, end: start + 2, prefix: zone === "core" ? "岸" : "岸[5]" },
        } as MarginBubbleViewDto;
        const rebound = rebindChapterBubbles(root, [bubble]);
        expect(rebound.orphaned).toEqual([]);
        expect(rebound.byParagraph.get(1)).toEqual([
          { bubble, paragraphIndex: 1, start, end: start + 2, status: "exact" },
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
});

it.each([true, false])(
  "renders each same-number endnote once (first still printed: %s)",
  (printedInProse) => {
    const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
    const { createElement } = web("react");
    const { renderToStaticMarkup } = web("react-dom/server");
    const printed = "重复";
    const props: ReadingEndnotesProps = {
      notes: [
        {
          id: "a",
          label: "[5]",
          text: printed,
          definitionChapter: 1,
          references: [{ id: "ref-a", chapterIndex: 2, source: "第二章" }],
        },
        {
          id: "b",
          label: "[5]",
          text: "歧义",
          definitionChapter: 1,
          references: [{ id: "ref-b", chapterIndex: 3, source: "第三章" }],
        },
      ],
      copy: {
        title: readingNoteCopy.endnotes,
        viewOriginal: readingNoteCopy.viewOriginal,
        missingText: readingNoteCopy.missing,
        missingReference: readingNoteCopy.missingReference,
        candidates: readingNoteCopy.multipleCandidates,
      },
      navigation: {
        hosts: new Map(printedInProse ? [["a", {} as HTMLElement]] : []),
        register: vi.fn(),
        jump: vi.fn(),
        failed: false,
        returnLabel: "",
        goBack: null,
      },
      onReparse: vi.fn(),
    };
    const markup = renderToStaticMarkup(createElement(ReadingEndnotes, props)) as string;
    const visible = (printedInProse ? printed : "") + markup.replace(/<[^>]+>/gu, "");
    expect(visible.match(/重复/gu)).toHaveLength(1);
    expect(visible.match(/歧义/gu)).toHaveLength(1);
    expect(visible.match(/查看原文/gu)).toHaveLength(2);
    expect(visible).toContain("第二章");
    expect(visible).toContain("第三章");
    expect(markup.match(/<li\b/gu)).toHaveLength(printedInProse ? 1 : 2);
  },
);

describe("Web reading room • rebuilding old chapters", () => {
  async function oldBook() {
    const handle = await createP2Database();
    const { client } = handle;
    onTestFinished(() => client.close());
    const reader = await seedUser(client);
    const slug = "old-harbour";
    const bookId = await seedReadingBook(client, {
      slug,
      uploadedById: reader,
      accessMode: "enrolled_only",
    });
    await client.execute("UPDATE reading_books SET total_chapters=2,content_revision=7");
    const originals = ["<p>渡口潮声</p>", "<p>远方灯塔</p>"];
    const chapters = originals.map((html, i) =>
      buildReadingChapterSnapshot({ index: i + 1, html }, "TXT", [])!,
    );
    await client.execute({
      sql: `INSERT INTO reading_chapters(id,book_id,chapter_index,title,sanitized_html,word_count)
        VALUES('a',?,1,'一',?,4),('b',?,2,'二',?,4)`,
      args: [bookId, originals[0]!, bookId, originals[1]!],
    });
    expect((await enrollReadingBook(client, reader, { bookSlug: slug, authorSlug: null })).ok).toBe(
      true,
    );
    await client.execute({
      sql: `INSERT INTO margin_bubbles(id,target_type,target_id,user_id,display_name,quote_exact,
        char_offset_end,note_text,visibility,created_at,updated_at)
        VALUES ('mine','book_chapter','a',?,'读者','渡口',2,'留待复读','private_self',?,?)`,
      args: [reader, isoAt(), isoAt()],
    });
    const previous = structuredClone(chapters[0]!);
    previous.semantics.annotationBodies = {
      fn1: { id: "fn1", body: "渡口旧称。", missingReason: "source_missing" },
    };
    await saveReadingSnapshotsInTransaction(client, [["a", previous]], isoAt());
    const saved = async () =>
      (
        await client.execute(
          "SELECT key,value_json FROM site_settings WHERE key LIKE 'reading.semantics.%' ORDER BY key",
        )
      ).rows;
    const room = () => loadReadingWorkbench(client, reader, slug, 1);
    async function postRebuild(contentRevision: number, actor = reader) {
      const { token } = await createSession(client, actor);
      const open = vi.spyOn(database, "getDatabase").mockResolvedValue(handle);
      try {
        const request = new Request(`https://powlshaw.com/api/reading/${slug}/rebuild`, {
          method: "POST",
          headers: { cookie: `ps_session=${token}`, "content-type": "application/json" },
          body: JSON.stringify({ chapterIndex: 1, contentRevision }),
        });
        return await rebuild(request, { params: Promise.resolve({ slug }) });
      } finally {
        open.mockRestore();
      }
    }
    return { client, bookId, slug, reader, chapters, room, saved, postRebuild };
  }

  it("checks enrollment and takedown before rate limiting repeated repairs", async () => {
    const { client, postRebuild, saved } = await oldBook();
    const before = await saved();
    const outsider = await seedUser(client);
    const denied = await postRebuild(7, outsider);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "not_enrolled" });
    expect((await postRebuild(7)).status).toBe(409);
    const limited = await postRebuild(7);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await limited.json()).toMatchObject({ status: "rate_limited" });
    await client.execute("UPDATE reading_books SET status='taken_down'");
    const removed = await postRebuild(7);
    expect(removed.status).toBe(404);
    expect(await removed.json()).toEqual({ error: "not_found" });
    expect(await saved()).toEqual(before);
  });

  it("returns 409 revision_changed when an admitted rebuild races with a new edition", async () => {
    const { client, saved, postRebuild, room } = await oldBook();
    const before = await saved();
    // Commit the replacement after the request and queue have both checked revision 7.
    await client.execute(`CREATE TRIGGER replace_edition AFTER INSERT ON action_rate_limits
      WHEN NEW.action_type='reading_rebuild' BEGIN
        UPDATE reading_books SET content_revision=8 WHERE content_revision=7;
        UPDATE reading_chapters SET sanitized_html='<p>新版灯塔</p>' WHERE id='b';
      END`);
    const response = await postRebuild(7);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "revision_changed" });
    expect(await saved()).toEqual(before);
    expect(await room()).toMatchObject({
      ok: true,
      workbench: { currentChapter: { rebuildState: { contentRevision: 8 } } },
    });
  });

  it("keeps the original, the private note and the revision when there is no source", async () => {
    const { postRebuild, room, saved } = await oldBook();
    const before = await saved();
    expect(before).toHaveLength(1);
    const response = await postRebuild(7);
    expect(response.status).toBe(409);
    const result = await response.json();
    expect(result).toMatchObject({
      status: "source_required",
      contentRevision: 7,
      missing: 2,
      rebuilt: 0,
      message: expect.stringMatching(/缺少原书.*保留.*笔记.*补充原书/u),
    });
    expect(await saved()).toEqual(before);
    expect(await room()).toMatchObject({
      ok: true,
      workbench: {
        currentChapter: {
          sanitizedHtml: "<p>渡口潮声</p>",
          rebuildState: { status: "source_required", contentRevision: 7, message: result.message },
          semantics: { annotationBodies: { fn1: { body: "渡口旧称。" } } },
        },
        bubbles: [{ noteText: "留待复读", anchor: { exact: "渡口", start: 0, end: 2 } }],
      },
    });
  });

  it("rolls back earlier snapshot writes on a late SQL failure and allows a clean retry", async () => {
    const { client, bookId, chapters, room, saved } = await oldBook();
    const before = await saved();
    const queue = createReadingRebuildQueue(
      client,
      async ({ chapterIndex }) => chapters[chapterIndex - 1]!,
    );
    // RAISE(FAIL) leaves earlier rows of this statement in place until the writer rolls back.
    await client.execute(`CREATE TRIGGER fail_second BEFORE INSERT ON site_settings
      WHEN NEW.key='reading.semantics.b' BEGIN SELECT RAISE(FAIL,'second chapter failed'); END`);
    expect(await queue.enqueue(bookId)).toMatchObject({
      status: "retryable",
      rebuilt: 0,
      message: expect.stringMatching(/已保留.*笔记.*重试/u),
    });
    expect(await saved()).toEqual(before);
    expect(await room()).toMatchObject({
      ok: true,
      workbench: {
        currentChapter: { semantics: { annotationBodies: { fn1: { body: "渡口旧称。" } } } },
        bubbles: [{ isMine: true, noteText: "留待复读" }],
      },
    });
    await client.execute("DROP TRIGGER fail_second");
    expect(await queue.enqueue(bookId)).toMatchObject({ status: "rebuilt", rebuilt: 2 });
    expect(await queue.enqueue(bookId)).toMatchObject({ status: "current", rebuilt: 0 });
    expect((await saved()).map((row) => JSON.parse(String(row["value_json"])))).toEqual(chapters);
    const generation = async () => {
      const result = await room();
      if (!result.ok) throw new Error("Expected a live chapter");
      return result.workbench.currentChapter.semantics?.semanticGeneration ?? 0;
    };
    const published = await generation();
    expect(published).toBeGreaterThan(1);
    expect((await queue.enqueue(bookId)).rebuilt).toBe(0);
    expect(await generation()).toBe(published);
    await client.execute("DELETE FROM site_settings WHERE key='reading.semantics.b'");
    expect((await queue.enqueue(bookId)).rebuilt).toBe(1);
    // Even the unchanged first chapter must invalidate the client's saved suffix.
    expect(await generation()).toBeGreaterThan(published);
    expect(await room()).toMatchObject({
      ok: true,
      workbench: {
        currentChapter: { sanitizedHtml: "<p>渡口潮声</p>", semanticsStatus: "ready" },
        bubbles: [{ noteText: "留待复读", anchor: { exact: "渡口", start: 0, end: 2 } }],
      },
    });
  });

  it("never publishes a late result after takedown and stops reading the source", async () => {
    const { client, bookId, reader, slug, chapters, room } = await oldBook();
    const admin = await seedUser(client, { role: "admin" });
    const { takeDownReadingBook } = await import("../apps/web/src/server/reading/admin");
    const source = vi.fn(async ({ chapterIndex }: { chapterIndex: number }) => {
      if (chapterIndex === 2)
        expect(await takeDownReadingBook(client, admin, slug)).toMatchObject({ ok: true });
      return chapters[chapterIndex - 1]!;
    });
    const queue = createReadingRebuildQueue(client, source);
    expect(await queue.enqueue(bookId)).toMatchObject({ status: "unavailable", rebuilt: 0 });
    expect(await room()).toEqual({ ok: false, reason: "not_found" });
    expect(await requestReadingRebuild(client, reader, slug, {})).toEqual({ error: "not_found" });
    expect(await queue.enqueue(bookId)).toMatchObject({ status: "unavailable", rebuilt: 0 });
    expect(source).toHaveBeenCalledTimes(2);
  });
});

describe("Web reading room • image gestures", () => {
  const point = { x: 180, y: 120 };

  it("reserves a second down before the deadline and never also turns a page", () => {
    vi.useFakeTimers();
    try {
      const page = vi.fn();
      const zoom = vi.fn();
      const taps = createImageTapArbiter<string>(page, zoom);
      taps.start("wave", point);
      taps.end(point);
      vi.advanceTimersByTime(IMAGE_DOUBLE_TAP_MS - 1);
      expect(page).not.toHaveBeenCalled();
      taps.start("wave", point);
      vi.advanceTimersByTime(40);
      taps.end(point);
      vi.runAllTimers();
      expect(zoom).toHaveBeenCalledExactlyOnceWith("wave", point);
      expect(page).not.toHaveBeenCalled();
      taps.start("wave", point);
      taps.end(point);
      vi.advanceTimersByTime(IMAGE_DOUBLE_TAP_MS);
      expect(page).toHaveBeenCalledExactlyOnceWith("wave", point);
      expect(zoom).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards an interrupted tap and does not reinterpret a drag as a click", () => {
    vi.useFakeTimers();
    try {
      const action = vi.fn();
      const taps = createImageTapArbiter<string>(action, action);
      taps.start("wave", point);
      taps.end(point);
      taps.cancel();
      vi.runAllTimers();
      taps.start("wave", point);
      taps.move({ x: 20, y: 120 });
      taps.end(point);
      vi.runAllTimers();
      expect(action).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes both horizontal directions from a vertical scroll and clamps pinch zoom", () => {
    expect(imageSwipeDirection(point, { x: 80, y: 125 })).toBe("next");
    expect(imageSwipeDirection(point, { x: 280, y: 115 })).toBe("prev");
    expect(imageSwipeDirection(point, { x: 80, y: 280 })).toBeNull();
    const bounds = { width: 400, height: 300 };
    const zoomed = zoomImage(FIT_IMAGE, 2, point, point, bounds);
    expect(zoomed).toEqual({ scale: 2, x: -180, y: -120 });
    expect(zoomImage(zoomed, 0.5, point, point, bounds)).toEqual(FIT_IMAGE);
  });
});

describe("Web reading room • copyright takedown", () => {
  it("denies the very next read, removes the chapter index and preserves the owner's note", async () => {
    const { client } = await createP2Database();
    try {
      const admin = await seedUser(client, { role: "admin" });
      const reader = await seedUser(client, { username: "room-reader" });
      const slug = "room-fixture";
      const bookId = await seedReadingBook(client, {
        uploadedById: admin,
        accessMode: "enrolled_only",
        slug,
      });
      await client.execute({
        sql: "UPDATE reading_books SET total_chapters=1 WHERE id=?",
        args: [bookId],
      });
      await client.execute({
        sql: `INSERT INTO reading_chapters(id,book_id,chapter_index,title,sanitized_html,word_count)
              VALUES ('ch',?,1,'第一章','<p>潮声渐远</p>',4)`,
        args: [bookId],
      });
      await client.execute({
        sql: `INSERT INTO media_assets(id,owner_type,owner_id,file_name,storage_key,mime_type,
              byte_size,sha256,chapter_index,status,created_at,updated_at)
              VALUES ('image','reading_book',?,'wave.png','fixture','image/png',1,?,1,'active',?,?)`,
        args: [bookId, "0".repeat(64), isoAt(), isoAt()],
      });
      for (const user of [admin, reader]) {
        expect(
          await enrollReadingBook(client, user, { bookSlug: slug, authorSlug: null }),
        ).toMatchObject({ ok: true });
      }
      await client.execute({
        sql: `INSERT INTO margin_bubbles(id,target_type,target_id,user_id,display_name,quote_exact,
              char_offset_end,note_text,visibility,created_at,updated_at)
              VALUES ('mine','book_chapter','ch',?,'读者','潮声',2,'留待复读','private_self',?,?)`,
        args: [reader, isoAt(), isoAt()],
      });
      await rebuildBookChapterSearchDocument(client, "ch", isoAt());
      const index = async () => {
        const result = await client.execute(
          "SELECT rowid FROM search_documents WHERE doc_type='book_chapter' AND entity_id='ch'",
        );
        return result.rows;
      };
      const fullText = async () =>
        (
          await client.execute(
            "SELECT rowid FROM search_documents_fts WHERE search_documents_fts MATCH '潮声'",
          )
        ).rows;
      const room = (actor = reader) => loadReadingWorkbench(client, actor, slug, 1);
      const image = () =>
        resolveBookMedia(client, {
          bookId,
          fileName: "wave.png",
          actor: { id: reader, username: "room-reader", role: "member", status: "active" },
        });
      const search = (scope: "text" | "bubbles") =>
        searchReadingBook(client, reader, slug, { scope, q: scope === "text" ? "潮声" : "复读" });

      expect(await room()).toMatchObject({
        ok: true,
        workbench: {
          currentChapter: { sanitizedHtml: "<p>潮声渐远</p>" },
          bubbles: [{ isMine: true, noteText: "留待复读" }],
        },
      });
      expect(await room(admin)).toMatchObject({ ok: true, workbench: { bubbles: [] } });
      expect(await image()).toMatchObject({ allow: true });
      expect(await search("text")).toMatchObject({ ok: true, textHits: [expect.anything()] });
      expect(await search("bubbles")).toMatchObject({ ok: true, bubbleHits: [expect.anything()] });
      const indexed = await index();
      expect(indexed).toHaveLength(1);
      expect(await fullText()).toEqual(indexed);

      const { takeDownReadingBook } = await import("../apps/web/src/server/reading/admin");
      expect(await takeDownReadingBook(client, admin, slug)).toMatchObject({ ok: true });
      // No clock advance, reload delay or background job between the commit and these reads.
      expect(await room()).toEqual({ ok: false, reason: "not_found" });
      expect(await loadChapterAccess(client, bookId, reader, 1)).toEqual({
        ok: false,
        reason: "taken_down",
      });
      expect(await image()).toMatchObject({ allow: false });
      expect(await listMarginBubbles(client, reader, { bookSlug: slug, chapterIndex: 1 })).toEqual({
        ok: false,
        code: "taken_down",
        status: 404,
      });
      for (const scope of ["text", "bubbles"] as const) {
        expect(await search(scope)).toEqual({ ok: false, code: "not_found", status: 404 });
      }
      expect(await index()).toEqual([]);
      expect(await fullText()).toEqual([]);
      await rebuildBookChapterSearchDocument(client, "ch", isoAt(1));
      expect(await index()).toEqual([]);
      expect(await fullText()).toEqual([]);
      const own = await client.execute({
        sql: "SELECT note_text FROM margin_bubbles WHERE id='mine' AND user_id=? AND visibility='private_self'",
        args: [reader],
      });
      expect(own.rows).toEqual([{ note_text: "留待复读" }]);
    } finally {
      client.close();
    }
  });
});
