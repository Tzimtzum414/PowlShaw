"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useRouter } from "next/navigation";
import {
  isGraphemeBoundary,
  isValidReaderInlineAnchor,
  projectReadingChapter,
  type ReadingChapterProjectionDto,
  type ReadingImageProjectionDto,
  type ReadingNoteReferenceDto,
  type ReadingOriginalNoteDto,
  type ReadingWorkbenchDto,
  type ReaderAnnotationBody,
  type ReaderInlineTargetCandidate,
} from "@powlshaw/contracts";
import { collectProseParagraphs } from "@/lib/ui/bubble-anchors";
import type { ReadingAnnotation } from "./ReadingAnnotationModal";
import type { ReadingEndnote, ReadingEndnoteReference } from "./ReadingEndnotes";
import { readingNoteCopy } from "./readingNoteCopy";
import styles from "./reading-notes.module.css";

type Chapter = ReadingWorkbenchDto["currentChapter"];
type Trigger = {
  note: ReadingOriginalNoteDto;
  ref?: ReadingNoteReferenceDto;
  element: HTMLElement;
};
type Undo = (() => void)[];

function hidden(content: ReaderAnnotationBody | ReaderInlineTargetCandidate | null) {
  return content?.hasHeimu || content?.paragraphs?.some((p) => p.hasHeimu);
}

function noteText(content: ReaderAnnotationBody | ReaderInlineTargetCandidate | null) {
  if (!content || hidden(content)) return null;
  const paragraphs = content.paragraphs?.map((p) => p.text).join("\n");
  const runs = content.runs?.map((run) => (run.type === "break" ? "\n" : run.text)).join("");
  return paragraphs?.trim() ? paragraphs : content.body?.trim() ? content.body : runs || null;
}

function choices(note: ReadingOriginalNoteDto) {
  if (note.status !== "candidates") return [];
  return note.candidates
    .filter((item) => !hidden(item))
    .map((item) => ({
      id: item.id,
      source:
        [item.source ?? item.chapterTitle, item.printedPageLabel].filter(Boolean).join(" · ") ||
        item.label,
      text: noteText(item) ?? item.excerpt ?? "",
    }));
}

function markerLabel(anchor?: ReadingNoteReferenceDto["anchor"]) {
  if (
    !anchor ||
    anchor.type === "image" ||
    (anchor.type === "point" && anchor.occurrence !== undefined)
  )
    return "";
  return anchor.label;
}

function annotationFor({ note, ref }: Trigger): ReadingAnnotation {
  const body = noteText(note.definition);
  const source = note.definition?.source ?? ref?.source;
  const candidates = choices(note);
  return {
    id: ref?.id ?? note.definitionId,
    title: ref?.kind === "index" ? readingNoteCopy.index : readingNoteCopy.originalNote,
    marker: markerLabel(ref?.anchor ?? note.backlinks?.[0]?.anchor),
    ...(source ? { source } : {}),
    ...(body && (note.status === "resolved" ? { body } : { originalNote: body })),
    candidates: candidates.map(({ id, source, text }) => ({
      id,
      source,
      ...(text ? { body: text } : {}),
    })),
    missing: !candidates.length && (note.status !== "resolved" || !body),
  };
}

function endnoteFor(
  note: ReadingOriginalNoteDto,
  chapterIndex: number,
  totalChapters: number,
  generation: number | undefined,
): ReadingEndnote {
  const refs = note.references.filter((ref) => !ref.hasHeimu);
  const references = new Map<string, ReadingEndnoteReference>();
  const current = note.semanticGeneration === undefined || note.semanticGeneration === generation;
  const location =
    note.definitionLocation ?? refs.find((ref) => ref.definitionLocation)?.definitionLocation;
  const target = note.definition?.target ?? refs.find((ref) => ref.target)?.target;
  const destination =
    location?.chapterIndex ??
    (target && target.type !== "auxiliary" ? target.chapterIndex : undefined);
  const consistent =
    current &&
    (destination === undefined || destination < totalChapters) &&
    (!location ||
      !target ||
      target.type === "auxiliary" ||
      (target.chapterIndex === location.chapterIndex &&
        target.chapterKey === location.chapterKey)) &&
    refs.every(
      (ref) =>
        (!ref.target ||
          ref.target.type === "auxiliary" ||
          ref.target.chapterIndex === destination) &&
        (!ref.definitionLocation ||
          (ref.definitionLocation.chapterIndex === location?.chapterIndex &&
            ref.definitionLocation.chapterKey === location.chapterKey &&
            ref.definitionLocation.startParagraphIndex === location.startParagraphIndex &&
            ref.definitionLocation.endParagraphIndex === location.endParagraphIndex &&
            ref.definitionLocation.startUtf16 === location.startUtf16 &&
            ref.definitionLocation.endUtf16 === location.endUtf16)),
    );
  const definitionChapter =
    consistent && destination !== undefined ? destination + 1 : chapterIndex;
  // Only an explicit match can authorize a jump. In particular a retained
  // target_missing body may still carry its old backlinks and printed marks.
  if (consistent && note.status === "resolved") {
    for (const ref of refs) {
      if (ref.previewKind === "unavailable") continue;
      references.set(`${chapterIndex}:${ref.id}`, {
        id: ref.id,
        chapterIndex,
        source: ref.source ?? "",
      });
    }
    for (const link of note.backlinks ?? []) {
      const chapter = link.chapterIndex + 1;
      // A local backlink must already have a visible, current inline ref.
      if (
        chapter === chapterIndex ||
        chapter > totalChapters ||
        (link.semanticGeneration !== undefined && link.semanticGeneration !== generation)
      )
        continue;
      references.set(`${chapter}:${link.refId}`, {
        id: link.refId,
        chapterIndex: chapter,
        source: `第 ${chapter} 章`,
      });
    }
  }
  return {
    id: note.definitionId,
    label: markerLabel(refs[0]?.anchor ?? note.backlinks?.[0]?.anchor),
    text: noteText(note.definition),
    definitionChapter,
    references: [...references.values()].sort((a, b) => a.chapterIndex - b.chapterIndex),
    candidates: choices(note),
    ...(consistent && location && { location }),
  };
}

function rememberAttributes(element: HTMLElement, names: string[], undo: Undo) {
  const previous = names.map((name) => [name, element.getAttribute(name)] as const);
  undo.push(() => {
    for (const [name, value] of previous) {
      if (value === null) element.removeAttribute(name);
      else element.setAttribute(name, value);
    }
  });
}

// Use the actual chapter occurrence, never a URL or mediaRef (a resource can be reused).
function prepareImages(root: HTMLElement, chapter: ReadingChapterProjectionDto, undo: Undo) {
  const images = root.querySelectorAll("img");
  const markers = new Map<number, { image: HTMLImageElement; slot: ReadingImageProjectionDto }>();
  for (const slot of chapter.imageOccurrences) {
    const image = images[slot.occurrence];
    if (!image) continue;
    rememberAttributes(image, ["data-image-semantic", "data-image-action", "style"], undo);
    image.dataset.imageSemantic = slot.semantic;
    image.dataset.imageAction = slot.action;
    if (slot.semantic === "note-marker" && !slot.hasHeimu)
      markers.set(slot.occurrence, { image, slot });
    if (
      slot.semantic === "illustration" ||
      (slot.semantic === "formula" && slot.placement === "block")
    ) {
      // A publisher's width attribute can describe a thumbnail. Use the
      // chapter column and intrinsic ratio for the actual block occurrence.
      Object.assign(image.style, { display: "block", width: "100%", height: "auto" });
    } else if (slot.semantic === "glyph" || slot.semantic === "note-marker") {
      Object.assign(image.style, {
        display: "inline-block",
        height: "1em",
        width: "auto",
        margin: "0",
        verticalAlign: "middle",
      });
    }
  }
  return markers;
}

function markerOffset({ anchor }: ReadingNoteReferenceDto) {
  return anchor.type === "text" ? anchor.startUtf16 : (anchor.offsetUtf16 ?? -1);
}

// Walk the sanitized paragraph, including printed superscripts but excluding
// generated bubble UI. A repeated printed number elsewhere is never a match.
function printedLeaves(block: HTMLElement) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const leaves: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest('[data-bubble-ui="true"],[data-reader-ui],rt,rp'))
      leaves.push(node as Text);
  }
  return leaves;
}

function textMarker(block: HTMLElement, ref: ReadingNoteReferenceDto, undo: Undo) {
  const { anchor } = ref;
  if (anchor.type === "image") return;
  const start = markerOffset(ref);
  const end = anchor.type === "text" ? anchor.endUtf16 : start;
  const leaves = printedLeaves(block);
  const raw = leaves.map((node) => node.data).join("");
  if (!isValidReaderInlineAnchor(raw, anchor)) return;
  let offset = 0;
  for (const text of leaves) {
    const from = start - offset;
    const to = end - offset;
    offset += text.length;
    if (offset < start || (offset === start && start !== end)) continue;
    const parent = text.parentElement;
    if (!parent || parent.closest(".ps-block-heimu,[hidden],[aria-hidden=true]")) return;
    const marker = parent.closest<HTMLElement>("a,sup,[data-note-ref],[role=doc-noteref]");
    if (marker && marker.textContent?.trim() === anchor.label) return marker;
    if (to > text.length || parent.closest("a,button")) return;
    const original = text.data;
    const tail = text.splitText(to);
    text.deleteData(from, to - from);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = anchor.label || readingNoteCopy.note;
    tail.before(button);
    undo.push(() => {
      button.remove();
      tail.remove();
      text.data = original;
    });
    return button;
  }
}

// Keep the publisher's paragraphs in place. Only add controls next to a
// definition whose entire range still belongs to this chapter's prose.
function bindDefinitions(root: HTMLElement, notes: readonly ReadingEndnote[], undo: Undo) {
  const hosts = new Map<string, HTMLElement>();
  const starts = new Map<string, HTMLElement>();
  if (!notes.length) return { hosts, starts };
  // The bubble projection deliberately omits printed footnotes. Locations
  // count the original blocks, including those inside a notes section.
  const selector = "p,blockquote,li,h2,h3,h5,pre";
  const blocks = Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
    (block) =>
      !block.parentElement?.closest(selector) &&
      !block.closest("[data-reader-ui],[data-bubble-ui]"),
  );
  const byId = new Map<string, HTMLElement | null>();
  for (const el of root.querySelectorAll<HTMLElement>("[data-definition-id]")) {
    const id = el.dataset.definitionId;
    if (id && !el.closest("[data-note-ref],[role=doc-noteref]")) {
      byId.set(id, byId.has(id) ? null : el);
    }
  }
  const concealed = ".ps-block-heimu,[hidden],[aria-hidden=true]";
  for (const note of notes) {
    if (!note.text) continue;
    let first = byId.get(note.id);
    let last = first;

    if (first === undefined && note.location) {
      const {
        startParagraphIndex: start,
        endParagraphIndex: end,
        startUtf16,
        endUtf16,
      } = note.location;
      first = blocks[start];
      last = blocks[end];
      // The splitter can remove a whole notes section, including every
      // paragraph in a notes-only chapter. Its source coordinates survive.
      if (!first) continue;
      const range = blocks.slice(start, end + 1);
      const parts = range.map((block) =>
        printedLeaves(block)
          .map((node) => node.data)
          .join(""),
      );
      if (
        !last ||
        (start === end && startUtf16 === endUtf16) ||
        !isGraphemeBoundary(parts[0]!, startUtf16) ||
        !isGraphemeBoundary(parts.at(-1)!, endUtf16) ||
        range.some(
          (block) =>
            block.closest(concealed) ||
            block.querySelector(concealed) ||
            block.closest("[data-definition-id]"),
        )
      ) {
        continue;
      }
      // An extracted definition can leave unrelated prose at its old offsets.
      // Check only the declared range. Never search for the text or label.
      parts[parts.length - 1] = parts.at(-1)!.slice(0, endUtf16);
      parts[0] = parts[0]!.slice(startUtf16);
      if (parts.join("\n") !== note.text) {
        continue;
      }
    }
    if (!first || !last) continue;
    if (first.closest(concealed) || first.querySelector(concealed)) {
      continue;
    }
    const host = document.createElement("span");
    host.dataset.readerUi = "true";
    last.after(host);
    if (first.tabIndex < 0 && !first.hasAttribute("tabindex")) {
      first.tabIndex = -1;
      undo.push(() => first.removeAttribute("tabindex"));
    }
    starts.set(note.id, first);
    hosts.set(note.id, host);
    undo.push(() => host.remove());
  }
  return { hosts, starts };
}

function bindNotes(
  root: HTMLElement,
  chapter: ReadingChapterProjectionDto,
  markers: Map<string, HTMLElement>,
  select: (trigger: Trigger) => void,
  undo: Undo,
) {
  const images = prepareImages(root, chapter, undo);
  const blocks = collectProseParagraphs(root);
  const occupied = new Set<HTMLElement>();
  // Right to left keeps earlier offsets intact when inserting point controls.
  const refs = chapter.originalNotes
    .flatMap((note) => note.references.map((ref) => ({ note, ref })))
    .reverse()
    .sort((a, b) => markerOffset(b.ref) - markerOffset(a.ref));
  for (const { note, ref } of refs) {
    const block = blocks[ref.paragraphIndex];
    if (ref.hasHeimu || hidden(note.definition) || markers.has(ref.id)) continue;
    const { anchor } = ref;
    const occurrence = anchor.type === "text" ? undefined : anchor.occurrence;
    const marker = occurrence === undefined ? undefined : images.get(occurrence);
    if (
      marker &&
      (marker.slot.paragraphIndex !== ref.paragraphIndex ||
        (marker.slot.targetRefId && marker.slot.targetRefId !== ref.id))
    )
      continue;
    // A fixed-layout page can consist solely of an image, without a prose block.
    const element =
      occurrence !== undefined ? marker?.image : block && textMarker(block, ref, undo);
    if (
      !element ||
      occupied.has(element) ||
      !(block ?? root).contains(element) ||
      element.closest(".ps-block-heimu,[hidden],[aria-hidden=true],[data-bubble-ui]")
    )
      continue;
    occupied.add(element);
    rememberAttributes(
      element,
      ["role", "tabindex", "aria-label", "aria-haspopup", "data-note-ref", "class"],
      undo,
    );
    if (styles.noteRef) element.classList.add(styles.noteRef);
    element.dataset.noteRef = ref.id;
    element.setAttribute("aria-haspopup", "dialog");
    element.setAttribute(
      "aria-label",
      [
        ref.kind === "index" ? readingNoteCopy.index : readingNoteCopy.originalNote,
        markerLabel(anchor),
      ]
        .filter(Boolean)
        .join(" "),
    );
    if (element.tagName !== "BUTTON") {
      element.tabIndex = 0;
      element.setAttribute("role", "button");
    }
    const open = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!document.querySelector("dialog[open]")) select({ note, ref, element });
    };
    const keydown = (event: KeyboardEvent) => {
      if (!event.repeat && (event.key === "Enter" || event.key === " ")) open(event);
    };
    element.addEventListener("click", open);
    element.addEventListener("keydown", keydown);
    markers.set(ref.id, element);
    undo.push(() => {
      element.removeEventListener("click", open);
      element.removeEventListener("keydown", keydown);
    });
  }
}

interface Binding {
  projection: ReadingChapterProjectionDto;
  hosts: Map<string, HTMLElement>;
  starts: Map<string, HTMLElement>;
  endnotes: ReadingEndnote[];
}

type Jump = {
  to: "note" | "ref";
  definitionId: string;
  refId: string;
  noteChapter: number;
  refChapter: number;
};

function reverse(jump: Jump): Jump {
  return { ...jump, to: jump.to === "note" ? "ref" : "note" };
}

export function useReadingNotes(
  proseRef: RefObject<HTMLDivElement | null>,
  chapter: Chapter,
  book: ReadingWorkbenchDto["book"],
) {
  const router = useRouter();
  const { chapterIndex, sanitizedHtml, semantics } = chapter;
  // pending_rebuild can still carry the last readable snapshot. Validate it
  // independently of the job status and leave legacy HTML alone if it fails.
  const projection = useMemo(
    () =>
      semantics && sanitizedHtml.trim() ? projectReadingChapter({ chapterIndex, semantics }) : null,
    [chapterIndex, sanitizedHtml, semantics],
  );
  const notes = useMemo(
    () =>
      projection?.originalNotes
        .filter(
          (note) =>
            note.definition?.kind !== "index" &&
            (!note.references.length || note.references.some((ref) => ref.kind !== "index")) &&
            !hidden(note.definition) &&
            (!note.references.length || note.references.some((ref) => !ref.hasHeimu)),
        )
        .map((note) =>
          endnoteFor(note, chapterIndex, book.totalChapters, semantics?.semanticGeneration),
        ) ?? [],
    [projection, chapterIndex, book.totalChapters, semantics?.semanticGeneration],
  );
  // Never render a speculative list during SSR, hydration or snapshot replacement.
  const [binding, setBinding] = useState<Binding | null>(null);
  const bound = binding?.projection === projection ? binding : null;
  const markers = useRef(new Map<string, HTMLElement>());
  const [selection, setSelection] = useState<Trigger | null>(null);
  const active = selection && projection?.originalNotes.includes(selection.note) ? selection : null;

  // Ref attachment runs before the sibling viewer classifies gesture targets.
  const bindProse = useCallback(
    (root: HTMLDivElement | null) => {
      if (!root) return;
      proseRef.current = root;
      // The shared book shell listens at window for touch swipes and legacy
      // image clicks. The viewer owns image pointers even on old HTML.
      const isolateImage = (event: Event) => {
        if (event.target instanceof HTMLImageElement) event.stopPropagation();
      };
      root.addEventListener("touchstart", isolateImage, { passive: true });
      root.addEventListener("click", isolateImage);
      const undo: Undo = [];
      const elements = markers.current;
      if (projection) {
        const local = notes.filter((note) => note.definitionChapter === chapterIndex);
        const { hosts, starts } = bindDefinitions(root, local, undo);
        bindNotes(root, projection, elements, setSelection, undo);
        const originals = new Map(
          projection.originalNotes.map((note) => [note.definitionId, note]),
        );
        const listed = new Set(local.filter((note) => note.text).map((note) => note.id));
        const endnotes = local
          .map((note) => {
            const references = note.references.filter(
              (ref) => ref.chapterIndex !== chapterIndex || elements.has(ref.id),
            );
            // Repeated ambiguous markers may share candidates with each
            // other or with listed definitions. Keep all choices in the dialog.
            const candidates =
              note.candidates?.filter(({ id }) => {
                if (!id) return true;
                if (listed.has(id)) return false;
                listed.add(id);
                return true;
              }) ?? [];

            return { ...note, references, candidates };
          })
          .filter(
            (note) =>
              note.text ||
              note.candidates?.length ||
              originals.get(note.id)?.status !== "candidates",
          );
        setBinding({ projection, hosts, starts, endnotes });
      }
      return () => {
        root.removeEventListener("touchstart", isolateImage);
        root.removeEventListener("click", isolateImage);
        elements.clear();
        for (const restore of undo.reverse()) restore();
        proseRef.current = null;
      };
    },
    [proseRef, projection, notes, chapterIndex],
  );

  const definitions = useRef(new Map<string, HTMLElement>());
  const [returnPoint, setReturnPoint] = useState<{
    jump: Jump;
    projection: typeof projection;
  } | null>(null);
  const back = returnPoint?.projection === projection ? returnPoint.jump : null;
  const [failed, setFailed] = useState(false);

  function land(jump: Jump, returning: boolean) {
    const { definitionId, refId, refChapter, noteChapter, to } = jump;
    const source = to === "note" ? bound?.endnotes : notes;
    const note = source?.find((item) => item.id === definitionId);
    const linked =
      note?.definitionChapter === noteChapter &&
      note.references.some((ref) => ref.id === refId && ref.chapterIndex === refChapter);
    const destination =
      to === "ref" ? markers.current.get(refId) : definitions.current.get(definitionId);
    const valid =
      linked &&
      destination?.isConnected &&
      (to === "ref" ? proseRef.current?.contains(destination) : noteChapter === chapterIndex);
    setFailed(!valid);
    setReturnPoint(valid && !returning ? { jump: reverse(jump), projection } : null);
    if (!valid) return;
    const start = to === "note" && bound?.starts.get(definitionId);
    const control =
      returning &&
      to === "note" &&
      Array.from(destination.querySelectorAll<HTMLElement>("[data-backlink]")).find(
        (el) => el.dataset.backlink === `${refChapter}:${refId}`,
      );
    const target = control || start || destination;
    target.scrollIntoView({ behavior: "instant", block: "center" });
    target.focus({ preventScroll: true });
  }

  function navigate(jump: Jump, returning = false) {
    const target = jump.to === "note" ? jump.noteChapter : jump.refChapter;
    if (target === chapterIndex) {
      land(jump, returning);
      return;
    }
    // A fragment survives a chapter remount without sending note IDs to the
    // server. Only route within this book, and recheck both IDs on arrival.
    const hash = new URLSearchParams({
      "ps-note": jump.to,
      definition: jump.definitionId,
      ref: jump.refId,
      from: String(chapterIndex),
      ...(semantics?.semanticGeneration !== undefined && {
        generation: String(semantics.semanticGeneration),
      }),
      ...(returning && { back: "1" }),
    });
    router.push(`/reading/${encodeURIComponent(book.slug)}/${target}#${hash}`, { scroll: false });
  }

  const followFragment = useEffectEvent(() => {
    const hash = new URLSearchParams(window.location.hash.slice(1));
    const to = hash.get("ps-note");
    const definitionId = hash.get("definition");
    const refId = hash.get("ref");
    const from = Number(hash.get("from"));
    if (
      (to !== "note" && to !== "ref") ||
      !definitionId ||
      !refId ||
      !Number.isSafeInteger(from) ||
      from < 1 ||
      from > book.totalChapters
    )
      return;
    if (
      hash.has("generation") &&
      hash.get("generation") !== String(semantics?.semanticGeneration)
    ) {
      setFailed(true);
      setReturnPoint(null);
      return;
    }
    land(
      {
        to,
        definitionId,
        refId,
        noteChapter: to === "note" ? chapterIndex : from,
        refChapter: to === "ref" ? chapterIndex : from,
      },
      hash.get("back") === "1",
    );
  });
  const ready = !projection || !!bound;
  useEffect(() => {
    if (!ready) return;
    const frame = window.requestAnimationFrame(followFragment);
    window.addEventListener("hashchange", followFragment);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", followFragment);
    };
  }, [chapterIndex, ready]);

  const selected = active && notes.find((note) => note.id === active.note.definitionId);
  const activeRef = active?.ref;
  const canView = selected?.references.some(
    (ref) => ref.id === activeRef?.id && ref.chapterIndex === chapterIndex,
  );

  return {
    bindProse,
    imageOccurrences: projection?.imageOccurrences,
    annotation: active ? annotationFor(active) : null,
    trigger: active?.element ?? null,
    close: () => setSelection(null),
    endnotes: bound?.endnotes ?? [],
    viewDefinition:
      activeRef && selected && canView
        ? () => {
            setSelection(null);
            navigate({
              to: "note",
              definitionId: selected.id,
              refId: activeRef.id,
              noteChapter: selected.definitionChapter,
              refChapter: chapterIndex,
            });
          }
        : undefined,
    navigation: {
      hosts: bound?.hosts ?? new Map<string, HTMLElement>(),
      register(id: string, element: HTMLElement | null) {
        if (element) definitions.current.set(id, element);
        else definitions.current.delete(id);
      },
      jump(note: ReadingEndnote, ref: ReadingEndnoteReference) {
        navigate({
          to: "ref",
          definitionId: note.id,
          refId: ref.id,
          noteChapter: chapterIndex,
          refChapter: ref.chapterIndex,
        });
      },
      failed,
      returnLabel: back?.to === "note" ? readingNoteCopy.backToNote : readingNoteCopy.backToText,
      goBack: back ? () => navigate(back, true) : null,
    },
  };
}
