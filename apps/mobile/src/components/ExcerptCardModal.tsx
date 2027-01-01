/*
 * Refactoring UI Step 1-3 Constraint Brief (ExcerptCardModal):
 * - Content Ranking: Primary = Live 560px landscape excerpt card preview (`素纸刊页 / 朱砂批笺 / 墨砚夜读 / 青瓷清笺`) | Secondary = 4-style selector & Save/Share buttons
 * - Strict V2.3 Rule (`U8 / A4`): Daily excerpt cards strictly keep 4 landscape styles (`560px`), never forked into 3:4 portrait (reserved for Ex-Libris colophon)
 * - Modern Web Guidance: Native modal `<dialog>` with `overscroll-behavior: contain` and `>=44x44px` controls
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ArictiaButton, Icon } from "@/components/primitives";
import {
  EXCERPT_STYLE_LIST,
  renderExcerptPreview,
  saveOrDownloadBlob,
  type ExcerptCardStyle,
} from "@/stats/exlibris-export";
import type { MobileExcerptColumns } from "@/stats/excerpt-layout";

const columnKey = "ps:mobile:excerpt:columns:v1";
function initialColumns(): MobileExcerptColumns {
  try {
    const value = localStorage.getItem(columnKey);
    if (value === "single" || value === "double") return value;
  } catch {
    // Storage may be disabled in a private WebView.
  }
  return "auto";
}

const COLUMN_OPTIONS = [
  { key: "auto", label: "自动" },
  { key: "single", label: "单栏" },
  { key: "double", label: "双栏" },
] as const;

function choiceStyle(active: boolean) {
  return {
    backgroundColor: active ? "var(--bg-sheet)" : "var(--bg-whisper)",
    border: active ? "1.5px solid var(--ink-primary)" : "1px solid var(--border-hair)",
    color: active ? "var(--ink-primary)" : "var(--ink-muted)",
  };
}

export function ExcerptCardModal({
  quote,
  bookTitle,
  author,
  note,
  onClose,
}: Readonly<{
  quote: string;
  bookTitle: string;
  author: string;
  note?: string;
  onClose: () => void;
}>) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pressedOutsideRef = useRef(false);
  const [style, setStyle] = useState<ExcerptCardStyle>("washi");
  const [zoomed, setZoomed] = useState(false);
  const [columns, setColumns] = useState<MobileExcerptColumns>(initialColumns);
  const [saveStatus, setSaveStatus] = useState<"idle" | "saved" | "cancelled" | "error">("idle");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const handleCancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    dialog.addEventListener("cancel", handleCancel);
    return () => {
      dialog.removeEventListener("cancel", handleCancel);
      if (dialog.open) dialog.close();
    };
  }, [onClose]);

  const options = useMemo(
    () => ({ style, columns, quote, bookTitle, author, ...(note ? { note } : {}) }),
    [style, columns, quote, bookTitle, author, note],
  );
  const [preview, setPreview] = useState<{
    options: typeof options;
    image?: { blob: Blob; url: string; truncated: boolean };
  }>();
  const current = preview?.options === options ? preview : undefined;
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    void renderExcerptPreview(options)
      .then(({ blob, truncated }) => {
        if (!active) return;
        url = URL.createObjectURL(blob);
        setPreview({ options, image: { blob, url, truncated } });
      })
      .catch(() => {
        if (active) setPreview({ options });
      });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [options]);

  const handleSave = async () => {
    if (!current?.image) return;
    setSaveStatus("idle");
    try {
      const { blob } = current.image;
      const outcome = await saveOrDownloadBlob(blob, `powlshaw-excerpt-${style}.png`, bookTitle);
      setSaveStatus(outcome === "saved" ? "saved" : "cancelled");
      window.setTimeout(() => setSaveStatus("idle"), 2000);
    } catch {
      setSaveStatus("error");
      window.setTimeout(() => setSaveStatus("idle"), 2400);
    }
  };

  const isOutsideCard = (e: React.PointerEvent<HTMLDialogElement>) => {
    const panel = dialogRef.current?.firstElementChild as HTMLElement | null;
    if (!panel) return false;
    const r = panel.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  return (
    <dialog
      ref={dialogRef}
      aria-label="生成书摘图"
      onPointerDown={(e) => {
        pressedOutsideRef.current = isOutsideCard(e);
      }}
      onPointerUp={(e) => {
        if (pressedOutsideRef.current && isOutsideCard(e)) onClose();
        pressedOutsideRef.current = false;
      }}
      className="fixed inset-0 flex h-dvh w-screen items-end justify-center bg-transparent p-0 sm:items-center sm:p-4"
    >
      <div className="flex max-h-[90dvh] min-w-0 w-full max-w-[600px] flex-col border border-[var(--border-control)] bg-[var(--bg-page)] text-[var(--ink-primary)]">
        <header className="flex min-h-[48px] shrink-0 items-center justify-between border-b border-[var(--border-hair)] px-4">
          <h2 className="m-0 font-[family-name:var(--font-display-serif)] text-[16px] font-normal">
            生成书摘图
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭书摘图弹窗"
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center border-0 bg-transparent text-[var(--ink-muted)] cursor-pointer"
          >
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="ps-drawer-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain gap-4 p-4">
          {current?.image ? (
            <div className="min-w-0 shrink-0 overflow-x-auto">
              <button
                type="button"
                aria-pressed={zoomed}
                aria-label="放大书摘图"
                aria-description={`《${bookTitle}》书摘图，${author || "佚名"}。\n${quote}${note ? "\n批注：" + note : ""}`}
                onClick={() => setZoomed((value) => !value)}
                className={
                  zoomed
                    ? "block w-[560px] cursor-zoom-out border-0 bg-transparent p-0"
                    : "mx-auto block w-full max-w-[560px] cursor-zoom-in border-0 bg-transparent p-0"
                }
              >
                <img className="block h-auto w-full" src={current.image.url} alt="" />
              </button>
            </div>
          ) : (
            <p role="status">
              {current ? "预览生成失败，请重新选择风格重试。" : "正在生成书摘图…"}
            </p>
          )}

          {current?.image?.truncated && (
            <p role="status" className="m-0 ps-ui-micro text-[var(--ink-muted)]">
              正文或批注过长，已在图中用省略号标出。
            </p>
          )}
          <div
            role="group"
            aria-label="列数"
            className="flex shrink-0 flex-wrap items-center gap-2"
          >
            <span className="ps-ui-micro">列数</span>
            <div className="grid flex-1 grid-cols-3 gap-2">
              {COLUMN_OPTIONS.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={columns === item.key}
                  onClick={() => {
                    setColumns(item.key);
                    try {
                      localStorage.setItem(columnKey, item.key);
                    } catch {
                      /* Session-only preference. */
                    }
                  }}
                  className="min-h-[44px] min-w-[44px] cursor-pointer px-1 ps-ui-micro"
                  style={choiceStyle(columns === item.key)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          <div
            role="group"
            aria-label="风格"
            className="grid shrink-0 grid-cols-2 gap-2 sm:grid-cols-4"
          >
            {EXCERPT_STYLE_LIST.map((item) => (
              <button
                key={item.key}
                type="button"
                aria-pressed={style === item.key}
                onClick={() => setStyle(item.key)}
                className="min-h-[44px] min-w-[44px] cursor-pointer px-2 ps-ui-micro"
                style={choiceStyle(style === item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <footer
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hair)] bg-[var(--bg-sheet)] px-4 py-3"
          style={{ paddingBottom: "calc(12px + var(--safe-area-bottom, 0px))" }}
        >
          <ArictiaButton disabled={!current?.image} tone="zone" onClick={() => void handleSave()}>
            {saveStatus === "saved"
              ? "已保存书摘图"
              : saveStatus === "cancelled"
                ? "已取消保存"
                : saveStatus === "error"
                  ? "保存失败，请重试"
                  : "保存图片"}
          </ArictiaButton>
          <span className="ps-ui-micro text-[var(--ink-muted)]">横排 560px @2× PNG</span>
        </footer>
      </div>
    </dialog>
  );
}
