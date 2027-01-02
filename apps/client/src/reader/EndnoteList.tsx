import {
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from "react";
import type { ReaderAnnotationBody } from "@powlshaw/contracts";
import { Icon } from "@/components/primitives";
import type { ReaderChapter } from "@/ports/types";
import { collectChapterEndnotes, type ChapterEndnoteOptions } from "./chapterEndnotes";
import { getNoteContent, printedLabel } from "./noteContent";
import { NoteMarker } from "./NoteMarker";
import { resolveReaderTitle } from "./readerTitles";
import { noteMarkerNumber } from "./noteMarkerLexicon";
import {
  endnoteReturnEntry,
  resolveNoteOriginal,
  type NoteNavigationResult,
  type NoteOriginal,
  type NoteReturnPoint,
} from "./noteHistory";

type Original = Exclude<NoteOriginal, { type: "chapter" | "image" | "auxiliary" }>;

export type EndnoteEntry = ReaderAnnotationBody & {
  readonly chapterKey: string;
  readonly label?: string;
  /** Explicit text destination of a printed navigation/backlink, never the definition target. */
  readonly original?: Extract<Original, { type: "text" }>;
};

interface EndnoteScope {
  readonly chapter: ReaderChapter;
  readonly logicalNodeId?: string | undefined;
  readonly sectionIds?: ChapterEndnoteOptions["sectionIds"];
  readonly windows?: ChapterEndnoteOptions["windows"];
  /** Ordered definitions, if the host has extracted the printed chapter-end list. */
  readonly notes?: readonly EndnoteEntry[] | undefined;
}

export interface EndnoteListProps extends EndnoteScope {
  /** Directory of this book only. Deferred chapters are checked by noteHistory.jump on load. */
  readonly chapters?: readonly ReaderChapter[];
  readonly capturePosition: () => Omit<NoteReturnPoint, "entry" | "chapterKey" | "chapterIndex">;
  readonly onJump: (link: Original, from: NoteReturnPoint) => Promise<NoteNavigationResult>;
  /** Pass the applied back position once the reader has restored its viewport. */
  readonly returnPoint?: NoteReturnPoint | null;
  readonly onReparse: (note: EndnoteEntry) => void;
  readonly reparsing?: boolean;
  /** Called after the list changes height, before the browser paints. */
  readonly onLayoutChange?: () => void;
}

/** The chapterKey added by a host is a routing hint, never proof of ownership.
 * Scope both input paths through the same collector, including hydrated bodies. */
export function confirmedEndnotes({
  chapter,
  notes,
  logicalNodeId,
  sectionIds,
  windows,
}: EndnoteScope): EndnoteEntry[] {
  if (chapter.deferred || chapter.windowInvalidated?.aborted || notes?.length === 0) return [];

  // A supplied list replaces the resident dictionary. Do not add unrequested
  // definitions back when the host has already filtered a logical chapter.
  const supplied = notes?.filter((note) => note.chapterKey === chapter.key);
  if (supplied?.length === 0) return [];
  const entries = collectChapterEndnotes(
    supplied ? { ...chapter, annotationBodies: {} } : chapter,
    {
      ...(logicalNodeId !== undefined && { logicalNodeId }),
      ...(sectionIds && { sectionIds }),
      ...(windows && {
        windows: supplied
          ? windows.map((part) => ({ ...part, chapter: { ...part.chapter, annotationBodies: {} } }))
          : windows,
      }),
      ...(supplied && { endnotes: supplied }),
    },
  );
  return entries.filter((note) => {
    if (
      note.resolution !== "confirmed" ||
      note.candidates?.length ||
      note.missingReason ||
      (note.previewKind && note.previewKind !== "definition")
    )
      return false;
    const content = getNoteContent(note);
    return (
      !content.missing && !content.missingReason && (content.hasHeimu || !!content.text.trim())
    );
  });
}

const action: CSSProperties = {
  minWidth: 44,
  minHeight: 44,
  color: "var(--reader-note-ink, var(--accent-vermilion-ink))",
  background: "transparent",
  border: 0,
  padding: 0,
  font: "inherit",
  overflowWrap: "anywhere",
  cursor: "pointer",
};

const hint: CSSProperties = {
  userSelect: "none",
  WebkitUserSelect: "none",
  fontFamily: "var(--font-ui)",
  fontSize: "max(14px, 0.88em)",
  fontWeight: 500,
};

// A definition target normally points at the note itself. Only its explicit
// backlinks identify the original passages. Never join by marker or bare ID.
function sourceFor(link: Original, { chapter, chapters }: EndnoteListProps) {
  if (
    !Number.isSafeInteger(link.chapterIndex) ||
    link.chapterIndex < 0 ||
    ("hasHeimu" in link && link.hasHeimu)
  )
    return;
  const source =
    link.chapterIndex === chapter.index
      ? chapter
      : chapters?.find((item) => item.index === link.chapterIndex);
  if (
    !source ||
    source.key !== link.chapterKey ||
    source.windowInvalidated?.aborted ||
    !Number.isSafeInteger(link.paragraphIndex) ||
    link.paragraphIndex < 0
  )
    return;
  if (!source.deferred && !resolveNoteOriginal(link, source)) return;
  return `${resolveReaderTitle({ chapter: source })} · 第${link.paragraphIndex + 1}段`;
}

function EndnoteRow({
  note,
  props,
  rowRef,
}: {
  note: EndnoteEntry;
  props: EndnoteListProps;
  rowRef: Ref<HTMLLIElement> | undefined;
}) {
  const { chapter, logicalNodeId, onJump, capturePosition, reparsing, onReparse } = props;
  const [revealed, setRevealed] = useState(false);
  const [failed, setFailed] = useState(false);
  const content = getNoteContent(note, undefined, revealed);
  const covered = content.hasHeimu && !revealed;
  const links: Original[] = [...(note.backlinks ?? [])];
  if (!links.length && note.original) links.push(note.original);
  const sources = links.flatMap((link) => {
    const source = sourceFor(link, props);
    if (!source) return [];
    // The reference identity survives reordering and loading another citation.
    const focusId =
      "refId" in link
        ? JSON.stringify([link.chapterKey, link.chapterIndex, link.paragraphIndex, link.refId])
        : "original";
    return [{ link, source, focusId }];
  });
  const direct = sources[0]?.link;
  const anchor = direct && "anchor" in direct ? direct.anchor : undefined;
  // Labels from host row order and image alt text never supply a number.
  const number = covered ? null : noteMarkerNumber(printedLabel(anchor), note.trustedMarker);
  const label = number === null ? "注释" : `注释 ${number}`;
  const incomplete = content.truncated || content.completeness === "partial";
  const resized = useEffectEvent(() => props.onLayoutChange?.());
  useLayoutEffect(() => {
    if (revealed || failed) resized();
  }, [revealed, failed]);

  async function jump(link: Original, focusId: string) {
    if (chapter.windowInvalidated?.aborted) return;
    setFailed(false);
    try {
      const result = await onJump(link, {
        ...capturePosition(),
        chapterKey: chapter.key,
        chapterIndex: chapter.index,
        ...(chapter.semanticGeneration !== undefined && {
          semanticGeneration: chapter.semanticGeneration,
        }),
        entry: {
          kind: "endnote",
          noteId: note.id,
          ...(logicalNodeId !== undefined && { logicalNodeId }),
          ...("refId" in link && { candidateId: link.refId }),
          focusId,
        },
      });
      if (result !== "applied" && result !== "cancelled") setFailed(true);
    } catch {
      setFailed(true);
    }
  }

  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      className="reader-endnote"
      style={{
        display: "grid",
        gridTemplateColumns: "max(44px, 2.8em) minmax(0, 1fr)",
        alignItems: "start",
        gap: "0.5em",
        paddingBlock: "0.65em",
        borderBlockStart: "1px solid var(--reader-rule, var(--border-control))",
      }}
    >
      <button
        type="button"
        style={{ ...action, cursor: direct ? "pointer" : "default" }}
        data-endnote-focus="marker"
        disabled={!direct}
        aria-label={direct ? `${label} 查看原文` : label}
        onClick={() => direct && void jump(direct, "marker")}
      >
        <NoteMarker variant="endnote" marker={number} />
      </button>
      <div>
        {covered ? (
          <button type="button" style={action} onClick={() => setRevealed(true)}>
            显示黑幕内容
          </button>
        ) : (
          <div style={{ whiteSpace: "pre-wrap" }}>{content.text}</div>
        )}
        {incomplete && <div style={hint}>注文不完整，已保留现有内容</div>}
        {sources.map(({ link, source, focusId }, index) => (
          <div key={focusId} data-endnote-source="" style={hint}>
            {sources.length > 1 && (
              <span>
                第{index + 1}处 · {source}{" "}
              </span>
            )}
            <button
              type="button"
              style={action}
              data-endnote-focus={focusId}
              aria-label={`查看原文 ${label} · 第${index + 1}处 · ${source}`}
              onClick={() => void jump(link, focusId)}
            >
              查看原文
            </button>
          </div>
        ))}
        {(failed || !direct) && (
          <div role="status" style={hint}>
            未找到对应原文
          </div>
        )}
        {(failed || !direct || incomplete) && (
          <button type="button" style={action} disabled={reparsing} onClick={() => onReparse(note)}>
            {reparsing ? "正在重新解析" : "重新解析"}
          </button>
        )}
      </div>
    </li>
  );
}

function EndnoteSection({
  entries,
  props,
}: {
  entries: readonly EndnoteEntry[];
  props: EndnoteListProps;
}) {
  const panelId = useId();
  const row = useRef<HTMLLIElement>(null);
  const entry = endnoteReturnEntry(props.returnPoint, props.chapter, props.logicalNodeId);
  const target = entry && entries.some((note) => note.id === entry.noteId) ? entry : undefined;
  const [expanded, setExpanded] = useState(!!target);
  const restored = useRef<typeof target>(undefined);
  const lastExpanded = useRef(expanded);
  const resized = useEffectEvent(() => props.onLayoutChange?.());

  useLayoutEffect(() => {
    // A return point may stay on the canvas after focus is restored. Consume
    // it once so a subsequent manual collapse or re-render is respected.
    const returning = target && target !== restored.current;
    if (returning && !expanded) {
      setExpanded(true);
      return;
    }
    restored.current = target;
    if (returning) {
      const controls = row.current?.querySelectorAll<HTMLButtonElement>("[data-endnote-focus]");
      const control = Array.from(controls ?? []).find(
        (item) => !item.disabled && item.dataset.endnoteFocus === target.focusId,
      );
      (control ?? row.current)?.focus({ preventScroll: true });
    }
    if (returning || lastExpanded.current !== expanded) {
      lastExpanded.current = expanded;
      resized();
    }
  }, [expanded, target]);

  return (
    <section
      className="reader-endnote-list"
      aria-label="章末注释"
      data-ps-skip="true"
      data-reader-interactive="true"
      style={{
        marginBlock: "1em",
        textIndent: 0,
        textAlign: "start",
        overflowWrap: "anywhere",
        fontFamily: "var(--reader-fangsong)",
        color: "var(--ink-primary)",
        lineHeight: 1.7,
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        style={{
          ...action,
          ...hint,
          display: "flex",
          width: "100%",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.5em",
        }}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setExpanded((open) => !open);
        }}
      >
        <span>章末注释（{entries.length}）</span>
        <Icon name={expanded ? "chevron-down" : "chevron-right"} size={18} />
      </button>
      <div id={panelId} hidden={!expanded}>
        {expanded && (
          <ol
            aria-label="章末注释"
            role="list"
            style={{ listStyle: "none", padding: 0, margin: 0 }}
          >
            {entries.map((note) => (
              <EndnoteRow
                key={note.id}
                note={note}
                props={props}
                rowRef={note.id === target?.noteId ? row : undefined}
              />
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}

export function EndnoteList(props: EndnoteListProps) {
  const { chapter, notes, logicalNodeId, sectionIds, windows } = props;
  const entries = useMemo(
    () => confirmedEndnotes({ chapter, notes, logicalNodeId, sectionIds, windows }),
    [chapter, notes, logicalNodeId, sectionIds, windows],
  );
  if (!entries.length || chapter.windowInvalidated?.aborted) return null;
  return (
    <EndnoteSection
      key={JSON.stringify([chapter.key, chapter.index, chapter.semanticGeneration, logicalNodeId])}
      entries={entries}
      props={props}
    />
  );
}
