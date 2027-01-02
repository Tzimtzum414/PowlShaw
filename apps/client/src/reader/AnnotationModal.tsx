import { useEffect, useState, type ReactNode } from "react";
import type {
  ReaderAnnotationBody,
  ReaderInlineTargetCandidate,
  ReaderInternalTarget,
} from "@powlshaw/contracts";
import { NoteCandidatePicker, NoteDialog, noteHeading } from "./NoteCandidatePicker";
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
  /** Pass null when the association is missing. Legacy groups go through the picker first. */
  readonly candidate?: AnnotationModalCandidate | null;
  readonly candidates?: readonly AnnotationModalCandidate[];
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
const action = "reader-action min-h-[44px] min-w-[44px]";
const unselectable = { userSelect: "none", WebkitUserSelect: "none" } as const;

export function AnnotationModal({ open = true, ...props }: AnnotationModalProps) {
  return open ? <NoteSession {...props} /> : null;
}

// Legacy index entries have an exact excerpt and a printed page, but no note body.
// Never promote an ambiguous annotation or a masked excerpt to a direct jump.
function indexPage(item: AnnotationModalCandidate) {
  const { target, source, excerpt } = item;
  if (
    target?.type !== "text" ||
    !item.printedPageLabel?.trim() ||
    !source?.trim() ||
    !excerpt?.trim() ||
    excerpt !== target.exact ||
    item.label ||
    item.body ||
    item.paragraphs?.length ||
    item.runs?.length ||
    item.trustedMarker ||
    item.request ||
    item.definitionLocation ||
    item.missingReason ||
    (item.previewKind && item.previewKind !== "excerpt") ||
    (item.resolution && item.resolution !== "confirmed") ||
    !noteTextTarget(target, undefined, undefined) ||
    getNoteContent(item).hasHeimu
  )
    return;
  return { item, target, source, excerpt };
}

function NoteSession({ candidate, candidates, ...props }: AnnotationModalProps) {
  const [selection, setSelection] = useState<{
    choices: readonly AnnotationModalCandidate[];
    item: AnnotationModalCandidate;
  }>();
  const choices = candidate === undefined ? candidates : undefined;
  const multiple = !!choices && choices.length > 1;
  const masked = !!(
    props.hasHeimu ||
    props.originalNote?.includes("[黑幕]") ||
    String(props.marker).includes("[黑幕]")
  );
  const selected = selection && selection.choices === choices ? selection.item : undefined;
  if (multiple && !selected) {
    if (
      !masked &&
      !props.originalNote &&
      props.marker == null &&
      (props.title === "索引" ||
        (!props.title &&
          choices.every(
            (item) =>
              item.target?.type === "text" &&
              item.source === item.target.chapterKey &&
              item.printedPageLabel === choices[0]?.printedPageLabel,
          )))
    ) {
      const pages = choices.map(indexPage);
      if (pages.every((page) => page !== undefined)) {
        return (
          <NoteDialog heading="索引" trigger={props.trigger} onClose={props.onClose}>
            <ul className="m-0 list-none p-0">
              {pages.map(({ item, target, source, excerpt }) => (
                <li key={item.id}>
                  <button
                    type="button"
                    className={`${action} w-full text-start`}
                    onClick={(event) => {
                      event.currentTarget.closest("dialog")?.close();
                      props.onViewOriginal(target, item);
                    }}
                  >
                    {source} · {item.printedPageLabel} · {excerpt} · 查看原文
                  </button>
                </li>
              ))}
            </ul>
          </NoteDialog>
        );
      }
    }
    return (
      <NoteCandidatePicker
        trigger={props.trigger}
        candidates={choices}
        hasHeimu={masked}
        onSelect={(item) => setSelection({ choices, item })}
        onClose={props.onClose}
      />
    );
  }

  const item = multiple ? selected : (candidate ?? choices?.[0]);
  // A legacy container without individual choices is not itself a definition.
  const ambiguous =
    item?.previewKind === "candidates" ||
    item?.resolution === "ambiguous" ||
    item?.missingReason === "ambiguous";
  const unresolved = ambiguous || item?.resolution === "unavailable";
  return (
    <AnnotationCard
      {...props}
      key={JSON.stringify([item?.id, item?.semanticGeneration, item?.request])}
      candidate={unresolved ? null : (item ?? null)}
      hasHeimu={masked}
      fromPicker={multiple || ambiguous}
    />
  );
}

function AnnotationCard({
  title = "注释",
  marker,
  originalNote,
  hasHeimu,
  candidate: item,
  fromPicker,
  trigger,
  onClose,
  onViewOriginal,
  onReparse,
  reparsing,
}: Omit<AnnotationModalProps, "candidate" | "candidates"> & {
  candidate: AnnotationModalCandidate | null;
  fromPicker: boolean;
}) {
  const [reveal, setReveal] = useState<{
    item: AnnotationModalCandidate | null;
    original: string | undefined;
  }>();
  const [result, setResult] = useState<{
    item: AnnotationModalCandidate;
    body: ReaderAnnotationBody | undefined;
  }>();
  const stale =
    item?.missingReason === "stale" ||
    (item?.request &&
      item.semanticGeneration !== undefined &&
      item.semanticGeneration !== item.request.semanticGeneration);
  const local = item && !stale ? getNoteContent(item, undefined, true) : undefined;
  const loaded = !stale && result?.item === item ? result.body : undefined;
  const full = loaded && getNoteContent(loaded, undefined, true);
  const revealed = reveal && reveal.item === item && reveal.original === originalNote;
  const covered =
    !revealed &&
    (hasHeimu || item?.trustedMarker?.includes("[黑幕]") || local?.hasHeimu || full?.hasHeimu);
  const request = !covered && !stale ? item?.request : undefined;
  const loading = request && result?.item !== item;
  useEffect(() => {
    if (!item || !request || result?.item === item) return;
    const controller = new AbortController();
    const finish = (body?: ReaderAnnotationBody) => {
      if (!controller.signal.aborted) setResult({ item, body });
    };
    void loadNoteContent(request, controller.signal).then(finish, () => finish());
    return () => controller.abort();
  }, [item, request, result]);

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

  // Adjacent markers must not inherit the first marker's number or original text.
  const resolvedMarker = item?.trustedMarker ?? (fromPicker ? undefined : marker);
  const heading = noteHeading(title, covered || stale ? undefined : resolvedMarker);
  const headingText = (
    <>
      {heading.title}
      {heading.marker && <span style={{ color: noteInk }}> [{heading.marker}]</span>}
    </>
  );
  const complete = !!full?.text && !full.missing && !full.truncated;
  const original = fromPicker ? "" : noteLiteral(originalNote);
  const body =
    full && (complete || full.text.length > (local?.text.length ?? 0))
      ? full.text
      : local?.text || (revealed && !stale && item?.revealText?.()) || original;
  const target =
    item?.target?.type === "text"
      ? noteTextTarget(item.target, undefined, undefined)
      : item?.target;
  const invalid =
    stale ||
    (!!item?.target && !target) ||
    item?.missingReason === "target_missing" ||
    item?.missingReason === "invalid_anchor";
  const partial = !complete && (local?.truncated || full?.truncated);
  const missing =
    !item ||
    invalid ||
    (!body && !item.media) ||
    partial ||
    (!complete && (local?.missing || item.missingReason || item.resolution === "unavailable"));

  return (
    <NoteDialog heading={headingText} trigger={trigger} onClose={onClose}>
      {covered ? (
        <button
          type="button"
          className={action}
          onClick={() => setReveal({ item, original: originalNote })}
        >
          此处含手动黑幕内容，点按揭开
        </button>
      ) : loading ? (
        <p role="status" style={unselectable}>
          正在读取完整注文…
        </p>
      ) : (
        <>
          {!stale && item?.media}
          {body && (missing ? <Original text={body} /> : <p className="m-0">{body}</p>)}
          {missing && (
            <Missing original={!!body} partial={!!body && !!partial}>
              {recovery}
            </Missing>
          )}
          {item && target && !invalid && (
            <button
              type="button"
              className={action}
              style={{ color: noteInk }}
              onClick={(event) => {
                event.currentTarget.closest("dialog")?.close();
                onViewOriginal(target, item);
              }}
            >
              查看原文
            </button>
          )}
        </>
      )}
    </NoteDialog>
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
            ? "未找到对应注文。已保留未能匹配的原注。"
            : "未找到对应注文，请重新解析。"}
      </p>
      {children}
    </div>
  );
}
