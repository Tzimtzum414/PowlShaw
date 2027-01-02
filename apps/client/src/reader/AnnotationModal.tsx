import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import type {
  ReaderAnnotationBody,
  ReaderInlineTargetCandidate,
  ReaderInternalTarget,
} from "@powlshaw/contracts";
import { getNoteContent, loadNoteContent, noteLiteral, type NoteBodyRequest } from "./noteContent";
import { noteTextTarget } from "./noteHistory";

/** Accept a reader candidate or a single annotation body with no resolved destination. */
export type AnnotationModalCandidate = Pick<ReaderInlineTargetCandidate, "id"> &
  Partial<ReaderInlineTargetCandidate> & {
    readonly request?: NoteBodyRequest;
    readonly media?: ReactNode;
    readonly revealText?: () => string;
  };

export interface AnnotationModalProps {
  readonly open?: boolean;
  readonly title?: "注释" | "译注" | "索引";
  readonly marker?: string | number;
  readonly originalNote?: string;
  readonly hasHeimu?: boolean;
  /** Pass a singleton for a resolved note and an empty array for a missing association. */
  readonly candidates: readonly AnnotationModalCandidate[];
  readonly trigger?: HTMLElement | null;
  readonly onClose: () => void;
  readonly onViewOriginal: (
    target: ReaderInternalTarget,
    candidate: AnnotationModalCandidate,
  ) => void;
  readonly onReparse?: (() => void) | undefined;
  readonly reparsing?: boolean;
}

const noteInk = "var(--reader-note-ink, var(--accent-vermilion-ink))";
const rule = "1px solid var(--reader-rule, var(--border-control))";
const action = "reader-action min-h-[44px] min-w-[44px]";
const unselectable = { userSelect: "none", WebkitUserSelect: "none" } as const;

function shortMarker(value: AnnotationModalProps["marker"]) {
  const label = String(value ?? "").trim();
  if (label.length > 16) return;
  const match = /^(?:\[(\d{1,5})\]|(\d{1,5}))$/u.exec(label.normalize("NFKC"));
  return match?.[1] ?? match?.[2];
}

function provenance(item: AnnotationModalCandidate) {
  const origin = [item.chapterTitle, item.printedPageLabel, item.source].map(noteLiteral);
  return [...new Set(origin.filter(Boolean))].join(" · ") || noteLiteral(item.label);
}

function stop(event: SyntheticEvent) {
  event.stopPropagation();
}

function outside(event: React.MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
  return (
    event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom
  );
}

/** Mount within the reading surface, including when invoked from an inline label. */
export function AnnotationModal({ open = true, ...props }: AnnotationModalProps) {
  if (!open) return null;
  const root = props.trigger?.closest(".ps-reader-root");
  const card = <AnnotationCard key={props.candidates[0]?.id} {...props} />;
  return root ? createPortal(card, root) : card;
}

function AnnotationCard({
  title = "注释",
  marker,
  originalNote,
  hasHeimu,
  candidates,
  trigger,
  onClose,
  onViewOriginal,
  onReparse,
  reparsing,
}: AnnotationModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const titleId = useId();
  const [revealed, setRevealed] = useState<readonly AnnotationModalCandidate[]>();
  const label = shortMarker(marker);
  const covered =
    revealed !== candidates &&
    (hasHeimu || originalNote?.includes("[黑幕]") || String(marker).includes("[黑幕]"));
  const original = noteLiteral(originalNote);
  const [repairing, setRepairing] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = repairing || reparsing;

  async function repair() {
    if (!onReparse || busy) return;
    setRepairing(true);
    setFailed(false);
    try {
      await onReparse();
    } catch {
      setFailed(true);
    } finally {
      setRepairing(false);
    }
  }

  const recovery = onReparse ? (
    <>
      <button type="button" className={action} onClick={repair} disabled={busy}>
        {busy ? "正在重新解析" : "重新解析"}
      </button>
      {failed && (
        <p role="status" style={unselectable}>
          重新解析失败，请重试。
        </p>
      )}
    </>
  ) : (
    <p className="ps-ui-label" style={unselectable}>
      个人 EPUB 可在书架的书籍菜单中选择“重新解析排版与注释”。
    </p>
  );

  useLayoutEffect(() => {
    const node = dialog.current!;
    const previous = node.ownerDocument.activeElement;
    node.showModal();
    return () => {
      if (node.open) node.close();
      // Pointer activation on WebKit may leave the document body focused.
      const active = node.ownerDocument.activeElement;
      if (active && active !== node.ownerDocument.body && !node.contains(active)) return;
      const opener = trigger?.isConnected ? trigger : previous;
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, [trigger]);

  return (
    <dialog
      ref={dialog}
      className="ps-dialog annotation-modal"
      aria-labelledby={titleId}
      closedby="any"
      data-reader-interactive="true"
      data-ps-skip="true"
      onKeyDown={(event) => {
        stop(event);
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.currentTarget.close();
        }
      }}
      onWheel={stop}
      onCopy={stop}
      onMouseDown={stop}
      onPointerDown={(event) => {
        stop(event);
        pressedOutside.current =
          event.button === 0 && !("closedBy" in HTMLDialogElement.prototype) && outside(event);
      }}
      onPointerUp={stop}
      onPointerCancel={(event) => {
        stop(event);
        pressedOutside.current = false;
      }}
      onClick={(event) => {
        stop(event);
        // Older WebViews lack closedby. Dragging text out of the card must not dismiss it.
        if (pressedOutside.current && outside(event)) event.currentTarget.close();
        pressedOutside.current = false;
      }}
      onCancel={stop}
      onClose={(event) => {
        stop(event);
        if (event.target === event.currentTarget && !event.currentTarget.open) onClose();
      }}
    >
      <div
        className="ps-dialog-panel reader-float"
        style={{
          display: "flex",
          flexDirection: "column",
          width: "min(32rem, 100vw - 24px - var(--reader-left, 0px) - var(--reader-right, 0px))",
          maxHeight: "min(44rem, var(--ps-overlay-available, 100dvh) - 24px)",
          background: "var(--reader-note-paper, var(--bg-sheet))",
          color: "var(--ink-primary)",
          writingMode: "horizontal-tb",
          textAlign: "start",
          textIndent: 0,
          overflowWrap: "anywhere",
        }}
      >
        <header
          className="flex shrink-0 items-center justify-between gap-2 pr-2 pl-5"
          style={{ borderBottom: rule }}
        >
          <h1 className="ps-display-title m-0 text-[18px]">
            {title === "译注" || title === "索引" ? title : "注释"}
            {!covered && title !== "索引" && label && (
              <span style={{ color: noteInk }}> [{label}]</span>
            )}
          </h1>
          <button type="button" className={action} onClick={() => dialog.current?.close()}>
            关闭
          </button>
        </header>
        <div
          tabIndex={0}
          className="ps-focus-inset min-h-0 overflow-y-auto overscroll-contain px-5 py-4"
          style={{
            font: "400 16px/1.8 var(--reader-fangsong, var(--font-marginalia))",
            whiteSpace: "pre-wrap",
            userSelect: "text",
            WebkitUserSelect: "text",
            touchAction: "pan-y pinch-zoom",
            overscrollBehavior: "contain",
          }}
        >
          {covered ? (
            <button type="button" className={action} onClick={() => setRevealed(candidates)}>
              此处含手动黑幕内容，点按揭开
            </button>
          ) : (
            <>
              {original &&
                !candidates.some(
                  (item) => getNoteContent(item, undefined, true).text === original,
                ) && <Original text={original} />}
              {!candidates.length && <Missing original={!!original}>{recovery}</Missing>}
              <ol className="m-0 list-none p-0">
                {candidates.map((item, index) => (
                  <AnnotationLocation
                    key={`${item.id}:${index}`}
                    item={item}
                    recovery={recovery}
                    ordinal={candidates.length > 1 ? index + 1 : undefined}
                    onView={(target) => {
                      dialog.current?.close();
                      onViewOriginal(target, item);
                    }}
                  />
                ))}
              </ol>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}

function Original({ text }: { text: string }) {
  return (
    <section aria-label="原注" className="mb-3">
      <h2 className="ps-ui-label my-1 text-[13px]">原注</h2>
      <p className="m-0">{text}</p>
    </section>
  );
}

function Missing({
  original,
  partial,
  children,
}: {
  original: boolean;
  partial?: boolean;
  children: ReactNode;
}) {
  return (
    <div style={unselectable}>
      <p role="status" className="m-0 select-none">
        {partial
          ? "未能读取完整注文，仅保留部分原注，请重新解析。"
          : original
            ? "未能定位到对应的原文，已保留原注，请重新解析。"
            : "未能读取注文，请重新解析。"}
      </p>
      {children}
    </div>
  );
}

function AnnotationLocation({
  item,
  ordinal,
  recovery,
  onView,
}: {
  item: AnnotationModalCandidate;
  ordinal: number | undefined;
  recovery: ReactNode;
  onView: (target: ReaderInternalTarget) => void;
}) {
  const [revealed, setRevealed] = useState<AnnotationModalCandidate>();
  const [selected, setSelected] = useState<AnnotationModalCandidate>();
  const [result, setResult] = useState<{
    item: AnnotationModalCandidate;
    body: ReaderAnnotationBody | undefined;
  }>();
  const local = getNoteContent(item, undefined, true);
  const loaded = result?.item === item ? result.body : undefined;
  const full = loaded && getNoteContent(loaded, undefined, true);
  const covered = (local.hasHeimu || full?.hasHeimu) && revealed !== item;
  // Never issue a fan-out of native reads for a list of possible locations.
  const request = !covered && (!ordinal || selected === item) ? item.request : undefined;
  const loading = request && result?.item !== item;
  useEffect(() => {
    if (!request || result?.item === item) return;
    const controller = new AbortController();
    const finish = (body?: ReaderAnnotationBody) => {
      if (!controller.signal.aborted) setResult({ item, body });
    };
    void loadNoteContent(request, controller.signal).then(finish, () => finish());
    return () => controller.abort();
  }, [item, request, result]);

  const source = provenance(item);
  const complete = !!full?.text && !full.missing && !full.truncated;
  const body =
    full && (complete || full.text.length > local.text.length)
      ? full.text
      : local.text || (revealed === item && item.revealText?.()) || "";
  const location =
    item.target?.type === "text" ? noteTextTarget(item.target, undefined, undefined) : item.target;
  const unresolved =
    (!!item.target && !location) ||
    (item.previewKind === "unavailable" && !complete) ||
    item.missingReason === "target_missing" ||
    item.missingReason === "stale" ||
    item.missingReason === "invalid_anchor";
  const partial = !complete && (local.truncated || !!full?.truncated);
  const missing =
    unresolved ||
    (!body && !item.media) ||
    partial ||
    (!complete && (local.missing || !!item.missingReason));
  // Index excerpts are useful for choosing a location even when the full
  // definition is absent. A broken or explicitly truncated target is not.
  const target =
    !unresolved &&
    (body || item.media) &&
    (complete ||
      (!item.truncated &&
        !item.missingReason &&
        (!item.completeness || item.completeness === "complete")))
      ? location
      : undefined;
  return (
    <li style={ordinal && ordinal > 1 ? { borderTop: rule, paddingTop: 12 } : undefined}>
      {covered ? (
        <button type="button" className={action} onClick={() => setRevealed(item)}>
          此处含手动黑幕内容，点按揭开
        </button>
      ) : (
        <>
          {(source || ordinal) && (
            <h2 className="ps-ui-label mt-0 mb-2 text-[13px]">
              {ordinal && <span style={{ color: noteInk }}>{ordinal}. </span>}
              {source || "出处未标明"}
            </h2>
          )}
          {item.media}
          {body && (missing ? <Original text={body} /> : <p className="m-0">{body}</p>)}
          {loading ? (
            <p role="status" style={unselectable}>
              正在读取完整注文…
            </p>
          ) : item.request && !request ? (
            <button type="button" className={action} onClick={() => setSelected(item)}>
              读取完整注文
            </button>
          ) : missing ? (
            <Missing original={!!body} partial={!!body && partial}>
              {recovery}
            </Missing>
          ) : null}
          {target && (
            <button
              type="button"
              className={action}
              aria-label={["查看原文", ordinal, source].filter(Boolean).join(" ")}
              style={{ color: noteInk }}
              onClick={() => onView(target)}
            >
              查看原文
            </button>
          )}
        </>
      )}
    </li>
  );
}
