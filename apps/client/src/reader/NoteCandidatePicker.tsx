import { useId, useLayoutEffect, useRef, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import type { AnnotationModalCandidate, AnnotationModalProps } from "./AnnotationModal";
import { getNoteContent } from "./noteContent";
import type { NoteResolutionCandidate } from "./noteResolution";

const action = "reader-action min-h-[44px] min-w-[44px]";
const rule = "1px solid var(--reader-rule, var(--border-control))";

interface NoteDialogProps {
  readonly trigger?: HTMLElement | null | undefined;
  readonly onClose: () => void;
}

type Choice = AnnotationModalCandidate | NoteResolutionCandidate;

export interface NoteCandidatePickerProps<
  T extends Choice = AnnotationModalCandidate,
> extends NoteDialogProps {
  readonly open?: boolean;
  readonly candidates: readonly T[];
  readonly hasHeimu?: boolean;
  readonly onSelect: (candidate: T, index: number) => void;
}

/** Format the resolved title and a complete marker, never digits embedded in prose. */
export function noteHeading(
  title: AnnotationModalProps["title"],
  value: AnnotationModalProps["marker"],
) {
  if (title === "索引") return { title, marker: undefined };
  const label = String(value ?? "").trim();
  const normalized = label.length <= 24 ? label.normalize("NFKC") : "";
  const token = normalized.replace(/^(?:注释|[译譯编編原校脚腳尾]?[注註])\s*/u, "");
  const match = /^(?:\[\^?(\d{1,5})\]|\((\d{1,5})\)|【(\d{1,5})】|〔(\d{1,5})〕|(\d{1,5}))$/u.exec(
    token,
  );
  return {
    title: title === "译注" || (match && /^[译譯][注註]/u.test(normalized)) ? "译注" : "注释",
    marker: match?.slice(1).find(Boolean),
  };
}

function position(index: number | undefined) {
  return index !== undefined && Number.isSafeInteger(index) && index >= 0 ? index + 1 : undefined;
}

/** Never use label, chapterTitle, source or snippets as a fallback for an untrusted marker. */
export function noteCandidateLabel(item: Choice, masked = false) {
  const hidden = masked || ("id" in item && getNoteContent(item).hasHeimu);
  const { title, marker } = noteHeading(undefined, hidden ? undefined : item.trustedMarker);
  const location = "id" in item ? (item.target ?? item.definitionLocation) : (item.range ?? item);
  const parts = marker ? [`${title} [${marker}]`] : [];
  if (!location) return parts[0] ?? "";
  const chapter = position("chapterIndex" in location ? location.chapterIndex : undefined);
  const paragraph = position(
    "startParagraphIndex" in location
      ? location.startParagraphIndex
      : "paragraphIndex" in location
        ? location.paragraphIndex
        : undefined,
  );
  const offset = position(
    "startUtf16" in location
      ? location.startUtf16
      : "offsetUtf16" in location
        ? location.offsetUtf16
        : undefined,
  );
  if (chapter) parts.push(`第 ${chapter} 章`);
  if (paragraph) parts.push(`第 ${paragraph} 段`);
  if (paragraph && offset && offset > 1) parts.push(`段内位置 ${offset}`);
  return parts.join(" · ");
}

/** The caller replaces the picker on selection. Only cancellation calls onClose. */
export function NoteCandidatePicker<T extends Choice>({
  open = true,
  candidates,
  hasHeimu,
  trigger,
  onSelect,
  onClose,
}: NoteCandidatePickerProps<T>) {
  if (!open || !candidates.length) return null;
  const counts = new Map<string, number>();
  const entries = candidates.map((item) => {
    const label = noteCandidateLabel(item, hasHeimu);
    counts.set(label, (counts.get(label) ?? 0) + 1);
    return { item, label };
  });
  return (
    <NoteDialog heading="选择注释位置" trigger={trigger} onClose={onClose}>
      <ul className="m-0 list-none p-0">
        {entries.map(({ item, label }, index) => {
          const key = "id" in item ? item.id : item.definitionId;
          return (
            <li key={`${key}:${index}`} style={index ? { borderTop: rule } : undefined}>
              <button
                type="button"
                className={`${action} w-full text-start`}
                onClick={() => onSelect(item, index)}
              >
                <span className="w-full">
                  {label}
                  {(!label || counts.get(label) !== 1) && `${label ? " · " : ""}选项 ${index + 1}`}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </NoteDialog>
  );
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

/** Keep both steps inside the same reading surface, including for inline triggers. */
export function NoteDialog({
  heading,
  trigger,
  onClose,
  children,
}: NoteDialogProps & { heading: ReactNode; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const titleId = useId();
  const root = trigger?.closest(".ps-reader-root");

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
  }, [trigger, root]);

  const card = (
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
          <h1 id={titleId} className="ps-display-title m-0 text-[18px]">
            {heading}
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
          {children}
        </div>
      </div>
    </dialog>
  );
  return root ? createPortal(card, root) : card;
}
