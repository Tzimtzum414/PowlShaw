import {
  isValidReaderInlineAnchor,
  readerDefinitionLocationSchema,
  z,
  READER_CLASSIFIER_VERSION,
  type ReaderAnnotationBacklink,
  type ReaderDefinitionLocation,
  type ReaderInlineAnchor,
  type ReaderInlineTargetCandidate,
  type ReadingChapterSemanticsV3,
} from "@powlshaw/contracts";
import { decodeHtmlEntities } from "../../../lib/server/epub-splitter.ts";
import type { SnapshotMedia } from "./index.ts";

const index = z.int().nonnegative();
const range = { startUtf16: index, endUtf16: index };
const point = z.object({ paragraphIndex: index, offsetUtf16: index });
const indexMark = z.object({
  startUtf16: index,
  label: z.string().min(1),
  termLink: z.boolean().optional(),
  target: z.object({ path: z.string(), fragment: z.string().nullable() }).nullish(),
});
const staging = z.object({
  version: z.literal(1),
  chapterIndex: z.int().positive(),
  path: z.string().optional(),
  references: z.array(
    z.object({
      ...range,
      label: z.string(),
      candidates: z.array(index),
      // Absent on old checkpoints. An explicit null means the source was not locatable.
      sourceLocation: point.nullish().catch(null),
    }),
  ),
  notes: z.array(
    z.object({
      ...range,
      chapterIndex: z.int().positive().nullable(),
      definitionLocation: readerDefinitionLocationSchema.nullish().catch(null),
      path: z.string(),
      fragment: z.string().nullable(),
      text: z.string(),
      kind: z.enum(["footnote", "endnote"]),
    }),
  ),
  images: z.array(
    z.object({
      order: index,
      occurrence: index,
      alt: z.string(),
      reference: index.nullable(),
      semantic: z.enum(["glyph", "formula", "ornament", "illustration", "note-marker"]).optional(),
    }),
  ),
  endnotes: z.array(index),
  indexEntries: z
    .array(
      z.object({
        ...range,
        term: z.string().min(1),
        text: z.string(),
        parent: index.optional(),
        pages: z.array(indexMark),
        seeAlso: z.array(z.string()),
      }),
    )
    .default([]),
  indexTargets: z
    .array(
      z.object({
        ...range,
        fragment: z.string().nullable(),
        printedPageLabel: z.string().optional(),
        entry: index.optional(),
      }),
    )
    .default([]),
  indexLinks: z.array(indexMark).default([]),
});
type Stage = z.infer<typeof staging>;
type Note = Stage["notes"][number];
type Point = z.infer<typeof point>;
type Image = Stage["images"][number];

function role(image: Image) {
  return image.semantic ?? (image.reference === null ? "illustration" : "note-marker");
}

const presentation = {
  glyph: { semantic: "glyph", action: "none", placement: "inline" },
  "note-marker": { semantic: "note-marker", action: "annotation", placement: "inline" },
  formula: { semantic: "formula", action: "zoom", placement: "inline" },
  ornament: { semantic: "ornament", action: "none", placement: "inline" },
  illustration: { semantic: "illustration", action: "zoom", placement: "block" },
} as const;

// Legacy v1 offsets count non-whitespace UTF-16 units. Map only requested
// positions, never the boundary after the last unit to the next paragraph.
function locations(html: string, stage: Stage, media: SnapshotMedia[]) {
  const points = new Map<number, Point>();
  const images = new Map<number, Point & { occurrence: number; slot: SnapshotMedia }>();
  const paragraphs: string[] = [];
  const wanted = stage.references
    .filter((r) => r.sourceLocation === undefined)
    .map((r) => r.startUtf16);
  for (const note of stage.notes) {
    if (
      note.chapterIndex === stage.chapterIndex &&
      note.definitionLocation === undefined &&
      note.endUtf16 > note.startUtf16
    ) {
      wanted.push(note.startUtf16, note.endUtf16 - 1);
    }
  }
  for (const entry of stage.indexEntries) {
    wanted.push(entry.startUtf16, entry.endUtf16 - 1);
    for (const page of entry.pages) wanted.push(page.startUtf16);
  }
  for (const link of stage.indexLinks) wanted.push(link.startUtf16);
  for (const target of stage.indexTargets) {
    wanted.push(target.startUtf16);
    if (target.endUtf16 > target.startUtf16) wanted.push(target.endUtf16 - 1);
  }
  wanted.sort((a, b) => a - b);

  // Match reader.rs plain(): nested list items and quotes count only once.
  const block = /^<(\/?)(?:p|blockquote|li|h2|h3|h5|pre)\b/iu;
  let depth = 0,
    compact = 0,
    next = 0,
    image = 0;
  let paragraph = "";
  for (const match of html.matchAll(/<[^>]*>|[^<]+/gu)) {
    const token = match[0];
    if (token.startsWith("<")) {
      const tag = block.exec(token);
      if (tag) {
        if (!tag[1]) {
          if (depth++ === 0) paragraph = "";
        } else if (depth && --depth === 0) {
          paragraphs.push(paragraph);
          paragraph = "";
        }
      } else if (/^<img\b/iu.test(token)) {
        // Source order can have gaps after conversion. DOM occurrences cannot.
        const slot = media[image];
        if (slot)
          images.set(slot.order, {
            slot,
            occurrence: image,
            paragraphIndex: paragraphs.length,
            offsetUtf16: paragraph.length,
          });
        image++;
      }
      continue;
    }
    const text = decodeHtmlEntities(token);
    if (next < wanted.length) {
      for (const run of text.matchAll(/\S+/gu)) {
        const end = compact + run[0].length;
        while (next < wanted.length && wanted[next]! < end) {
          const at = wanted[next++]!;
          if (depth)
            points.set(at, {
              paragraphIndex: paragraphs.length,
              offsetUtf16: paragraph.length + run.index + at - compact,
            });
        }
        compact = end;
      }
    }
    if (depth) paragraph += text;
  }
  return { points, images, paragraphs };
}

// Before definitionLocation, only a definition still present verbatim in the
// published text can be recovered. The exclusive end belongs to its last unit.
function legacyLocation(
  note: Note,
  loc: ReturnType<typeof locations>,
): ReaderDefinitionLocation | undefined {
  if (note.chapterIndex === null || note.endUtf16 <= note.startUtf16) return;
  const start = loc.points.get(note.startUtf16);
  const last = loc.points.get(note.endUtf16 - 1);
  if (!start || !last) return;
  const endUtf16 = last.offsetUtf16 + 1;
  const parts = loc.paragraphs.slice(start.paragraphIndex, last.paragraphIndex + 1);
  parts[parts.length - 1] = parts.at(-1)!.slice(0, endUtf16);
  parts[0] = parts[0]!.slice(start.offsetUtf16);
  if (parts.join("").replace(/\s+/gu, "") !== note.text.replace(/\s+/gu, "")) return;
  return {
    ...destination(note.chapterIndex),
    startParagraphIndex: start.paragraphIndex,
    startUtf16: start.offsetUtf16,
    endParagraphIndex: last.paragraphIndex,
    endUtf16,
  };
}

const destination = (index: number) => ({
  chapterIndex: index - 1,
  chapterKey: "chapter-" + index,
});
type Chapter = { index: number; html: string; title?: string; semantics?: unknown };

type ChapterLocations = ReturnType<typeof locations>;
type IndexEntry = ReadingChapterSemanticsV3["indexEntries"][number];
type Mark = z.infer<typeof indexMark>;

// Empty pagebreaks name the following text. A real fragment can cover a
// longer passage. In both cases only published, paragraph-relative positions
// leave staging, and the dialog receives the entire passage.
function indexSource(
  chapter: number,
  loc: ChapterLocations,
  span: { startUtf16: number; endUtf16: number },
  source?: string,
  original?: string,
) {
  const start = loc.points.get(span.startUtf16);
  if (!start) return;
  const end =
    span.endUtf16 > span.startUtf16
      ? loc.points.get(span.endUtf16 - 1)
      : { ...start, offsetUtf16: loc.paragraphs[start.paragraphIndex]!.length - 1 };
  if (!end) return;
  const parts = loc.paragraphs.slice(start.paragraphIndex, end.paragraphIndex + 1);
  const endUtf16 = end.offsetUtf16 + 1;
  parts[parts.length - 1] = parts.at(-1)!.slice(0, endUtf16);
  parts[0] = parts[0]!.slice(start.offsetUtf16);
  const body = original ?? parts.join("\n");
  if (!body.trim()) return;
  const definitionLocation = {
    ...destination(chapter),
    startParagraphIndex: start.paragraphIndex,
    startUtf16: start.offsetUtf16,
    endParagraphIndex: end.paragraphIndex,
    endUtf16,
  };
  return {
    definitionLocation,
    target: {
      type: "text" as const,
      ...destination(chapter),
      paragraphIndex: start.paragraphIndex,
      startUtf16: start.offsetUtf16,
      ...(start.paragraphIndex === end.paragraphIndex && { endUtf16 }),
    },
    body,
    source,
    hasHeimu: body.includes("[黑幕]"),
  };
}
type IndexSource = NonNullable<ReturnType<typeof indexSource>>;

function stagedIndex(
  entries: ReadonlyMap<number, { stage: Stage; loc: ChapterLocations }>,
  titles: ReadonlyMap<number, string | undefined>,
) {
  const fragments = new Map<string, IndexSource[]>();
  const labels = new Map<string, IndexSource[]>();
  const normalized = (label: string) =>
    label
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/^(?:第|pp?\.)\s*|\s*[页頁]$/gu, "");
  const key = (path: string, fragment: string) => path + "\0" + fragment;
  function add(map: Map<string, IndexSource[]>, name: string, source: IndexSource) {
    const list = map.get(name) ?? [];
    list.push(source);
    map.set(name, list);
  }
  for (const [chapter, { stage, loc }] of entries) {
    for (const target of stage.indexTargets) {
      const row = target.entry === undefined ? undefined : stage.indexEntries[target.entry];
      const source = indexSource(chapter, loc, row ?? target, titles.get(chapter), row?.text);
      if (!source) continue;
      if (stage.path && target.fragment) add(fragments, key(stage.path, target.fragment), source);
      if (target.printedPageLabel) add(labels, normalized(target.printedPageLabel), source);
    }
  }

  return (chapter: number, data: ReadingChapterSemanticsV3) => {
    const { stage, loc } = entries.get(chapter)!;
    if (!stage.indexEntries.length && !stage.indexLinks.length) return;
    const rows: IndexEntry[] = [];
    const prefix = "index-" + chapter + "-";
    function sourcesFor(mark: Mark) {
      if (mark.target === undefined) return labels.get(normalized(mark.label));
      if (mark.target?.fragment) return fragments.get(key(mark.target.path, mark.target.fragment));
    }

    function annotate(
      id: string,
      mark: Mark,
      original: string,
      kind: "term" | "locator" | "page",
      term?: IndexSource,
    ) {
      const { label, startUtf16 } = mark;
      const at = loc.points.get(startUtf16);
      const sources = kind === "term" && !mark.termLink ? term && [term] : sourcesFor(mark);
      const one = sources?.length === 1 ? sources[0] : undefined;
      const printed = kind === "term" ? {} : { printedPageLabel: label };
      const preview = one
        ? {
            previewKind: "definition" as const,
            target: one.target,
            definitionLocation: one.definitionLocation,
            hasHeimu: one.hasHeimu,
          }
        : sources?.length
          ? {
              previewKind: "candidates" as const,
              candidates: sources.map((source, i): ReaderInlineTargetCandidate => ({
                ...source,
                ...printed,
                id: id + "-" + i,
                label,
                previewKind: "definition",
              })),
            }
          : { previewKind: "unavailable" as const, missingReason: "target_missing" as const };
      const page = { ...preview, definitionId: id, printedPageLabel: label };
      const anchor = at && {
        type: "text" as const,
        label,
        startUtf16: at.offsetUtf16,
        endUtf16: at.offsetUtf16 + label.length,
      };
      const sourceRange = anchor && { startUtf16: anchor.startUtf16, endUtf16: anchor.endUtf16 };
      const body = one?.body ?? original;
      const common = {
        ...preview,
        ...printed,
        kind: "index" as const,
        sourceRange,
        source: one?.source,
        hasHeimu: body.includes("[黑幕]"),
        ...(one && { completeness: "complete" as const }),
      };
      data.annotationBodies[id] = { ...common, id, body };
      if (at && anchor && isValidReaderInlineAnchor(loc.paragraphs[at.paragraphIndex]!, anchor)) {
        data.inlineRefs.push({
          ...common,
          id: "ref-" + id,
          definitionId: id,
          paragraphIndex: at.paragraphIndex,
          anchor,
          channel: "annotation",
          presentation: kind === "term" ? "term" : "marker",
          originalKind: kind === "page" ? "page_reference" : "index_reference",
        });
      }
      return page;
    }
    for (const [i, entry] of stage.indexEntries.entries()) {
      const id = prefix + i;
      const source = indexSource(chapter, loc, entry, titles.get(chapter), entry.text);
      const { term, text, startUtf16, seeAlso } = entry;
      annotate(id, { startUtf16, label: term }, text, "term", source);
      const row: IndexEntry = {
        id,
        term,
        paragraphIndex: source?.target.paragraphIndex,
        hasHeimu: text.includes("[黑幕]"),
        pages: entry.pages.map((page, n) => annotate(id + "-page-" + n, page, text, "locator")),
        ...(seeAlso.length && { seeAlso }),
      };
      const parent = entry.parent === undefined ? undefined : rows[entry.parent];
      if (parent) (parent.subentries ??= []).push(row);
      else data.indexEntries.push(row);
      rows.push(row);
    }
    for (const [i, mark] of stage.indexLinks.entries())
      annotate(prefix + "link-" + i, mark, mark.label, mark.termLink ? "term" : "page");
    const start = (a: ReaderInlineAnchor) =>
      a.type === "text" ? a.startUtf16 : (a.offsetUtf16 ?? 0);
    data.inlineRefs.sort(
      (a, b) => a.paragraphIndex - b.paragraphIndex || start(a.anchor) - start(b.anchor),
    );
  };
}

/** Build backlinks only from the splitter's explicit matches. No guessing from
 * printed labels, and no archive paths or private reader data in the result. */
export function stagedAnnotations(
  chapters: readonly Chapter[],
  media: ReadonlyMap<number, SnapshotMedia[]>,
) {
  const titles = new Map(chapters.map((c) => [c.index, c.title]));
  const back = new Map<string, ReaderAnnotationBacklink[]>();
  const ids = new Map<string, string>();
  const definitions = new Map<string, ReaderDefinitionLocation>();
  const entries = new Map<
    number,
    {
      stage: Stage;
      refs: (ReaderAnnotationBacklink | undefined)[];
      loc: ChapterLocations;
    }
  >();
  function definitionId(n: Note) {
    const key = JSON.stringify([n.chapterIndex, n.path, n.fragment, n.startUtf16, n.endUtf16]);
    if (!ids.has(key)) ids.set(key, "note-" + ids.size);
    return ids.get(key)!;
  }
  for (const chapter of chapters) {
    if (!chapter.semantics) continue;
    const parsed = staging.safeParse(chapter.semantics);
    if (!parsed.success || parsed.data.chapterIndex !== chapter.index) continue;
    const stage = parsed.data;
    if (
      stage.references.some((r) => r.candidates.some((i) => !stage.notes[i])) ||
      stage.images.some((i) => i.reference !== null && !stage.references[i.reference]) ||
      stage.endnotes.some((i) => stage.notes[i]?.chapterIndex !== chapter.index)
    )
      continue;
    const loc = locations(chapter.html, stage, media.get(chapter.index) ?? []);
    for (const note of stage.notes) {
      if (note.chapterIndex === null || !titles.has(note.chapterIndex)) continue;
      // Definitions may have been removed from sanitized HTML. Prefer the
      // splitter's original range, including a nonzero start after a printed label.
      const location =
        note.definitionLocation === undefined && note.chapterIndex === chapter.index
          ? legacyLocation(note, loc)
          : note.definitionLocation;
      if (
        location &&
        location.chapterIndex === note.chapterIndex - 1 &&
        location.chapterKey === destination(note.chapterIndex).chapterKey
      ) {
        definitions.set(definitionId(note), location);
      }
    }

    const icons = new Map<number, Image>();
    for (const image of stage.images) {
      if (
        role(image) === "note-marker" &&
        image.reference !== null &&
        loc.images.has(image.order) &&
        !icons.has(image.reference)
      ) {
        icons.set(image.reference, image);
      }
    }
    const refs = stage.references.map((ref, i): ReaderAnnotationBacklink | undefined => {
      const icon = icons.get(i);
      const image = icon && loc.images.get(icon.order);
      const source =
        image ??
        (ref.sourceLocation === undefined ? loc.points.get(ref.startUtf16) : ref.sourceLocation);
      if (!source || ref.endUtf16 < ref.startUtf16) return;
      const { paragraphIndex, offsetUtf16 } = source;
      const label = ref.label;
      const anchor: ReaderInlineAnchor = image
        ? { type: "image", occurrence: image.occurrence, offsetUtf16, label }
        : label && ref.endUtf16 > ref.startUtf16
          ? { type: "text", startUtf16: offsetUtf16, endUtf16: offsetUtf16 + label.length, label }
          : { type: "point", offsetUtf16, label };
      const paragraph = loc.paragraphs[paragraphIndex];
      if (!image && (paragraph === undefined || !isValidReaderInlineAnchor(paragraph, anchor)))
        return;
      const link = {
        ...destination(chapter.index),
        refId: "ref-" + chapter.index + "-" + i,
        paragraphIndex,
        anchor,
      };
      if (ref.candidates.length === 1) {
        const key = definitionId(stage.notes[ref.candidates[0]!]!);
        const list = back.get(key) ?? [];
        list.push(link);
        back.set(key, list);
      }
      return link;
    });
    entries.set(chapter.index, { stage, refs, loc });
  }
  const projectIndex = stagedIndex(entries, titles);

  function destinationFor(note: Note) {
    const id = definitionId(note);
    if (note.chapterIndex === null)
      return { target: { type: "auxiliary" as const, documentKey: id } };
    const definitionLocation = definitions.get(id);
    if (!definitionLocation) return;
    const { startParagraphIndex, endParagraphIndex, startUtf16, endUtf16 } = definitionLocation;
    return {
      definitionLocation,
      target: {
        type: "text" as const,
        ...destination(note.chapterIndex),
        paragraphIndex: startParagraphIndex,
        startUtf16,
        ...(startParagraphIndex === endParagraphIndex && { endUtf16 }),
      },
    };
  }

  return (index: number, data: ReadingChapterSemanticsV3) => {
    const item = entries.get(index);
    if (!item) return null;
    const {
      stage,
      refs,
      loc: { images },
    } = item;
    data.imageOccurrences = [];
    for (const image of stage.images) {
      const position = images.get(image.order);
      if (!position) continue;
      const { slot, ...at } = position;
      const ref = image.reference === null ? undefined : refs[image.reference];
      const appearance = presentation[role(image)];
      const common = {
        ...at,
        alt: image.alt,
        mediaRef: slot.mediaRef,
        width: slot.width,
        height: slot.height,
        classifierVersion: READER_CLASSIFIER_VERSION,
      } as const;
      data.imageOccurrences.push(
        appearance.semantic === "note-marker" &&
          ref?.anchor.type === "image" &&
          ref.anchor.occurrence === at.occurrence
          ? { ...common, ...appearance, targetRefId: ref.refId }
          : { ...common, ...appearance },
      );
    }

    const source = (note: Note) =>
      note.chapterIndex === null ? undefined : titles.get(note.chapterIndex);
    const missing = { missingReason: "target_missing" } as const;
    const bodies = new Set(stage.endnotes);
    for (const [i, ref] of stage.references.entries()) {
      const link = refs[i];
      if (!link || ref.candidates.length === 1) {
        for (const key of ref.candidates) bodies.add(key);
      }
      // A reference needs a real anchor. Keep its definition even if the
      // marker was stripped, and never manufacture a paragraph-zero link.
      if (!link) continue;
      const { refId, anchor, paragraphIndex } = link;
      const matches = ref.candidates.map((n) => stage.notes[n]!);
      const one = matches.length === 1 ? matches[0] : undefined;
      const id = one ? definitionId(one) : refId;
      const candidates = one
        ? []
        : matches.flatMap((note) => {
            const dest = destinationFor(note);
            if (!dest) return [];
            return [
              {
                ...dest,
                id: definitionId(note),
                label: ref.label,
                body: note.text,
                previewKind: "definition" as const,
                source: source(note),
                hasHeimu: note.text.includes("[黑幕]"),
              },
            ];
          });
      // A candidate needs a destination. Never turn a partial set into a
      // single winner or discard the unlocatable definitions.
      if (!one && candidates.length !== matches.length) {
        for (const key of ref.candidates) bodies.add(key);
      }
      const preview = one
        ? { previewKind: "definition" as const, ...(destinationFor(one) ?? missing) }
        : candidates.length && candidates.length === matches.length
          ? { previewKind: "candidates" as const, candidates }
          : {
              previewKind: "unavailable" as const,
              ...(matches.length ? missing : { missingReason: "definition_missing" as const }),
            };
      data.inlineRefs.push({
        ...preview,
        id: refId,
        anchor,
        paragraphIndex,
        definitionId: id,
        channel: "annotation",
        kind: one?.kind ?? "footnote",
        presentation: anchor.type === "image" ? "icon" : "marker",
      });
      if (!one) data.annotationBodies[id] = { id, body: "", ...preview };
    }
    for (const key of bodies) {
      const note = stage.notes[key]!;
      const id = definitionId(note);
      const backlinks = back.get(id);
      data.annotationBodies[id] = {
        id,
        kind: note.kind,
        body: note.text,
        source: source(note),
        ...(backlinks
          ? (destinationFor(note) ?? missing)
          : { ...missing, definitionLocation: definitions.get(id) }),
        previewKind: "definition",
        backlinks,
        hasHeimu: note.text.includes("[黑幕]"),
      };
    }
    projectIndex(index, data);
    return data;
  };
}
