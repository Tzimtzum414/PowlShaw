import type {
  ReaderAnnotationBacklink,
  ReaderAnnotationBody,
  ReaderAnnotationRef,
  ReaderDefinitionLocation,
  ReaderDefinitionMetadata,
} from "@powlshaw/contracts";
import type { ReaderChapter, ReaderParagraph } from "../ports/types";
import { isUtf16Boundary } from "./definitionRanges";
import { noteMarkerNumber } from "./noteMarkerLexicon";
import { mergeNoteBacklinks, sameNoteRange } from "./noteResolution";

/** The part of one physical file in a logical chapter. End is exclusive, default offset is 0. */
export interface ChapterEndnoteWindow {
  readonly logicalNodeId: string;
  readonly chapter: ReaderChapter;
  readonly startParagraphIndex?: number;
  readonly startUtf16?: number;
  readonly endParagraphIndex?: number;
  readonly endUtf16?: number;
}

export interface ChapterEndnoteOptions {
  readonly logicalNodeId?: string;
  /** Native ownership follows the nearest heading, including nested sections. */
  readonly sectionIds?: ReadonlySet<string>;
  readonly windows?: readonly ChapterEndnoteWindow[];
  /** Confirmed definitions from the lightweight index may live outside the open files. */
  readonly endnotes?: readonly ReaderAnnotationBody[];
}

export type ChapterEndnote = ReaderAnnotationBody & {
  readonly chapterKey: string;
  readonly resolution: "confirmed";
  readonly backlinks: readonly ReaderAnnotationBacklink[];
  readonly label?: string;
};

type Window = ChapterEndnoteWindow & { lines: Map<number, ReaderParagraph> };

function validEdge(lines: Window["lines"], index?: number, offset = 0) {
  if (index === undefined) return offset === 0;
  if (!Number.isSafeInteger(index) || index < 0) return false;
  const line = lines.get(index);
  return line ? isUtf16Boundary(line.text, offset) : offset === 0 && lines.has(index - 1);
}

function sourceWindows(chapter: ReaderChapter, options: ChapterEndnoteOptions) {
  const windows = new Map<string, Window>();
  const { logicalNodeId } = options;
  const selected: readonly ChapterEndnoteWindow[] =
    logicalNodeId !== undefined && options.windows
      ? options.windows.filter((item) => item.logicalNodeId === logicalNodeId)
      : [{ chapter, logicalNodeId: logicalNodeId ?? "" }];
  for (const item of selected) {
    const { chapter: file, startParagraphIndex: start, endParagraphIndex: end } = item;
    if (
      file.deferred ||
      file.windowInvalidated?.aborted ||
      file.semanticGeneration !== chapter.semanticGeneration ||
      windows.has(file.key) ||
      !file.key.trim() ||
      !Number.isSafeInteger(file.index) ||
      file.index < 0
    )
      return;
    const lines = new Map(file.paragraphs.map((line) => [line.index, line]));
    if (
      lines.size !== file.paragraphs.length ||
      !validEdge(lines, start, item.startUtf16) ||
      !validEdge(lines, end, item.endUtf16) ||
      (start !== undefined &&
        end !== undefined &&
        (start > end || (start === end && (item.startUtf16 ?? 0) >= (item.endUtf16 ?? 0))))
    )
      return;
    windows.set(file.key, { ...item, lines });
  }
  if (windows.get(chapter.key)?.chapter.index === chapter.index) return windows;
}

function contains(window: Window, index: number, from: number, to: number) {
  const line = window.lines.get(index);
  if (!line || !isUtf16Boundary(line.text, from) || !isUtf16Boundary(line.text, to) || to < from)
    return false;
  const { startParagraphIndex: start, endParagraphIndex: end } = window;
  return (
    (start === undefined ||
      index > start ||
      (index === start && from >= (window.startUtf16 ?? 0))) &&
    (end === undefined ||
      index < end ||
      (index === end && from < (window.endUtf16 ?? 0) && to <= (window.endUtf16 ?? 0)))
  );
}

function localDefinition(windows: Map<string, Window>, location: ReaderDefinitionLocation) {
  const window = windows.get(location.chapterKey);
  if (!window || window.chapter.index !== location.chapterIndex) return false;
  const {
    startParagraphIndex: start,
    startUtf16: from,
    endParagraphIndex: end,
    endUtf16: to,
  } = location;
  if (start === end) return contains(window, start, from, to);
  return (
    start < end &&
    contains(window, start, from, from) &&
    ((end === window.endParagraphIndex && to === (window.endUtf16 ?? 0)) ||
      contains(window, end, to, to))
  );
}

function linkOffset({ anchor }: ReaderAnnotationBacklink) {
  return anchor.type === "text" ? anchor.startUtf16 : anchor.offsetUtf16;
}

function localLink(windows: Map<string, Window>, link: ReaderAnnotationBacklink) {
  const window = windows.get(link.chapterKey);
  const line = window?.lines.get(link.paragraphIndex);
  if (
    !window ||
    !line ||
    line.hasHeimu ||
    !link.refId.trim() ||
    link.chapterIndex !== window.chapter.index ||
    (link.semanticGeneration !== undefined &&
      link.semanticGeneration !== window.chapter.semanticGeneration)
  )
    return false;
  const { anchor, paragraphIndex } = link;
  const from = linkOffset(link);
  if (from === undefined) {
    // An image without an offset cannot be assigned to either side of a split paragraph.
    return (
      contains(window, paragraphIndex, 0, line.text.length) &&
      window.endParagraphIndex !== paragraphIndex
    );
  }
  return contains(window, paragraphIndex, from, anchor.type === "text" ? anchor.endUtf16 : from);
}

function compareLinks(a: ReaderAnnotationBacklink, b: ReaderAnnotationBacklink) {
  return (
    a.chapterIndex - b.chapterIndex ||
    a.paragraphIndex - b.paragraphIndex ||
    (linkOffset(a) ?? 0) - (linkOffset(b) ?? 0)
  );
}

function withoutLabels(body: ReaderAnnotationBody & { readonly label?: string }) {
  // A host may have attached a row number to an older entry. Never reuse it as a marker.
  const copy = { ...body };
  delete copy.label;
  delete copy.trustedMarker;
  return copy;
}

interface Citation {
  link: ReaderAnnotationBacklink;
  ref: ReaderAnnotationRef;
}

/** Membership comes from the owner or an exact source coordinate, never from the printed number. */
export function collectChapterEndnotes(
  chapter: ReaderChapter,
  options: ChapterEndnoteOptions = {},
): ChapterEndnote[] {
  const { logicalNodeId } = options;
  if (
    (logicalNodeId !== undefined && !logicalNodeId.trim()) ||
    (options.windows && logicalNodeId === undefined) ||
    chapter.deferred ||
    chapter.windowInvalidated?.aborted
  )
    return [];
  const windows = sourceWindows(chapter, options);
  if (!windows) return [];
  const generation = chapter.semanticGeneration;
  const needsNode = logicalNodeId !== undefined && !options.windows;
  const indexed = new Set(options.endnotes);
  const ownsNode = (id?: string) =>
    logicalNodeId !== undefined &&
    id !== undefined &&
    (id === logicalNodeId || options.sectionIds?.has(id) === true);
  const eligible = (note: ReaderDefinitionMetadata, fromIndex = false) =>
    (note.resolution === undefined || note.resolution === "confirmed") &&
    (note.ownerNodeId === undefined || logicalNodeId === undefined || ownsNode(note.ownerNodeId)) &&
    (note.ownerChapterKey === undefined ||
      windows.has(note.ownerChapterKey) ||
      (fromIndex && ownsNode(note.ownerNodeId)));

  const citations = new Map<string, Citation[]>();
  const physicalIds = new Set(chapter.endnoteIds);
  const seenRefs = new Set<string>();
  const bodies: ReaderAnnotationBody[] = [];
  for (const { chapter: file } of windows.values()) {
    for (const [id, body] of Object.entries(file.annotationBodies ?? {})) {
      if (body.id === id) bodies.push(body);
    }
    for (const line of file.paragraphs) {
      for (const ref of line.inlineRefs ?? []) {
        if (ref.channel !== "annotation") continue;
        // A rejected source reference must not re-enter via a cached backlink.
        seenRefs.add(JSON.stringify([file.key, file.index, ref.id]));
        if (
          !eligible(ref) ||
          ref.hasHeimu ||
          ref.candidates?.length ||
          ref.previewKind === "unavailable" ||
          ref.previewKind === "candidates" ||
          ref.completeness === "missing" ||
          ref.missingReason ||
          (ref.generation !== undefined && ref.generation !== generation) ||
          (ref.semanticGeneration !== undefined && ref.semanticGeneration !== generation)
        )
          continue;
        const link: ReaderAnnotationBacklink = {
          refId: ref.id,
          chapterKey: file.key,
          chapterIndex: file.index,
          paragraphIndex: line.index,
          anchor: ref.anchor,
          ...(generation !== undefined && { semanticGeneration: generation }),
        };
        if (!localLink(windows, link)) continue;
        const list = citations.get(ref.definitionId) ?? [];
        list.push({ link, ref });
        citations.set(ref.definitionId, list);
      }
    }
  }
  for (const note of indexed) bodies.push(note);

  const result = new Map<string, ChapterEndnote>();
  const conflicts = new Set<string>();
  for (const body of bodies) {
    const { id } = body;
    if (
      !id.trim() ||
      !eligible(body, indexed.has(body)) ||
      body.candidates?.length ||
      body.previewKind === "candidates" ||
      body.previewKind === "unavailable" ||
      body.missingReason ||
      body.completeness === "missing" ||
      (body.semanticGeneration !== undefined && body.semanticGeneration !== generation)
    )
      continue;
    const refs = citations.get(id) ?? [];
    if (
      body.kind !== "endnote" &&
      body.kind !== "footnote" &&
      (body.kind !== undefined ||
        !refs.some(({ ref }) => ref.kind === "endnote" || ref.kind === "footnote"))
    )
      continue;

    const nodeOwned = ownsNode(body.ownerNodeId);
    let ownerKnown =
      nodeOwned ||
      (logicalNodeId === undefined && (body.ownerChapterKey !== undefined || physicalIds.has(id)));
    const links: ReaderAnnotationBacklink[] = [];
    const markers = new Set<string>();
    if (body.trustedMarker?.trim()) markers.add(body.trustedMarker.trim());
    let location = body.definitionLocation;
    for (const { ref, link } of refs) {
      if (needsNode && !nodeOwned && !ownsNode(ref.ownerNodeId)) continue;
      if (ref.definitionLocation) {
        if (location && !sameNoteRange(location, ref.definitionLocation)) conflicts.add(id);
        location = ref.definitionLocation;
      }
      if (logicalNodeId !== undefined ? ownsNode(ref.ownerNodeId) : ref.ownerChapterKey)
        ownerKnown = true;
      if (ref.trustedMarker?.trim()) markers.add(ref.trustedMarker.trim());
      links.push(link);
    }
    if (!needsNode || nodeOwned) {
      for (const link of body.backlinks ?? []) {
        const key = JSON.stringify([link.chapterKey, link.chapterIndex, link.refId]);
        if (!seenRefs.has(key) && localLink(windows, link)) links.push(link);
      }
    }
    // Definitions in a separate notes file need an explicit owner. An unscoped dictionary
    // entry, or a backlink from another section of this file, cannot establish membership.
    if (!ownerKnown) {
      if (location && !localDefinition(windows, location)) continue;
      const ranges = body.definitionRanges ?? [];
      if (ranges.some((range) => !localDefinition(windows, range))) continue;
      if (!links.length && ((!location && !ranges.length) || needsNode || body.backlinks?.length))
        continue;
    }
    // An older body needs a direct, unique definition binding. A cached backlink alone
    // cannot upgrade an unresolved body to confirmed.
    if (
      body.resolution === undefined &&
      (body.semanticVersion === 4 || !links.length || !refs.length)
    )
      continue;

    const prior = result.get(id);
    if (prior) {
      if (
        prior.body !== body.body ||
        (prior.definitionLocation && location && !sameNoteRange(prior.definitionLocation, location))
      )
        conflicts.add(id);
      location ??= prior.definitionLocation;
      if (prior.label) markers.add(prior.label);
    }
    const marker = markers.size === 1 ? [...markers][0] : undefined;
    result.set(id, {
      ...withoutLabels(body),
      resolution: "confirmed",
      chapterKey: chapter.key,
      backlinks: mergeNoteBacklinks(generation, prior?.backlinks, links).sort(compareLinks),
      ...(location && { definitionLocation: location }),
      ...(marker && { trustedMarker: marker, label: marker }),
    });
  }
  const notes = [...result.values()].filter((note) => !conflicts.has(note.id));
  const numbers = new Map(notes.map((note) => [note.id, noteMarkerNumber(null, note.label)]));
  if (notes.every((note) => numbers.get(note.id) !== null)) {
    return notes.sort((a, b) => numbers.get(a.id)! - numbers.get(b.id)!);
  }
  return notes.sort((a, b) => {
    const left = a.backlinks[0];
    const right = b.backlinks[0];
    if (left && right) return compareLinks(left, right);
    if (left || right) return left ? -1 : 1;
    const x = a.definitionLocation;
    const y = b.definitionLocation;
    if (!x || !y) return Number(!x) - Number(!y);
    return (
      x.chapterIndex - y.chapterIndex ||
      x.startParagraphIndex - y.startParagraphIndex ||
      x.startUtf16 - y.startUtf16
    );
  });
}

/** Synthetic book fragments exercise the same source and ownership filters as the reader. */
export function checkChapterEndnotes(): Readonly<Record<string, boolean>> {
  const note: ReaderAnnotationBody = {
    id: "n",
    kind: "endnote",
    body: "注文",
    resolution: "confirmed",
    semanticGeneration: 2,
    trustedMarker: "[2]",
  };
  function ref(id: string, definitionId: string, offsetUtf16: number): ReaderAnnotationRef {
    return {
      channel: "annotation",
      kind: "endnote",
      id,
      definitionId,
      anchor: { type: "point", offsetUtf16, label: "" },
    };
  }
  const chapter: ReaderChapter = {
    index: 0,
    key: "a",
    html: "",
    title: "甲",
    wordCount: 3,
    semanticGeneration: 2,
    paragraphs: [
      {
        index: 0,
        id: "p",
        text: "甲乙丙",
        inlineRefs: [ref("r1", "n", 0), ref("r2", "n", 1), ref("r3", "other", 2)],
      },
    ],
    annotationBodies: {
      n: note,
      other: { ...note, id: "other", trustedMarker: "[1]" },
      foreign: { ...note, id: "foreign", ownerChapterKey: "b" },
      ambiguous: { ...note, id: "ambiguous", ownerChapterKey: "a", resolution: "ambiguous" },
      missing: { ...note, id: "missing", ownerChapterKey: "a", resolution: "unavailable" },
    },
  };
  const next: ReaderChapter = {
    ...chapter,
    key: "b",
    index: 1,
    paragraphs: [{ index: 0, id: "q", text: "丁", inlineRefs: [ref("r4", "n", 0)] }],
    annotationBodies: { n: note },
  };
  const physical = collectChapterEndnotes(chapter);
  const windows: ChapterEndnoteWindow[] = [
    { chapter, logicalNodeId: "first", endParagraphIndex: 0, endUtf16: 2 },
    { chapter, logicalNodeId: "second", startParagraphIndex: 0, startUtf16: 2 },
    { chapter: next, logicalNodeId: "second" },
  ];
  const first = collectChapterEndnotes(chapter, { windows, logicalNodeId: "first" });
  const second = collectChapterEndnotes(chapter, { windows, logicalNodeId: "second" });
  const unnumbered = collectChapterEndnotes({
    ...chapter,
    annotationBodies: { n: { id: "n", kind: "endnote", resolution: "confirmed", body: "注文" } },
  });
  const indexed = collectChapterEndnotes(chapter, {
    logicalNodeId: "first",
    endnotes: [
      { ...note, id: "one", ownerNodeId: "first" },
      { ...note, id: "two", ownerNodeId: "second" },
    ],
  });
  return {
    onlyConfirmed:
      physical.length === 2 && physical.every((item) => item.resolution === "confirmed"),
    markerOrder: physical[0]?.id === "other" && physical[1]?.id === "n",
    merged: physical[1]?.backlinks.length === 2,
    sameNumberOtherChapter: !physical.some((item) => item.id === "foreign"),
    splitFile: first.length === 1 && first[0]?.id === "n" && first[0].backlinks.length === 2,
    acrossFiles:
      second.length === 2 &&
      second[1]?.backlinks.length === 1 &&
      second[1].backlinks[0]?.chapterKey === "b",
    ownerIndex: indexed.length === 1 && indexed[0]?.id === "one",
    rangeOnly:
      collectChapterEndnotes({
        ...chapter,
        annotationBodies: {
          local: {
            ...note,
            id: "local",
            semanticVersion: 4,
            definitionRanges: [
              {
                chapterKey: "a",
                chapterIndex: 0,
                startParagraphIndex: 0,
                startUtf16: 0,
                endParagraphIndex: 0,
                endUtf16: 1,
                evidence: "explicit_container",
                hideEligible: false,
              },
            ],
          },
        },
      })[0]?.id === "local",
    unnumbered: unnumbered.length === 1 && unnumbered[0]?.label === undefined,
    none: !collectChapterEndnotes({ ...chapter, annotationBodies: {} }).length,
  };
}
