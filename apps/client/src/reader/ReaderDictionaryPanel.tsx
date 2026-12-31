import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Icon } from "@/components/primitives";
import { getClientPort } from "@/ports/client-port";
import type { DictionaryLookupResponse } from "@/ports/types";

export interface ReaderDictionaryPanelProps {
  readonly term: string;
  readonly refreshKey?: number;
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
 * Strips scripts, styles, handlers, and external links.
 */
export function dictionaryLinkTerm(href: string | null): string | null {
  if (!href?.startsWith("entry://")) return null;
  try {
    const word = decodeURIComponent(href.slice(8)).trim();
    if (
      !word ||
      word.length > 512 ||
      /^(?:[a-z][a-z0-9+.\-]*:|[\\/]{2})/i.test(word) ||
      word.includes("://") ||
      Array.from(word).some((ch) => ch.charCodeAt(0) < 32)
    )
      return null;
    return word;
  } catch {
    return null;
  }
}

function renderSafeDictNodes(html: string, lookup: (term: string) => void): ReactNode {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(
    "<template>" + html.replace(/<\/template\b/gi, "&lt;/template") + "</template>",
    "text/html",
  );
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
    if (tag === "a") {
      const word = dictionaryLinkTerm(el.getAttribute("href"));
      if (word)
        return (
          <button
            key={++keyCounter}
            type="button"
            className="ps-ui-label min-h-[44px] min-w-[44px] text-[var(--ink-primary)] underline underline-offset-4"
            onClick={() => lookup(word)}
          >
            {children.length ? children : word}
          </button>
        );
      return <span key={++keyCounter}>{children}</span>;
    }
    if (tag === "br") return <br key={++keyCounter} />;
    if (tag === "hr") return <hr key={++keyCounter} className="my-2 border-[var(--border-hair)]" />;
    if (!ALLOWED_DICT_TAGS.has(tag)) {
      return <span key={++keyCounter}>{children}</span>;
    }
    const Tag = tag as "span";
    return <Tag key={++keyCounter}>{children}</Tag>;
  }

  return Array.from(doc.querySelector("template")?.content.childNodes ?? [], convert);
}

const DictionaryEntryBody = memo(function DictionaryEntryBody({
  html,
  lookup,
}: {
  readonly html: string;
  readonly lookup: (term: string) => void;
}) {
  const nodes = useMemo(() => renderSafeDictNodes(html, lookup), [html, lookup]);
  return (
    <div className="reader-dict-entry ps-prose text-[14px] leading-[1.7] text-[var(--ink-primary)]">
      {nodes}
    </div>
  );
});

export function dictionaryTabs(entries: DictionaryLookupResponse["entries"]) {
  return Array.from(new Map(entries.map((entry) => [entry.dictionaryId, entry])).values());
}

export function ReaderDictionaryPanel({
  term,
  refreshKey = 0,
  onSelectTerm,
  onOpenSystemLookup,
  onOpenDictionarySettings,
  onNotify,
}: ReaderDictionaryPanelProps) {
  const port = getClientPort();
  const [query, setQuery] = useState(term);
  const [tab, setTab] = useState<string | null>(null);
  const [history, setHistory] = useState<{ word: string; tab: string | null }[]>([]);
  const lookup = useCallback(
    (word: string) => {
      if (word === query) return;
      setHistory((stack) => [...stack, { word: query, tab }]);
      setTab(null);
      setQuery(word);
      onSelectTerm?.(word);
    },
    [onSelectTerm, query, tab],
  );
  function backTerm() {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory((stack) => stack.slice(0, -1));
    setTab(previous.tab);
    setQuery(previous.word);
    onSelectTerm?.(previous.word);
  }
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<DictionaryLookupResponse | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const clean = query.trim();
    setResponse(null);
    if (!clean || !port.lookupDictionary) {
      setLoading(false);
      setError(false);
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
  }, [port, query, refreshKey]);

  const uniqueDictionaries = dictionaryTabs(response?.entries ?? []);
  const activeId =
    uniqueDictionaries.find((entry) => entry.dictionaryId === tab)?.dictionaryId ??
    uniqueDictionaries[0]?.dictionaryId;

  return (
    <section
      className="mb-5 flex flex-col gap-3"
      aria-label="词典释义"
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      {history.length > 0 && (
        <button
          type="button"
          className="reader-action ps-ui-label min-h-[44px] self-start text-[var(--ink-secondary)]"
          onClick={backTerm}
        >
          <Icon name="arrow-left" size={15} />
          返回上一词
        </button>
      )}
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="ps-display-title m-0 min-w-0 wrap-anywhere text-[18px] text-[var(--ink-primary)]">
          {query}
        </h3>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="reader-action ps-ui-label min-h-[44px] px-2 text-[12.5px] text-[var(--ink-secondary)]"
            onClick={async () => {
              if (
                !(await (onOpenSystemLookup?.(query) ?? port.openSystemDictionary(query)).catch(
                  () => false,
                ))
              ) {
                onNotify("当前设备无法打开系统词典");
              }
            }}
          >
            系统词典
          </button>
          {onOpenDictionarySettings && (
            <button
              type="button"
              className="reader-action ps-ui-label min-h-[44px] px-2 text-[12.5px] text-[var(--ink-secondary)]"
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
          {uniqueDictionaries.length > 1 && (
            <div role="group" aria-label="选择词典" className="flex flex-wrap gap-2 py-2">
              {uniqueDictionaries.map((entry) => (
                <button
                  type="button"
                  key={entry.dictionaryId}
                  className="ps-choice min-h-[44px] max-w-full wrap-anywhere"
                  data-local="true"
                  aria-pressed={activeId === entry.dictionaryId}
                  onClick={() => setTab(entry.dictionaryId)}
                >
                  {entry.dictionaryName}
                </button>
              ))}
            </div>
          )}
          {response.entries
            .filter((entry) => entry.dictionaryId === activeId)
            .map((entry, idx) => (
              <article key={`${entry.dictionaryId}-${idx}`} className="py-3">
                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                  <strong className="text-[14px] font-semibold text-[var(--ink-primary)]">
                    {entry.headword}
                    {entry.matchedLemma && (
                      <span className="ps-ui-label ml-1.5 rounded-full bg-[var(--bg-whisper)] px-2 py-1 text-[12px] text-[var(--ink-primary)]">
                        原形
                      </span>
                    )}
                  </strong>
                  <span className="ps-ui-label text-[12px] wrap-anywhere text-[var(--ink-secondary)]">
                    {entry.dictionaryName}
                  </span>
                </div>
                {entry.definitionHtml ? (
                  <DictionaryEntryBody html={entry.definitionHtml} lookup={lookup} />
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
            本地词典未查到该词条。可点击上方「管理词典」或前往「我的 → 离线词典管理」导入
            StarDict、MDict 或词表。
          </p>
        </div>
      )}

      {!loading && response && response.suggestions.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">相近词：</span>
          {Array.from(new Set(response.suggestions))
            .slice(0, 6)
            .map((word) => (
              <button
                key={word}
                type="button"
                className="ps-choice ps-choice--compact min-h-[44px] text-[12px]"
                data-local="true"
                onClick={() => lookup(word)}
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
