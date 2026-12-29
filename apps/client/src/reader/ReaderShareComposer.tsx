import { useState } from "react";
import { WarmSwitch } from "@/components/primitives";
import { circlePolicyBits, isProgressPercent } from "@/ports/client-port";
import type { ShelfBook } from "@/ports/types";
import {
  salonExcerptSeed,
  type SharePost,
  type ShareResult,
  type ShareTicket,
} from "./readerShare";

function cleanAuthor(name: string): string {
  const author = name.trim();
  return author === "未知作者" || author === "Unknown author" ? "" : author;
}

function visibleText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").trim();
}

function hasNul(raw: string): boolean {
  return raw.includes("\0");
}

export function ReaderShareComposer({
  ticket,
  book,
  offline,
  onCancel,
  onPublish,
}: {
  readonly ticket: ShareTicket;
  readonly book: ShelfBook;
  readonly offline: boolean;
  readonly onCancel: () => void;
  readonly onPublish: (ticket: ShareTicket, post: SharePost) => Promise<ShareResult>;
}) {
  const isCircle = ticket.destination === "circle";
  const [quote, setQuote] = useState(ticket.quote);
  const [comment, setComment] = useState("");
  const [shareTitle, setShareTitle] = useState(true);
  const [shareAuthor, setShareAuthor] = useState(true);
  const [shareProgress, setShareProgress] = useState(false);
  const [salonTitle, setSalonTitle] = useState("");
  const [salonBody, setSalonBody] = useState(() =>
    salonExcerptSeed(ticket.quote, ticket.bookTitle),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const author = cleanAuthor(book.author);
  const progress = book.progressPercent;
  const includeProgress = shareProgress && isProgressPercent(progress);
  const policyMask =
    (shareTitle ? circlePolicyBits.title : 0) |
    (shareAuthor ? circlePolicyBits.author : 0) |
    (includeProgress ? circlePolicyBits.progress : 0);

  const quoteText = visibleText(quote);
  const commentary = visibleText(comment);
  const quoteChars = Array.from(quoteText).length;
  const commentChars = Array.from(commentary).length;
  const bodyText = visibleText(salonBody);
  const titleText = visibleText(salonTitle);

  const circleValidation =
    hasNul(quote) || hasNul(comment)
      ? "内容含有无效字符。"
      : !policyMask
        ? "请至少选择一项公开信息。"
        : quoteChars > 300
          ? "摘句请控制在 300 字以内。"
          : commentChars > 1000
            ? "短评请控制在 1000 字以内。"
            : !quoteText && !commentary
              ? "请填写摘句或短评。"
              : "";

  const salonValidation =
    hasNul(salonTitle) || hasNul(salonBody)
      ? "内容含有无效字符。"
      : !bodyText
        ? "请填写随笔正文。"
        : "";

  const validationError = offline
    ? "当前处于离线状态，联网后即可发布。"
    : isCircle
      ? circleValidation
      : salonValidation;
  const canSubmit = !pending && !validationError;

  async function handleSubmit() {
    if (!canSubmit) return;
    setPending(true);
    setError("");
    const post: SharePost = isCircle
      ? {
          destination: "circle",
          input: {
            bookId: book.id,
            bookTitle: shareTitle ? book.title : "",
            bookAuthor: shareAuthor ? author : "",
            ...(includeProgress ? { progressPercent: progress } : {}),
            quoteText,
            commentary,
            policyMask,
          },
        }
      : {
          destination: "salon",
          input: {
            title: titleText,
            body: bodyText,
            categoryLabel: "随笔",
          },
        };

    const result = await onPublish(ticket, post);
    setPending(false);
    if (result === "pending") {
      setError("尚未发布，请联网后重试。");
    } else if (result === "failed") {
      setError("发布未能完成，请稍后重试。");
    }
  }

  return (
    <form
      className="flex flex-col gap-3 py-1"
      aria-busy={pending}
      onSubmit={(e) => {
        e.preventDefault();
        void handleSubmit();
      }}
    >
      <div className="ps-ui-label flex items-center justify-between gap-2 rounded-[var(--ps-radius-control)] bg-[var(--bg-whisper)] px-3 py-2 text-[13px] text-[var(--ink-secondary)]">
        <span className="truncate">
          《{book.title}》{author ? ` · ${author}` : ""}
        </span>
        <span className="shrink-0 text-[12px]">发布后留在当前页</span>
      </div>

      <fieldset
        disabled={pending}
        className="ps-ui-label m-0 grid min-w-0 gap-3 border-0 p-0 text-[13px]"
      >
        {isCircle ? (
          <>
            <label className="grid gap-1">
              <span>摘句（{quoteChars} / 300）</span>
              <textarea
                className="reader-field min-h-[88px] resize-y text-[15px] leading-relaxed"
                value={quote}
                maxLength={400}
                onChange={(e) => {
                  setQuote(e.currentTarget.value);
                  setError("");
                }}
              />
            </label>
            <label className="grid gap-1">
              <span>短评（{commentChars} / 1000，选填）</span>
              <textarea
                className="reader-field min-h-[84px] resize-y text-[15px] leading-relaxed"
                placeholder="写下此刻的想法…"
                value={comment}
                maxLength={1200}
                onChange={(e) => {
                  setComment(e.currentTarget.value);
                  setError("");
                }}
              />
            </label>
            <div className="divide-y divide-[var(--border-hair)] border-t border-[var(--border-hair)]">
              <WarmSwitch
                className="min-h-[44px]"
                label="公开书名"
                checked={shareTitle}
                onCheckedChange={setShareTitle}
              />
              {author && (
                <WarmSwitch
                  className="min-h-[44px]"
                  label="公开作者"
                  checked={shareAuthor}
                  onCheckedChange={setShareAuthor}
                />
              )}
              {isProgressPercent(progress) && (
                <WarmSwitch
                  className="min-h-[44px]"
                  label={`公开阅读进度（${Math.round(progress)}%）`}
                  checked={shareProgress}
                  onCheckedChange={setShareProgress}
                />
              )}
            </div>
          </>
        ) : (
          <>
            <label className="grid gap-1">
              <span>标题（选填）</span>
              <input
                type="text"
                className="reader-field"
                value={salonTitle}
                maxLength={160}
                placeholder="给这篇随笔起个题目"
                onChange={(e) => {
                  setSalonTitle(e.currentTarget.value);
                  setError("");
                }}
              />
            </label>
            <label className="grid gap-1">
              <span>正文</span>
              <textarea
                className="reader-field min-h-[150px] resize-y text-[15px] leading-relaxed"
                value={salonBody}
                onChange={(e) => {
                  setSalonBody(e.currentTarget.value);
                  setError("");
                }}
              />
            </label>
          </>
        )}
      </fieldset>

      {(error ||
        (validationError &&
          !pending &&
          (offline || quoteChars > 300 || commentChars > 1000 || !policyMask))) && (
        <p role="alert" className="ps-ui-label m-0 text-[13px] text-[var(--accent-vermilion-ink)]">
          {error || validationError}
        </p>
      )}

      <div className="flex items-center justify-end gap-3 border-t border-[var(--border-hair)] pt-3">
        <button
          type="button"
          className="reader-action min-h-[44px] min-w-[44px] px-4"
          onClick={onCancel}
        >
          返回阅读
        </button>
        <button
          type="submit"
          className="ps-cta ps-cta--compact min-h-[44px] px-5"
          disabled={!canSubmit}
        >
          {pending ? "发布中…" : isCircle ? "发布到书友圈" : "发布随笔"}
        </button>
      </div>
    </form>
  );
}
