"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import type { ReadingOriginalNoteDto } from "@powlshaw/contracts";
import { ReparseAction, type ReparseProps } from "./ReadingAnnotationModal";
import styles from "./reading-notes.module.css";

/** Unique occurrence in the current prose, even when printed numbers repeat. */
export interface ReadingEndnoteReference {
  readonly id: string;
  readonly chapterIndex: number;
  readonly source: string;
}

export interface ReadingEndnote {
  readonly id: string;
  readonly label: string;
  /** Original plain text, never a generated fallback or HTML. */
  readonly text: string | null;
  /** In reading order. Unconfirmed matches belong in candidates only. */
  readonly references: readonly ReadingEndnoteReference[];
  readonly candidates?: readonly {
    readonly id?: string;
    readonly source: string;
    readonly text: string;
  }[];
  readonly definitionChapter: number;
  readonly location?: ReadingOriginalNoteDto["definitionLocation"];
}

export interface ReadingEndnotesProps extends ReparseProps {
  readonly notes: readonly ReadingEndnote[];
  readonly copy: {
    readonly title: string;
    readonly viewOriginal: string;
    readonly missingText: string;
    readonly missingReference: string;
    readonly candidates: string;
  };
  readonly navigation: {
    readonly hosts: ReadonlyMap<string, HTMLElement>;
    readonly register: (id: string, element: HTMLElement | null) => void;
    readonly jump: (note: ReadingEndnote, ref: ReadingEndnoteReference) => void;
    readonly failed: boolean;
    readonly returnLabel: string;
    readonly goBack: (() => void) | null;
  };
}

function NoteText({ text }: { readonly text: string }) {
  return text.split(/\r\n?|\n|\u2029/u).map((paragraph, index) =>
    paragraph.trim() ? (
      <p key={index} className="m-0 whitespace-pre-wrap not-first:mt-[0.45em]">
        {paragraph}
      </p>
    ) : null,
  );
}

export function ReadingEndnotes({ notes, copy, navigation, ...reparse }: ReadingEndnotesProps) {
  const [repairId, setRepairId] = useState<string | null>(null);
  const { hosts, register, jump, failed, returnLabel, goBack } = navigation;
  const inline = [];
  const rows = [];

  for (const [index, note] of notes.entries()) {
    const label = note.label.trim() || String(index + 1);
    const { references, candidates = [] } = note;
    const first = references[0];
    const needsRepair = !first || !note.text?.trim() || candidates.length > 0;
    const actions = (
      <span className="flex flex-wrap items-center gap-x-4 select-none">
        {references.map((reference, position) => (
          <button
            key={`${reference.chapterIndex}:${reference.id}`}
            data-backlink={`${reference.chapterIndex}:${reference.id}`}
            type="button"
            className={`${styles.noteAction} text-[var(--accent-vermilion-ink)] underline`}
            onClick={() => jump(note, reference)}
          >
            <span>
              {copy.viewOriginal}
              {references.length > 1 && ` ${position + 1}`}
              {reference.source && ` · ${reference.source}`}
              <span className="sr-only"> · {label}</span>
            </span>
          </button>
        ))}
        {!first && <span className={styles.noteSource}>{copy.missingReference}</span>}
        {needsRepair && reparse.canReparse !== false && (
          <ReparseAction
            {...reparse}
            reparseNotice={repairId === note.id ? (reparse.reparseNotice ?? "") : ""}
            onReparse={() => {
              setRepairId(note.id);
              reparse.onReparse();
            }}
          />
        )}
      </span>
    );

    const host = hosts.get(note.id);
    if (host) {
      // This definition is already printed in the chapter. Attach only its
      // controls, outside the text range used for bookmarks and highlights.
      inline.push(
        createPortal(
          <span
            key={note.id}
            ref={(el) => register(note.id, el)}
            tabIndex={-1}
            data-reading-endnotes="true"
          >
            {actions}
          </span>,
          host,
          note.id,
        ),
      );
      continue;
    }

    rows.push(
      <li
        key={note.id}
        className={styles.endnote}
        ref={(el) => register(note.id, el)}
        tabIndex={-1}
      >
        {first ? (
          <button
            type="button"
            className={styles.endnoteNumber}
            aria-label={[label, copy.viewOriginal, first.source].filter(Boolean).join(" · ")}
            onClick={() => jump(note, first)}
          >
            {label}
          </button>
        ) : (
          <span className={styles.endnoteNumber}>{label}</span>
        )}
        <div className={styles.noteBody}>
          {note.text?.trim() ? (
            <NoteText text={note.text} />
          ) : (
            <p className={`${styles.noteSource} m-0 select-none`}>{copy.missingText}</p>
          )}
          {candidates.length > 0 && (
            <>
              <p className={`${styles.noteSource} mt-2 select-none`}>{copy.candidates}</p>
              <ul role="list" className="m-0 list-none space-y-2 p-0">
                {candidates.map((candidate, position) => (
                  <li key={candidate.id ?? position}>
                    <div className={styles.noteSource}>
                      {position + 1} · {candidate.source}
                    </div>
                    <NoteText text={candidate.text} />
                  </li>
                ))}
              </ul>
            </>
          )}
          {actions}
        </div>
      </li>,
    );
  }

  return (
    <>
      {inline}
      {rows.length > 0 && (
        <section data-reading-endnotes="true" className={styles.endnotes}>
          <h2 className={styles.noteTitle}>{copy.title}</h2>
          <ol role="list" className={styles.endnoteList}>
            {rows}
          </ol>
        </section>
      )}
      {(failed || goBack) && (
        <div className="fixed bottom-[max(var(--safe-area-bottom,0px),calc(var(--book-dock-offset,0px)+0.5rem))] left-3 z-[103] max-w-[calc(100%-1.5rem)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-2 text-ink-primary">
          {failed && (
            <span className={styles.noteSource} role="status">
              {copy.missingReference}
            </span>
          )}
          {goBack && (
            <button type="button" className={styles.noteAction} onClick={goBack}>
              {returnLabel}
            </button>
          )}
        </div>
      )}
    </>
  );
}
