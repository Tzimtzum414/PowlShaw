import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Icon, Stamp, WarmDrawer } from "@/components/primitives";
import { useBackHandler } from "@/ports/client-port";
import type { PowlshawBulletinItem } from "@/ports/types";

type BulletinsSheetProps = {
  readonly items: readonly PowlshawBulletinItem[];
  readonly loadState?: "ready" | "error";
  readonly isOffline?: boolean;
};

type BulletinBlock =
  | { kind: "heading"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string };

function parseBulletinBlocks(raw: string): BulletinBlock[] {
  const normalized = raw.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const blocks: BulletinBlock[] = [];
  let listItems: string[] = [];
  let paraLines: string[] = [];

  const flushList = () => {
    if (listItems.length) {
      blocks.push({ kind: "list", items: listItems });
      listItems = [];
    }
  };
  const flushPara = () => {
    if (paraLines.length) {
      blocks.push({ kind: "paragraph", text: paraLines.join("\n") });
      paraLines = [];
    }
  };

  for (const line of normalized.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      flushPara();
      continue;
    }
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      flushList();
      flushPara();
      blocks.push({ kind: "heading", text: headingMatch[1]!.trim() });
      continue;
    }
    const listMatch = /^(?:[-*•]|(?:\d+\.))\s+(.+)$/.exec(trimmed);
    if (listMatch) {
      flushPara();
      listItems.push(listMatch[1]!.trim());
      continue;
    }
    flushList();
    paraLines.push(trimmed);
  }
  flushList();
  flushPara();
  return blocks;
}

function BulletinListEntry({ text }: { text: string }) {
  // Bold short editorial lead-ins like "书架与阅读：..." without requiring raw markdown syntax.
  const lead = /^([^：:]{1,28}[：:])(\s*[\s\S]+)$/.exec(text);
  if (!lead) return <li className="ps-prose">{text}</li>;
  return (
    <li className="ps-prose">
      <strong className="ps-bulletin-lead">{lead[1]}</strong>
      {lead[2]}
    </li>
  );
}

function BulletinBody({ content }: { content: string }) {
  const blocks = parseBulletinBlocks(content);
  return (
    <div className="ps-bulletin-body">
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          return (
            <h4 key={index} className="ps-bulletin-subhead ps-display-title">
              {block.text}
            </h4>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={index} className="ps-bulletin-list">
              {block.items.map((entry, itemIndex) => (
                <BulletinListEntry key={itemIndex} text={entry} />
              ))}
            </ul>
          );
        }
        return (
          <p key={index} className="ps-bulletin-para ps-prose">
            {block.text}
          </p>
        );
      })}
    </div>
  );
}

export function BulletinsSheet({ items, loadState = "ready", isOffline }: BulletinsSheetProps) {
  const archive = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [browserOffline, setBrowserOffline] = useState(false);
  const close = () => setOpen(false);
  const ordered = [...items].sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.publishedAt.localeCompare(a.publishedAt),
  );
  const lead = ordered[0];
  const offline = isOffline ?? browserOffline;
  const emptyState = offline
    ? {
        icon: "wifi-off" as const,
        title: "当前离线",
        detail: "恢复连接后重新打开，可查看最新公告。",
      }
    : loadState === "error"
      ? {
          icon: "alert-circle" as const,
          title: "公告暂时无法加载",
          detail: "请稍后重试。",
        }
      : {
          icon: "bell" as const,
          title: "暂无公告",
          detail: "有新的公告时会显示在这里。",
        };
  const [dismissedId, setDismissedId] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage.getItem("powlshaw.bulletin.dismissed");
    } catch {
      return null;
    }
  });
  useEffect(() => {
    const updateOnlineState = () => setBrowserOffline(!window.navigator.onLine);
    updateOnlineState();
    window.addEventListener("online", updateOnlineState);
    window.addEventListener("offline", updateOnlineState);
    return () => {
      window.removeEventListener("online", updateOnlineState);
      window.removeEventListener("offline", updateOnlineState);
    };
  }, []);
  useBackHandler(open, close);
  const dismissed = lead && dismissedId === lead.id;
  function dismiss(event: MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    if (!lead) return;
    archive.current?.focus({ preventScroll: true });
    setDismissedId(lead.id);
    try {
      window.localStorage.setItem("powlshaw.bulletin.dismissed", lead.id);
    } catch {
      // The notice remains dismissible for this session when storage is unavailable.
    }
  }
  return (
    <>
      <div className="ps-bulletin-strip ps-ui-label" data-dismissed={dismissed || undefined}>
        <button
          type="button"
          ref={archive}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={
            dismissed ? "查看全部公告" : lead ? `查看公告：${lead.title}` : "查看公告状态"
          }
          onClick={() => setOpen(true)}
          className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent text-left text-[var(--ink-primary)] hover:bg-[var(--bg-whisper)]"
        >
          <Icon name="bell" size={14} className="shrink-0 text-[var(--accent-vermilion-ink)]" />
          <span className="shrink-0 text-[12px] tracking-[0.04em] text-[var(--accent-vermilion-ink)]">
            公告
          </span>
          {!dismissed && (
            <span className="ps-display-title min-w-0 flex-1 truncate text-[14px] text-[var(--ink-primary)]">
              {lead?.title ?? emptyState.title}
            </span>
          )}
          <Icon name="chevron-right" size={15} className="shrink-0 text-[var(--ink-muted)]" />
        </button>
        {lead && !dismissed && (
          <button
            type="button"
            aria-label="隐藏本条公告"
            className="ps-pressable grid min-h-11 min-w-11 shrink-0 place-items-center rounded-[5px] text-[var(--ink-muted)] hover:bg-[var(--bg-whisper)]"
            onClick={dismiss}
          >
            <Icon name="x" size={15} />
          </button>
        )}
      </div>
      <WarmDrawer
        title="公告与更新日志"
        presentation="reading"
        open={open}
        onClose={close}
        maxHeightClass="max-h-[88dvh]"
      >
        {ordered.length > 0 ? (
          <div className="ps-bulletin-ledger">
            {ordered.map((item) => (
              <article key={item.id} className="ps-bulletin-record">
                <div className="ps-bulletin-date">
                  {item.pinned && <Stamp tone="vermilion">置顶</Stamp>}
                  <time
                    className="ps-tabular text-[12px] text-[var(--ink-muted)]"
                    dateTime={item.publishedAt}
                  >
                    {item.publishedAt.slice(0, 10)}
                  </time>
                </div>
                <div className="min-w-0">
                  <h3 className="ps-display-title mt-0 mb-2 text-[19px] [overflow-wrap:anywhere]">
                    {item.title}
                  </h3>
                  {item.title.trim() !== (item.body || item.summary).trim() && (
                    <BulletinBody content={item.body || item.summary} />
                  )}
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div
            role={loadState === "error" && !offline ? "alert" : "status"}
            className="flex flex-col items-center px-4 py-10 text-center"
          >
            <Icon name={emptyState.icon} size={18} className="mb-3 text-[var(--ink-muted)]" />
            <p className="ps-ui-label m-0 text-[var(--ink-primary)]">{emptyState.title}</p>
            <p className="ps-prose mt-2 mb-0 text-[14px] text-[var(--ink-muted)]">
              {emptyState.detail}
            </p>
          </div>
        )}
      </WarmDrawer>
    </>
  );
}
