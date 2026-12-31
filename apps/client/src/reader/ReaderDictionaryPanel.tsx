import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { Icon } from "@/components/primitives";
import { getClientPort } from "@/ports/client-port";
import type { DictionaryLookupResponse } from "@/ports/types";

export interface ReaderDictionaryPanelProps {
  readonly term: string;
  readonly onSelectTerm?: (nextTerm: string) => void;
  readonly onOpenSystemLookup?: ((term: string) => Promise<boolean>) | undefined;
  readonly onOpenDictionarySettings?: (() => void) | undefined;
  readonly onNotify: (message: string) => void;
}

const ALLOWED_DICT_TAGS = new Set([
  "p",
  "div",
  "span",
  "br",
  "b",
  "strong",
  "i",
  "em",
  "u",
  "small",
  "sup",
  "sub",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "blockquote",
  "hr",
]);

/**
 * Defense-in-depth client-side React tree renderer for dictionary HTML.
 * Never uses dangerouslySetInnerHTML; strips scripts, styles, handlers, and external links.
 */
function renderSafeDictNodes(html: string): ReactNode {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  let keyCounter = 0;

  function convert(node: ChildNode): ReactNode {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (
      tag === "script" ||
      tag === "style" ||
      tag === "iframe" ||
      tag === "object" ||
      tag === "svg"
    ) {
      return null;
    }
    const children = Array.from(el.childNodes, convert).filter((item) => item !== null);
    if (tag === "br") return <br key={++keyCounter} />;
    if (tag === "hr") return <hr key={++keyCounter} className="my-2 border-[var(--border-hair)]" />;
    if (!ALLOWED_DICT_TAGS.has(tag)) {
      return <span key={++keyCounter}>{children}</span>;
    }
    const Tag = tag as "span";
    return <Tag key={++keyCounter}>{children}</Tag>;
  }

  return Array.from(doc.body.childNodes, convert);
}

const DictionaryEntryBody = memo(function DictionaryEntryBody({ html }: { readonly html: string }) {
  const nodes = useMemo(() => renderSafeDictNodes(html), [html]);
  return (
    <div className="reader-dict-entry ps-prose text-[14px] leading-[1.7] text-[var(--ink-primary)]">
      {nodes}
    </div>
  );
});

export function ReaderDictionaryPanel({
  term,
  onSelectTerm,
  onOpenSystemLookup,
  onOpenDictionarySettings,
  onNotify,
}: ReaderDictionaryPanelProps) {
  const port = getClientPort();
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<DictionaryLookupResponse | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const clean = term.trim();
    if (!clean || !port.lookupDictionary) {
      setResponse(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(false);
    void port
      .lookupDictionary(clean, undefined, 16)
      .then((res) => {
        if (active) setResponse(res);
      })
      .catch(() => {
        if (active) setError(true);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [port, term]);

  return (
    <section className="mb-5 flex flex-col gap-3" aria-label="词典释义">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="ps-display-title m-0 break-words text-[18px] text-[var(--ink-primary)]">
          {term}
        </h3>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenSystemLookup && (
            <button
              type="button"
              className="reader-action px-2 text-[12.5px] text-[var(--ink-secondary)]"
              onClick={async () => {
                if (!(await onOpenSystemLookup(term))) {
                  onNotify("当前设备无法打开系统词典");
                }
              }}
            >
              系统词典
            </button>
          )}
          {onOpenDictionarySettings && (
            <button
              type="button"
              className="reader-action px-2 text-[12.5px] text-[var(--ink-secondary)]"
              onClick={onOpenDictionarySettings}
            >
              管理词典
            </button>
          )}
        </div>
      </div>

      {loading && (
        <p className="ps-ui-label m-0 text-[13px] text-[var(--ink-secondary)]" role="status">
          正在查询本地词典…
        </p>
      )}

      {!loading && error && (
        <p className="ps-ui-label m-0 text-[13px] text-[var(--accent-vermilion-ink)]" role="alert">
          本地词典查询失败，可改用系统词典。
        </p>
      )}

      {!loading && !error && response && response.entries.length > 0 && (
        <div className="flex flex-col divide-y divide-[var(--border-hair)] border-y border-[var(--border-hair)]">
          {response.entries.map((entry, idx) => (
            <article key={`${entry.dictionaryId}-${idx}`} className="py-3">
              <div className="mb-1.5 flex items-baseline justify-between gap-2">
                <strong className="text-[14px] font-semibold text-[var(--ink-primary)]">
                  {entry.headword}
                  {entry.matchedLemma && entry.matchedLemma !== entry.headword && (
                    <span className="ml-1.5 text-[12px] font-normal text-[var(--ink-secondary)]">
                      （词根：{entry.matchedLemma}）
                    </span>
                  )}
                </strong>
                <span className="ps-ui-label shrink-0 text-[12px] text-[var(--ink-muted)]">
                  {entry.dictionaryName}
                </span>
              </div>
              {entry.definitionHtml ? (
                <DictionaryEntryBody html={entry.definitionHtml} />
              ) : (
                <p className="ps-prose m-0 whitespace-pre-wrap text-[14px] leading-[1.7] text-[var(--ink-primary)]">
                  {entry.definitionText}
                </p>
              )}
            </article>
          ))}
        </div>
      )}

      {!loading && !error && (!response || response.entries.length === 0) && (
        <div className="rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] px-3 py-2.5">
          <p className="ps-ui-label m-0 text-[13px] text-[var(--ink-secondary)]">
            本地词典未查到该词条。
            {onOpenDictionarySettings
              ? "可在「设置 → 离线词典管理」导入 StarDict 或 MDict 词典。"
              : ""}
          </p>
        </div>
      )}

      {!loading && response && response.suggestions.length > 0 && onSelectTerm && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="ps-ui-label text-[12px] text-[var(--ink-muted)]">相近词：</span>
          {response.suggestions.slice(0, 6).map((word) => (
            <button
              key={word}
              type="button"
              className="ps-choice ps-choice--compact min-h-[44px] text-[12px]"
              data-local="true"
              onClick={() => onSelectTerm(word)}
            >
              <Icon name="search" size={12} />
              <span>{word}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
