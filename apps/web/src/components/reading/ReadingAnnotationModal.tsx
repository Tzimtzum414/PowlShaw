"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { readingNoteCopy as copy } from "./readingNoteCopy";
import styles from "./reading-notes.module.css";

export interface ReadingAnnotationCandidate {
  readonly id: string;
  /** Human-readable provenance, such as chapter and printed page. */
  readonly source: string;
  readonly body?: string;
}

export interface ReadingAnnotation {
  readonly id: string;
  readonly title?: "原注" | "译注" | "注释" | "索引";
  /** Preserve printed marks. Bare numbers are displayed in brackets. */
  readonly marker?: string;
  readonly source?: string;
  /** Full, displayable plain text only. Keep unresolved source notes separate. */
  readonly body?: string;
  readonly originalNote?: string;
  readonly candidates?: readonly ReadingAnnotationCandidate[];
  readonly missing?: boolean;
}

export interface ReparseProps {
  readonly onReparse: () => void;
  readonly canReparse?: boolean;
  readonly reparsing?: boolean;
  readonly reparseNotice?: string;
}

export function ReparseAction({
  onReparse,
  canReparse = true,
  reparsing,
  reparseNotice,
}: ReparseProps) {
  return (
    <>
      <button
        type="button"
        className={styles.noteAction}
        disabled={!canReparse || reparsing}
        onClick={onReparse}
      >
        {copy.reparse}
      </button>
      <span role="status" className={styles.noteSource}>
        {reparseNotice}
      </span>
    </>
  );
}

export interface ReadingAnnotationModalProps extends ReparseProps {
  readonly annotation: ReadingAnnotation | null;
  /** Supply the invoking note marker for pointer activation on browsers that don't focus it. */
  readonly trigger?: HTMLElement | null;
  readonly onClose: () => void;
  /** The host owns navigation and the return point. Omit if there is no verified target. */
  readonly onViewOriginal?: (candidate?: ReadingAnnotationCandidate) => void;
}

// Older projections sometimes used a UI message as the entire note body.
const placeholder =
  /^(?:暂无可用的注释内容|暂无可用的预览内容|未能定位到对应内容|未找到对应的正文|原注缺失|\[黑幕\])[。.]?$/u;

function hasBody(value?: string): value is string {
  const text = value?.trim();
  return (
    !!text &&
    !placeholder.test(text) &&
    text !== copy.missingHint &&
    text !== copy.missingReference &&
    text !== copy.sourceUnavailable
  );
}

function CopyBody({ text }: { readonly text: string }) {
  const [feedback, setFeedback] = useState("");
  async function copyText() {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback("已复制");
    } catch {
      setFeedback("复制失败，请手动复制");
    }
  }

  return (
    <>
      <span role="status" className="text-ink-secondary">
        {feedback}
      </span>
      <button type="button" className={styles.noteAction} onClick={copyText}>
        复制
      </button>
    </>
  );
}

export function ReadingAnnotationModal({ annotation, ...props }: ReadingAnnotationModalProps) {
  return annotation ? (
    <AnnotationCard key={annotation.id} annotation={annotation} {...props} />
  ) : null;
}

function AnnotationCard({
  annotation,
  trigger,
  onClose,
  onViewOriginal,
  ...reparse
}: ReadingAnnotationModalProps & { readonly annotation: ReadingAnnotation }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const groupName = useId();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { title = copy.note, body, originalNote, source, candidates = [] } = annotation;
  const marker = annotation.marker?.trim();
  // An index term or long printed label belongs in the scroller, not the sticky heading.
  const shortMarker = title !== copy.index && marker && marker.length <= 12;
  const choosing = candidates.length > 0;
  const selected = candidates.find((item) => item.id === selectedId);
  const missing = annotation.missing || (!choosing && !hasBody(body));
  // An unresolved choice must never borrow the parent's text or destination.
  const copyText = choosing ? selected?.body : missing ? originalNote : body;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const opener = trigger?.isConnected ? trigger : dialog.ownerDocument.activeElement;
    returnFocus.current = opener instanceof HTMLElement ? opener : null;
    dialog.showModal();
    return () => {
      if (!dialog.open) return;
      dialog.close();
      if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
    };
  }, [trigger]);

  function viewOriginal() {
    if (missing || !onViewOriginal || (choosing && !selected)) return;
    // Release modal inertness before the host focuses the destination.
    dialogRef.current?.close();
    returnFocus.current = null;
    onViewOriginal(selected);
  }

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      closedby="any"
      onClose={(event) => {
        // Strict Mode can queue a close from a previous effect before reopening.
        if (event.currentTarget.open) return;
        // Restore before React commits the unmount, including pointer activation on WebKit.
        if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
        onClose();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        // Chromium can tab from a native modal into browser chrome. Wrap only
        // at the edges, leaving radio navigation and ordinary traversal native.
        if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
        const stops = event.currentTarget.querySelectorAll<HTMLElement>(
          // An unanswered radio group still has a native Tab stop.
          selectedId === null
            ? 'button:enabled, [tabindex="0"], fieldset label:first-of-type input'
            : 'button:enabled, [tabindex="0"], input:checked',
        );
        const first = stops[0];
        const last = stops[stops.length - 1];
        if (first && last && event.target === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }}
      className={`${styles.noteDialog} ps-modal-dialog scroll-pt-16`}
    >
      <header className="sticky top-0 z-1 bg-sheet">
        <h2 id={titleId} className={styles.noteTitle}>
          {title}
          {shortMarker && (
            <span className={`${styles.noteNumber} ml-1`}>
              {/^\d+$/u.test(marker) ? `[${marker}]` : marker}
            </span>
          )}
        </h2>
        <button
          type="button"
          className={styles.noteAction}
          onClick={() => dialogRef.current?.close()}
        >
          {copy.close}
        </button>
      </header>

      <div
        role="region"
        aria-labelledby={titleId}
        tabIndex={0}
        className={`${styles.noteBody} focus-visible:-outline-offset-4`}
      >
        {marker && !shortMarker && <p className={styles.noteNumber}>{marker}</p>}
        {missing && (
          <p role="status" className="m-0 text-ink-secondary select-none">
            {hasBody(originalNote) ? copy.missingReference : copy.missingHint}
          </p>
        )}
        {hasBody(originalNote) && (
          <section className="not-first:mt-3">
            <h3 className={styles.noteSource}>{copy.originalNote}</h3>
            <p className="m-0 whitespace-pre-wrap">{originalNote}</p>
          </section>
        )}
        {!missing && hasBody(body) && (
          <div className="not-first:mt-3">
            {source && <p className={styles.noteSource}>{source}</p>}
            <p className="m-0 whitespace-pre-wrap">{body}</p>
          </div>
        )}
        {choosing && (
          <fieldset className="not-first:mt-4">
            <legend className={styles.noteSource}>{copy.chooseCandidate}</legend>
            {candidates.map((candidate) => (
              <label key={candidate.id}>
                <input
                  type="radio"
                  name={groupName}
                  checked={candidate.id === selectedId}
                  onChange={() => setSelectedId(candidate.id)}
                />
                <span className="min-w-0">
                  <span className={`${styles.noteSource} block`}>{candidate.source}</span>
                  {hasBody(candidate.body) && (
                    <span className="block whitespace-pre-wrap">{candidate.body}</span>
                  )}
                </span>
              </label>
            ))}
          </fieldset>
        )}
      </div>

      <footer>
        {hasBody(copyText) && <CopyBody key={selectedId} text={copyText} />}
        {missing && <ReparseAction {...reparse} />}
        {onViewOriginal && !missing && (
          <button
            type="button"
            className={styles.noteAction}
            disabled={choosing && !selected}
            onClick={viewOriginal}
          >
            {choosing ? copy.viewOriginal : "查看章末注释"}
          </button>
        )}
      </footer>
    </dialog>
  );
}
