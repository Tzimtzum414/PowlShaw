import { lazy, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { BrandMark, Icon, WarmDrawer, type ClientIconName } from "@/components/primitives";
import type { CoReadingViewProps } from "@/features/coreading/CoReadingView";
import type { PowlshawSpaceViewProps } from "@/features/powlshaw/PowlshawSpaceView";
import type { EditorialMedia } from "@/features/powlshaw/RichEditorialHtml";
import type { SalonTarget } from "@/features/powlshaw/SalonDetailDrawer";
import type { WorkTarget } from "@/features/powlshaw/libraryHistory";
import { useWishContext } from "@/features/wishlist/WishProvider";
import type { WishDrawerProps } from "@/features/wishlist/WishDrawer";
import type { WishSource } from "@/lib/useWishList";
import { desktopOs, useBackHandler } from "@/ports/client-port";

export type PrimaryTab = "shelf" | "coreading" | "powlshaw" | "profile";

const WishDrawer = lazy(() =>
  import("@/features/wishlist/WishDrawer").then(({ WishDrawer }) => ({ default: WishDrawer })),
);

export function ShellWishDrawer(props: Omit<WishDrawerProps, "items" | "onRemoveWish">) {
  const { items, removeWish } = useWishContext();
  useBackHandler(props.open, props.onClose);
  return <WishDrawer {...props} items={items} onRemoveWish={removeWish} />;
}

const CoReadingDetail = lazy(() =>
  import("@/features/coreading/CoReadingDetailDrawer").then(({ CoReadingDetailDrawer }) => ({
    default: CoReadingDetailDrawer,
  })),
);

export function CoReadingWishSource({
  source,
  view,
  onClose,
}: {
  source: Extract<WishSource, { kind: "coreading" | "booklist" }>;
  view: CoReadingViewProps;
  onClose: () => void;
}) {
  useBackHandler(source.kind === "booklist", onClose);
  if (source.kind === "coreading")
    return <CoReadingDetail book={source.book} view={view} onClose={onClose} />;
  const { entry } = source;
  return (
    <WarmDrawer open title={entry.listTitle || "书单"} presentation="reading" onClose={onClose}>
      <p className="ps-ui-label text-[13px] text-[var(--ink-secondary)]">{entry.authorName}</p>
      <p className="whitespace-pre-wrap">{entry.commentary}</p>
      <ol className="divide-y divide-[var(--border-hair)]">
        {entry.listItems?.map((item, index) => (
          <li key={index} className="py-3">
            <p className="ps-display-title">{item.title}</p>
            <p className="ps-ui-label text-[13px] text-[var(--ink-secondary)]">{item.author}</p>
            <p className="whitespace-pre-wrap">{item.recommendation}</p>
          </li>
        ))}
      </ol>
    </WarmDrawer>
  );
}

const WishWorkReader = lazy(async () => {
  const [{ LibraryWorkReader }, { readRecent, recordRecent }] = await Promise.all([
    import("@/features/powlshaw/LibraryWorkReader"),
    import("@/features/powlshaw/libraryHistory"),
  ]);
  return {
    default: function WorkReader(
      props: Omit<React.ComponentProps<typeof LibraryWorkReader>, "onOpened">,
    ) {
      return <LibraryWorkReader {...props} onOpened={(slug) => recordRecent(slug, readRecent())} />;
    },
  };
});

const WishPostDetail = lazy(async () => {
  const [{ SalonDetailDrawer }, { SalonWorkGuard }] = await Promise.all([
    import("@/features/powlshaw/SalonDetailDrawer"),
    import("@/features/powlshaw/SalonQuoteActions"),
  ]);
  return {
    default: function PostDetail(props: React.ComponentProps<typeof SalonDetailDrawer>) {
      return (
        <SalonWorkGuard value={props.view.isDeniedWork}>
          <SalonDetailDrawer {...props} />
        </SalonWorkGuard>
      );
    },
  };
});
const WishMedia = lazy(() =>
  import("@/features/powlshaw/RichEditorialHtml").then(({ EditorialMediaOverlay }) => ({
    default: EditorialMediaOverlay,
  })),
);

export function PowlshawWishSource({
  source,
  view,
  onClose,
}: {
  source: Extract<WishSource, { kind: "salon_collection" | "salon_work" }>;
  view: PowlshawSpaceViewProps;
  onClose: () => void;
}) {
  const [post, setPost] = useState<SalonTarget | null>(
    source.kind === "salon_collection"
      ? { id: source.post.id, kind: source.post.kind, post: source.post }
      : null,
  );
  const [work, setWork] = useState<WorkTarget | null>(
    source.kind === "salon_work" ? source.work : null,
  );
  const [media, setMedia] = useState<EditorialMedia | null>(null);
  if (work && !view.isDeniedWork?.(work.slug)) {
    return (
      <WishWorkReader
        key={JSON.stringify([work.slug, work.chapterSlug])}
        target={work}
        view={view}
        onRead={setWork}
        onFollow={(target) => {
          setWork(null);
          setPost(target);
        }}
        onClose={() => (post ? setWork(null) : onClose())}
      />
    );
  }
  if (!post) return null;
  return (
    <>
      <WishPostDetail
        key={post.id}
        target={post}
        summary={post.post}
        view={view}
        onLoaded={(full) => setPost({ ...post, post: full })}
        onMedia={setMedia}
        onRead={setWork}
        onClose={onClose}
      />
      {media && <WishMedia media={media} onClose={() => setMedia(null)} />}
    </>
  );
}

const PRIMARY_TABS: readonly {
  readonly key: PrimaryTab;
  readonly label: string;
  readonly icon: ClientIconName;
}[] = [
  { key: "shelf", label: "书架", icon: "library" },
  { key: "coreading", label: "共读", icon: "book-open" },
  { key: "powlshaw", label: "破晓", icon: "compass" },
  { key: "profile", label: "我的", icon: "user" },
];

export interface AppShellProps {
  readonly readerOpen?: boolean;
  readonly backgroundJobs?: ReactNode;
  readonly toastSlotRef?: Ref<HTMLDivElement>;
  readonly shelfSlotRef?: Ref<HTMLDivElement>;
  readonly tuckedCloudHint?: string;
  readonly onSelectProfile?: () => void;
  readonly focusProfileRef?: Ref<() => void>;
  readonly activeTab: PrimaryTab;
  readonly onSelectTab: (tab: PrimaryTab) => void;
  readonly isDark: boolean;
  readonly onToggleDark: () => void;
  readonly onQuickImport?: () => void;
  readonly onGlobalSearch: () => void;
  readonly unreadInboxCount?: number;
  readonly isDesktopTauri?: boolean;
  readonly onWindowMinimize?: () => void;
  readonly onWindowMaximize?: () => void;
  readonly onWindowClose?: () => void;
  readonly children: ReactNode;
}

/**
 * Five-Platform Responsive 4-Tab Navigation Shell (`D2`):
 * - Phone (`< 640px`): Warm 58px + `--ps-safe-bottom` bottom 4-tab bar (`书架 / 共读 / 破晓 / 我的`)
 * - Foldable / Tablet (`640..1023px`): 76px pure-paper left spine rail
 * - Desktop (`>= 1024px`): Collapsible 76px / 216px left sidebar + 38px integrated desktop titlebar
 * Strict breakpoint lock: `640px (sm)` / `1024px (lg)` / `1280px (xl)`.
 */
export function AppShell({
  readerOpen = false,
  backgroundJobs,
  toastSlotRef,
  shelfSlotRef,
  tuckedCloudHint,
  onSelectProfile,
  focusProfileRef,
  activeTab,
  onSelectTab,
  isDark,
  onToggleDark,
  onQuickImport,
  onGlobalSearch,
  unreadInboxCount = 0,
  isDesktopTauri = false,
  onWindowMinimize,
  onWindowMaximize,
  onWindowClose,
  children,
}: AppShellProps) {
  const [sidebarExpanded, setSidebarExpanded] = useState(true);
  const railProfile = useRef<HTMLButtonElement>(null);
  const mobileProfile = useRef<HTMLButtonElement>(null);
  useImperativeHandle(
    focusProfileRef,
    () => () => {
      for (const button of [mobileProfile.current, railProfile.current]) {
        if (!button?.isConnected || button.closest('[inert], [hidden], [aria-hidden="true"]'))
          continue;
        if (!button.getClientRects().length || getComputedStyle(button).visibility !== "visible")
          continue;
        button.focus({ preventScroll: true });
        return;
      }
    },
    [],
  );
  const profileLabel = [
    "我的",
    unreadInboxCount > 0 && `${unreadInboxCount} 条未读消息`,
    tuckedCloudHint,
  ]
    .filter(Boolean)
    .join("，");

  function tabProps(tab: PrimaryTab, profileRef: Ref<HTMLButtonElement>) {
    const profile = tab === "profile";
    return {
      ref: profile ? profileRef : undefined,
      "aria-label": profile ? profileLabel : undefined,
      onClick: profile && onSelectProfile ? onSelectProfile : () => onSelectTab(tab),
    };
  }
  const syncRing = tuckedCloudHint && (
    <span aria-hidden="true" className="ps-sync-ring pointer-events-none" />
  );
  const themeAction = isDark ? "切换到日间模式" : "切换到夜间模式";
  const isMacDesktop = isDesktopTauri && desktopOs() === "macos";

  return (
    <div
      inert={readerOpen}
      className="relative flex min-h-dvh w-full flex-col bg-[var(--bg-page)] text-[var(--ink-primary)] sm:flex-row"
    >
      {/* Left Spine Rail (`640..1023px`: 76px) / Expandable Desktop Sidebar (`>= 1024px`: 216px or 76px) */}
      <aside
        aria-label="主导航"
        className={`hidden w-[calc(76px+var(--ps-safe-left))] shrink-0 flex-col justify-between gap-4 overflow-y-auto border-r border-[var(--ps-rail-divider)] bg-[var(--ps-surface-rail)] py-4 motion-safe:transition-[width] motion-safe:duration-200 sm:sticky sm:top-0 sm:flex sm:h-dvh ${
          sidebarExpanded ? "lg:w-[calc(216px+var(--ps-safe-left))]" : ""
        }`}
        style={{
          paddingTop: "calc(16px + var(--ps-safe-top))",
          paddingLeft: "var(--ps-safe-left)",
        }}
      >
        <div className="flex shrink-0 flex-col gap-5 px-3">
          {/* Brand Header */}
          <div
            className={`flex min-h-[44px] items-center ${
              sidebarExpanded
                ? "justify-center lg:justify-between lg:pl-1.5"
                : "flex-col justify-center gap-2"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <BrandMark size={30} />
              {sidebarExpanded ? (
                <span className="hidden font-[family-name:var(--font-en)] text-[19px] font-medium leading-none tracking-[0.02em] text-[var(--ink-primary)] lg:block">
                  PowlShaw
                </span>
              ) : null}
            </div>
            <button
              type="button"
              aria-label={sidebarExpanded ? "收起侧栏" : "展开侧栏"}
              aria-expanded={sidebarExpanded}
              onClick={() => setSidebarExpanded((prev) => !prev)}
              className="ps-touch-btn hidden shrink-0 cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-sheet)] hover:text-[var(--ink-primary)] lg:flex"
            >
              <Icon name={sidebarExpanded ? "panel-left-close" : "panel-left-open"} size={16} />
            </button>
          </div>

          {/* 4 Primary Navigation Tabs */}
          <nav className="flex flex-col gap-1">
            {PRIMARY_TABS.map((tab) => {
              const active = activeTab === tab.key;
              const showDot = tab.key === "profile" && unreadInboxCount > 0;
              return (
                <button
                  key={tab.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  {...tabProps(tab.key, railProfile)}
                  className={`ps-pressable group relative flex min-h-[50px] min-w-[44px] items-center rounded-[var(--ps-radius-control)] border-0 cursor-pointer motion-safe:transition-colors ${
                    sidebarExpanded
                      ? "flex-col justify-center gap-1 px-1.5 lg:min-h-[44px] lg:flex-row lg:justify-start lg:gap-3 lg:px-3"
                      : "flex-col justify-center gap-1 px-1.5"
                  } ${
                    active
                      ? "-mr-3 rounded-r-none bg-[var(--bg-sheet)] pr-4 text-[var(--ink-primary)] lg:mr-0 lg:rounded-[var(--ps-radius-control)] lg:pr-3"
                      : "bg-transparent text-[var(--ink-secondary)] hover:bg-[color-mix(in_oklab,var(--bg-sheet)_52%,transparent)] hover:text-[var(--ink-primary)]"
                  }`}
                >
                  {active ? (
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute top-1/2 h-5 w-[2px] -translate-y-1/2 bg-[var(--accent-vermilion)] ${
                        sidebarExpanded ? "right-0 lg:right-auto lg:left-0" : "right-0"
                      }`}
                    />
                  ) : null}
                  <span className="relative flex items-center justify-center">
                    <Icon
                      name={tab.icon}
                      size={18}
                      className={active ? "text-[var(--ink-primary)]" : ""}
                    />
                    {tab.key === "profile" && syncRing}
                    {showDot ? (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute -top-0.5 -right-1 h-2 w-2 rounded-full bg-[var(--accent-vermilion)]"
                      />
                    ) : null}
                  </span>
                  <span
                    className={`ps-ui-label leading-none ${
                      sidebarExpanded ? "text-[12px] lg:text-[14px]" : "text-[12px]"
                    }`}
                  >
                    {tab.label}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Bottom Utility Actions on Rail / Sidebar */}
        <div className="flex shrink-0 flex-col gap-1 border-t border-[var(--ps-rail-divider)] px-3 pt-3">
          {onQuickImport ? (
            <button
              type="button"
              onClick={onQuickImport}
              aria-label="导入书籍"
              title="导入书籍"
              className="ps-touch-btn flex items-center justify-center gap-2 rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2 text-[var(--ink-secondary)] cursor-pointer transition-colors hover:bg-[color-mix(in_oklab,var(--bg-sheet)_52%,transparent)] hover:text-[var(--ink-primary)] lg:hidden"
            >
              <Icon name="plus" size={17} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onGlobalSearch}
            className={`ps-touch-btn flex items-center justify-center gap-2 rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] cursor-pointer transition-colors hover:bg-[color-mix(in_oklab,var(--bg-sheet)_52%,transparent)] hover:text-[var(--ink-primary)] ${
              sidebarExpanded ? "px-2 lg:hidden" : "px-2"
            }`}
            aria-label="搜索"
            aria-keyshortcuts="Control+k Meta+k"
          >
            <Icon name="search" size={20} />
            {sidebarExpanded ? (
              <span className="ps-ui-label hidden items-center gap-2 text-[13px] lg:flex">
                搜索
              </span>
            ) : null}
          </button>
          <button
            type="button"
            onClick={onToggleDark}
            aria-label={themeAction}
            className={`ps-touch-btn flex items-center justify-center gap-2 rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] cursor-pointer transition-colors hover:bg-[color-mix(in_oklab,var(--bg-sheet)_52%,transparent)] hover:text-[var(--ink-primary)] ${
              sidebarExpanded ? "px-2 lg:justify-start lg:px-3" : "px-2"
            }`}
          >
            <Icon name={isDark ? "sun" : "moon"} size={17} />
            {sidebarExpanded ? (
              <span className="ps-ui-label hidden text-[13px] lg:inline">{themeAction}</span>
            ) : null}
          </button>
        </div>
      </aside>

      {/* Right Content Column */}
      <div className="flex min-h-dvh min-w-0 flex-1 flex-col">
        {/* Android / iOS Edge-to-Edge Status Bar Paper Shield (prevents scrolled cards colliding with system clock) */}
        <div
          aria-hidden="true"
          className="bg-[var(--bg-page)] pointer-events-none fixed inset-x-0 top-0 z-30 sm:hidden"
          style={{ height: "var(--ps-safe-top)" }}
        />

        {/* Integrated Desktop/Pad Utility Bar (`>= 1024px`) — avoids duplicating page H1 */}
        <header
          data-tauri-drag-region=""
          className="sticky top-0 z-30 hidden h-[calc(var(--ps-desktop-titlebar-h)+var(--ps-safe-top))] shrink-0 items-center justify-between border-b border-[var(--ps-rail-divider)] bg-[var(--ps-surface-rail)] px-4 pt-[var(--ps-safe-top)] select-none lg:flex"
        >
          <div className="flex items-center gap-2" data-tauri-drag-region="" aria-hidden="true" />
          <div className="absolute left-1/2 flex -translate-x-1/2 items-center gap-2">
            <button
              type="button"
              onClick={onGlobalSearch}
              aria-keyshortcuts="Control+k Meta+k"
              className="ps-focus-inset ps-touch-btn group flex items-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-muted)] cursor-pointer hover:text-[var(--ink-primary)]"
            >
              <span className="ps-ui-label flex h-8 items-center gap-2.5 rounded-[var(--ps-radius-control)] border border-[var(--ps-border-card)] bg-[var(--bg-sheet)] px-3.5 text-[12.5px] group-hover:border-[var(--border-control)]">
                <Icon name="search" size={20} />
                搜索
              </span>
            </button>
          </div>
          <div className="ml-auto flex items-center gap-1">
            {isDesktopTauri && onQuickImport ? (
              <button
                type="button"
                className="ps-touch-btn ps-ui-label inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--ps-radius-control)] border-0 bg-transparent px-2.5 text-[12.5px] text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)] hover:text-[var(--ink-primary)]"
                onClick={onQuickImport}
              >
                <Icon name="plus" size={13} />
                导入书籍
              </button>
            ) : null}
            {isDesktopTauri &&
            !isMacDesktop &&
            onWindowMinimize &&
            onWindowMaximize &&
            onWindowClose ? (
              <div data-ps-window-controls="" className="ml-1 flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label="最小化"
                  onClick={onWindowMinimize}
                  className="ps-touch-btn flex items-center justify-center rounded-[2px] border-0 bg-transparent text-[var(--ink-secondary)] cursor-pointer hover:bg-[var(--bg-whisper)]"
                >
                  <Icon name="minus" size={14} />
                </button>
                <button
                  type="button"
                  aria-label="最大化"
                  onClick={onWindowMaximize}
                  className="ps-touch-btn flex items-center justify-center rounded-[2px] border-0 bg-transparent text-[var(--ink-secondary)] cursor-pointer hover:bg-[var(--bg-whisper)]"
                >
                  <Icon name="square" size={12} />
                </button>
                <button
                  type="button"
                  aria-label="关闭窗口"
                  onClick={onWindowClose}
                  className="ps-touch-btn flex items-center justify-center rounded-[2px] border-0 bg-transparent text-[var(--ink-secondary)] cursor-pointer hover:bg-[var(--bg-whisper)] hover:text-[var(--accent-vermilion-ink)]"
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            ) : null}
          </div>
        </header>

        {/* Main Scrollable Viewport */}
        <main
          className="ps-tab-content ps-tab-stage-enter min-w-0 flex-1 pt-[var(--ps-safe-top)] pr-[var(--ps-safe-right)] pb-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+18px)] pl-[var(--ps-safe-left)] sm:pb-8 sm:pl-0 lg:pt-0"
          style={{ animationDuration: "160ms", animationFillMode: "backwards" }}
        >
          {children}
        </main>
      </div>

      {/* Mobile Bottom 4-Tab Bar (`< 640px`) */}
      <nav
        aria-label="主导航"
        className="ps-nav-mist fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:h-px before:bg-[var(--border-hair)] sm:hidden"
        style={{
          height: "calc(var(--ps-bottom-nav-h) + var(--ps-safe-bottom))",
          paddingBottom: "var(--ps-safe-bottom)",
          paddingLeft: "var(--ps-safe-left)",
          paddingRight: "var(--ps-safe-right)",
        }}
      >
        {PRIMARY_TABS.map((tab) => {
          const active = activeTab === tab.key;
          const showDot = tab.key === "profile" && unreadInboxCount > 0;
          return (
            <button
              key={tab.key}
              type="button"
              aria-current={active ? "page" : undefined}
              {...tabProps(tab.key, mobileProfile)}
              className={`ps-focus-inset relative flex min-h-[48px] min-w-[44px] cursor-pointer flex-col items-center justify-center gap-1 border-0 bg-transparent p-0 motion-safe:transition-colors motion-safe:duration-150 ${
                active ? "text-[var(--ink-primary)]" : "text-[var(--ink-secondary)]"
              }`}
            >
              {active ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 top-0 mx-auto h-[2px] w-6 bg-[var(--accent-vermilion)]"
                />
              ) : null}
              <span className="relative flex size-5 items-center justify-center">
                <Icon name={tab.icon} size={20} />
                {tab.key === "profile" && syncRing}
                {showDot ? (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -top-0.5 -right-1.5 size-2 rounded-full bg-[var(--accent-vermilion)] ring-2 ring-[var(--ps-surface-nav)]"
                  />
                ) : null}
              </span>
              <span className="font-[family-name:var(--font-ui)] text-[12px] font-medium leading-4">
                {tab.label}
              </span>
            </button>
          );
        })}
      </nav>
      <div className="ps-shell-bottom-stack fixed z-40">
        <div ref={toastSlotRef} data-toast-slot="" />
        {!readerOpen && backgroundJobs}
        <div ref={shelfSlotRef} data-shelf-slot="" />
      </div>
    </div>
  );
}
