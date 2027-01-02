import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { ReaderAnnotationBody, ReaderInlineTargetCandidate } from "@powlshaw/contracts";
import type { ReaderChapter } from "@/ports/types";
import { getNoteContent, printedLabel } from "./noteContent";
import {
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

export interface EndnoteListProps {
  readonly chapter: ReaderChapter;
  /** Ordered definitions, if the host has extracted the printed chapter-end list. */
  readonly notes?: readonly EndnoteEntry[];
  /** Directory of this book only. Deferred chapters are checked by noteHistory.jump on load. */
  readonly chapters?: readonly ReaderChapter[];
  readonly capturePosition: () => Omit<NoteReturnPoint, "entry" | "chapterKey" | "chapterIndex">;
  readonly onJump: (link: Original, from: NoteReturnPoint) => Promise<NoteNavigationResult>;
  /** Pass the applied back position once the reader has restored its viewport. */
  readonly returnPoint?: NoteReturnPoint | null;
  readonly onReparse: (note: EndnoteEntry) => void;
  readonly reparsing?: boolean;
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
  return `${source.title || `第${source.index + 1}章`} · 第${link.paragraphIndex + 1}段`;
}

function CandidateText({ candidate }: { candidate: ReaderInlineTargetCandidate }) {
  const [revealed, setRevealed] = useState(false);
  const item = getNoteContent(candidate, undefined, revealed);
  if (item.hasHeimu && !revealed) {
    return (
      <button type="button" style={action} onClick={() => setRevealed(true)}>
        显示黑幕内容
      </button>
    );
  }
  return (
    <>
      <div>{candidate.source || candidate.chapterTitle || candidate.label}</div>
      {item.text ? (
        <div style={{ whiteSpace: "pre-wrap" }}>{item.text}</div>
      ) : (
        <div style={hint}>原书注文缺失</div>
      )}
    </>
  );
}

function EndnoteRow({ note, props }: { note: EndnoteEntry; props: EndnoteListProps }) {
  const { chapter, returnPoint, onJump, capturePosition, reparsing, onReparse } = props;
  const row = useRef<HTMLLIElement>(null);
  const [revealed, setRevealed] = useState(false);
  const [failed, setFailed] = useState(false);
  const content = getNoteContent(note, undefined, revealed);
  const covered = content.hasHeimu && !revealed;
  const locate = (link: Original) => ({ link, source: sourceFor(link, props) });
  const links = content.backlinks.map(locate);
  if (!links.length && note.original) links.push(locate(note.original));
  const candidates = (note.candidates ?? []).map((candidate) => ({
    candidate,
    sources: (candidate.backlinks ?? []).map(locate),
  }));
  const marker = note.label?.trim() || printedLabel(content.backlinks[0]?.anchor).trim();
  const label = !covered && marker && !marker.includes("[黑幕]") ? marker : "注";
  const sources = covered
    ? links
    : [...links, ...candidates.flatMap((candidate) => candidate.sources)];
  const multiple = sources.length > 1 || candidates.length > 1;
  // The number returns to the first verified citation in source order. Keep
  // every individual control below for readers choosing a different passage.
  const direct = sources.find((item) => item.source)?.link;
  const unavailable = failed || !sources.length || sources.some((item) => !item.source);
  const incomplete = content.truncated || content.completeness === "partial";

  useLayoutEffect(() => {
    if (
      !returnPoint ||
      returnPoint.chapterKey !== chapter.key ||
      returnPoint.chapterIndex !== chapter.index ||
      returnPoint.semanticGeneration !== chapter.semanticGeneration ||
      returnPoint.entry.kind !== "endnote" ||
      returnPoint.entry.noteId !== note.id
    )
      return;
    const controls = row.current?.querySelectorAll<HTMLButtonElement>("[data-endnote-focus]");
    const control = Array.from(controls ?? []).find(
      (item) => item.dataset.endnoteFocus === returnPoint.entry.focusId,
    );
    control?.focus({ preventScroll: true });
  }, [returnPoint, chapter.key, chapter.index, chapter.semanticGeneration, note.id]);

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
          ...("refId" in link && { candidateId: link.refId }),
          focusId,
        },
      });
      if (result !== "applied" && result !== "cancelled") setFailed(true);
    } catch {
      setFailed(true);
    }
  }

  function original(link: Original, focusId: string, source: string) {
    return (
      <button
        type="button"
        style={action}
        data-endnote-focus={focusId}
        aria-label={`查看原文 ${label} · ${source}`}
        onClick={() => void jump(link, focusId)}
      >
        查看原文
      </button>
    );
  }

  return (
    <li
      ref={row}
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
      {direct ? (
        <button
          type="button"
          style={action}
          data-endnote-focus="marker"
          aria-label={`${label} 查看原文`}
          onClick={() => void jump(direct, "marker")}
        >
          {label}
        </button>
      ) : (
        <span style={{ color: action.color, textAlign: "center" }}>{label}</span>
      )}
      <div>
        {covered ? (
          <button type="button" style={action} onClick={() => setRevealed(true)}>
            显示黑幕内容
          </button>
        ) : content.text ? (
          <div style={{ whiteSpace: "pre-wrap" }}>{content.text}</div>
        ) : candidates.length ? null : (
          <div style={hint}>原书注文缺失</div>
        )}
        {incomplete && <div style={hint}>注文不完整，已保留现有内容</div>}
        {content.source && !covered && <div>{content.source}</div>}
        <div>
          {links.map(({ link, source }, index) => (
            <div key={index} data-endnote-source="" style={hint}>
              {multiple && (
                <span>
                  出处 {index + 1} · {source ?? "未找到对应原文"}{" "}
                </span>
              )}
              {source && original(link, `source-${index}`, `出处 ${index + 1} · ${source}`)}
            </div>
          ))}
          {!covered &&
            candidates.map(({ candidate, sources }, index) => (
              <div key={JSON.stringify([candidate.id, index])} data-endnote-source="">
                <span style={hint}>候选 {index + 1} </span>
                <CandidateText candidate={candidate} />
                {sources.map(({ link, source }, n) =>
                  source ? (
                    <div key={n} style={hint}>
                      出处 {n + 1} · {source}{" "}
                      {original(
                        link,
                        `candidate-${index}-${n}`,
                        `候选 ${index + 1} · 出处 ${n + 1} · ${source}`,
                      )}
                    </div>
                  ) : (
                    <div style={hint} key={n}>
                      未找到对应原文
                    </div>
                  ),
                )}
                {!sources.length && <div style={hint}>未找到对应原文</div>}
              </div>
            ))}
          {(failed || (!direct && !multiple && !candidates.length)) && (
            <div role="status" style={hint}>
              未找到对应原文
            </div>
          )}
          {(unavailable ||
            content.missing ||
            (!covered && !content.text) ||
            incomplete ||
            candidates.length > 0) && (
            <button
              type="button"
              style={action}
              disabled={reparsing}
              onClick={() => onReparse(note)}
            >
              {reparsing ? "正在重新解析" : "重新解析"}
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

export function EndnoteList(props: EndnoteListProps) {
  const { chapter, notes } = props;
  if (chapter.deferred || chapter.windowInvalidated?.aborted) return null;
  const entries = notes
    ? notes.filter((item) => item.chapterKey === chapter.key)
    : Object.entries(chapter.annotationBodies ?? {}).flatMap(([id, body]) =>
        body.kind === "endnote" && id === body.id ? [{ ...body, chapterKey: chapter.key }] : [],
      );
  if (!entries.length) return null;
  return (
    <ol
      className="reader-endnote-list"
      aria-label="章末注释"
      role="list"
      data-ps-skip="true"
      data-reader-interactive="true"
      style={{
        listStyle: "none",
        padding: 0,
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
      {entries.map((note) => (
        <EndnoteRow
          key={JSON.stringify([chapter.key, chapter.index, chapter.semanticGeneration, note.id])}
          note={note}
          props={props}
        />
      ))}
    </ol>
  );
}
