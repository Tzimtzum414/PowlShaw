import {
  Activity,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  BoxAction,
  BoxDelivery,
  BoxGroup,
  BoxPage,
  BoxQuery,
  BoxWorkDirectoryItem,
} from "@powlshaw/contracts";
import {
  ActionButton,
  EmptyPlate,
  Icon,
  MoonWindowAvatar,
  SegmentTrack,
  TopProgressThread,
  WarmDrawer,
  WarmSwitch,
} from "@/components/primitives";
import { ConfirmDialog, useConfirmIntent } from "../../components/ConfirmDialog";
import { useBackHandler } from "@/ports/client-port";
import { control, Feedback } from "../coreading/CommunityControls";
import { RichEditorialHtml, type EditorialMedia, EditorialMediaOverlay } from "./RichEditorialHtml";
import type { WorkTarget } from "./libraryHistory";

export interface AskboxFocusTarget {
  readonly tab?: "public" | "received" | "sent";
  readonly filter?: "pending" | "answered" | "archived" | "all";
  readonly itemId?: string;
  readonly ref?: string;
}

export interface AskboxViewProps {
  readonly visible?: boolean;
  readonly isLoggedIn: boolean;
  readonly accountKey?: string;
  readonly isOffline: boolean;
  readonly refreshNonce?: number;
  readonly onLoadingChange?: (loading: boolean) => void;
  readonly onRequireLogin: () => void;
  readonly onLoadPage: (query: BoxQuery) => Promise<BoxPage>;
  readonly onLoadWorks: (
    scope: "event" | "standalone",
    eventSlug?: string,
  ) => Promise<readonly BoxWorkDirectoryItem[]>;
  readonly onRunAction: (action: BoxAction) => Promise<void>;
  readonly onReadWork: (work: WorkTarget) => void;
  readonly onNotify?: (message: string, tone?: "neutral" | "success" | "error") => void;
  readonly initialFocus?: AskboxFocusTarget | null;
  readonly onClearInitialFocus?: () => void;
}

type AskTab = "public" | "received" | "sent";
type InboxFilter = "pending" | "answered" | "all";
const COMPOSE_DRAFT_KEY = "ps:v3:askbox-compose-draft";

interface ComposeDraftSnapshot {
  readonly mode: "person" | "work";
  readonly selectedPersonSlug: string;
  readonly selectedEventSlug: string;
  readonly selectedWorkSlug: string;
  readonly selectedWorkRecipients?: readonly string[];
  readonly sendAllWorkAuthors?: boolean;
  readonly identity: "anonymous" | "account" | "pen";
  readonly penSlug: string;
  readonly allowPublic: boolean;
  readonly question: string;
  readonly pendingSendFingerprint?: string;
  readonly pendingSendKey?: string;
}

function readComposeDraft(accountKey: string): ComposeDraftSnapshot | null {
  try {
    const raw = sessionStorage.getItem(`${COMPOSE_DRAFT_KEY}:${accountKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ComposeDraftSnapshot>;
    if (typeof parsed.question !== "string") return null;
    return {
      mode: parsed.mode === "work" ? "work" : "person",
      selectedPersonSlug:
        typeof parsed.selectedPersonSlug === "string" ? parsed.selectedPersonSlug : "",
      selectedEventSlug:
        typeof parsed.selectedEventSlug === "string" ? parsed.selectedEventSlug : "",
      selectedWorkSlug: typeof parsed.selectedWorkSlug === "string" ? parsed.selectedWorkSlug : "",
      ...(Array.isArray(parsed.selectedWorkRecipients)
        ? {
            selectedWorkRecipients: parsed.selectedWorkRecipients.filter(
              (s): s is string => typeof s === "string",
            ),
          }
        : {}),
      ...(typeof parsed.sendAllWorkAuthors === "boolean"
        ? { sendAllWorkAuthors: parsed.sendAllWorkAuthors }
        : {}),
      identity:
        parsed.identity === "account" || parsed.identity === "pen" ? parsed.identity : "anonymous",
      penSlug: typeof parsed.penSlug === "string" ? parsed.penSlug : "",
      allowPublic: parsed.allowPublic !== false,
      question: parsed.question,
      ...(typeof parsed.pendingSendFingerprint === "string"
        ? { pendingSendFingerprint: parsed.pendingSendFingerprint }
        : {}),
      ...(typeof parsed.pendingSendKey === "string"
        ? { pendingSendKey: parsed.pendingSendKey }
        : {}),
    };
  } catch {
    return null;
  }
}

function writeComposeDraft(accountKey: string, draft: ComposeDraftSnapshot | null) {
  try {
    const key = `${COMPOSE_DRAFT_KEY}:${accountKey}`;
    if (!draft || !draft.question.trim()) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // Session storage can be unavailable in restricted contexts.
  }
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function statusLabel(status: BoxDelivery["status"]): string {
  switch (status) {
    case "public":
      return "已公开回答";
    case "private":
      return "仅双方可见";
    case "pending":
      return "待回答";
    case "withdrawn":
      return "已撤回";
    default:
      return "处理中";
  }
}

function deliveryPreview(group: BoxGroup) {
  const answered = group.deliveries.filter((delivery) => delivery.answer);
  const preview = answered[0] ?? group.deliveries[0];
  const counts = new Map<BoxDelivery["status"], number>();
  for (const { status } of group.deliveries) counts.set(status, (counts.get(status) ?? 0) + 1);
  const status = Array.from(counts, ([key, count]) =>
    counts.size === 1 ? statusLabel(key) : `${statusLabel(key)} ${count}`,
  ).join(" · ");
  return { preview, status, answeredCount: answered.length };
}

function actionErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  if (/unauthorized|401/i.test(text)) return "请先登录破晓账号";
  if (/rate_limited|429/i.test(text)) return "操作过于频繁，请稍后再试";
  if (/conflict|409|changed/i.test(text)) return "内容或收件状态已更新，请刷新后重试";
  if (/forbidden|403/i.test(text)) return "当前无权执行此操作";
  if (/endpoint_not_found|not_found|404/i.test(text))
    return "提问箱服务尚未就绪，请稍后重试或更新版本";
  if (/unavailable/i.test(text)) return "对方暂未开放提问或条目不存在";
  if (/timeout|network_error|dns|tls|offline|connection/i.test(text))
    return "网络连接失败，请检查网络后重试";
  return "操作未能完成，请稍后重试";
}

export function AskboxView({ visible = true, ...props }: AskboxViewProps) {
  return (
    <Activity mode={visible ? "visible" : "hidden"}>
      <AskboxContent key={JSON.stringify([props.isLoggedIn, props.accountKey])} {...props} />
    </Activity>
  );
}

function AskboxContent({
  isLoggedIn,
  accountKey = isLoggedIn ? "signed-in" : "guest",
  isOffline,
  refreshNonce = 0,
  onLoadingChange,
  onRequireLogin,
  onLoadPage,
  onLoadWorks,
  onRunAction,
  onReadWork,
  onNotify,
  initialFocus,
  onClearInitialFocus,
}: Omit<AskboxViewProps, "visible">) {
  const [tab, setTab] = useState<AskTab>("public");
  const [filter, setFilter] = useState<InboxFilter>("pending");
  const [pageNum, setPageNum] = useState(1);
  const [focus, setFocus] = useState<AskboxFocusTarget | null>(null);
  const focusItemId = tab !== "public" ? focus?.itemId : undefined;
  const focusRef = tab === "public" ? focus?.ref : undefined;
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);
  const [loaded, setLoaded] = useState<{ key: string; page: BoxPage } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [activeRef, setActiveRef] = useState<string | null>(null);
  const [composeSession, setComposeSession] = useState<number | null>(null);
  const composeSessionRef = useRef(0);
  const [media, setMedia] = useState<EditorialMedia | null>(null);
  const requestSeq = useRef(0);

  const query = useMemo<BoxQuery>(
    () => ({
      tab,
      page: pageNum,
      ...(tab === "received" ? { filter: focusItemId ? "all" : filter } : {}),
      ...(focusItemId ? { item: focusItemId } : {}),
      ...(focusRef ? { ref: focusRef } : {}),
    }),
    [tab, filter, pageNum, focusItemId, focusRef],
  );
  const queryKey = JSON.stringify([accountKey, query]);
  const data = loaded?.key === queryKey ? loaded.page : null;
  const activeGroup = data?.groups.find((group) => group.ref === activeRef);
  const fetchPage = useEffectEvent(onLoadPage);
  const clearInitialFocus = useEffectEvent(() => onClearInitialFocus?.());
  const focusKey = initialFocus
    ? JSON.stringify([initialFocus.tab, initialFocus.filter, initialFocus.itemId, initialFocus.ref])
    : null;
  const [appliedFocus, setAppliedFocus] = useState<string | null>(null);
  const notifiedFocus = useRef<string | null>(null);
  // Activity reconnects effects on every visit. Retain the last successful or
  // in-flight request, including pages with zero groups, for this account only.
  const requested = useRef<string | null>(null);
  useEffect(() => {
    if (initialFocus && focusKey !== appliedFocus) {
      setAppliedFocus(focusKey);
      setTab(
        initialFocus.tab ?? (initialFocus.ref && !initialFocus.itemId ? "public" : "received"),
      );
      setFilter(
        initialFocus.filter === "answered"
          ? "answered"
          : initialFocus.filter === "all" || initialFocus.itemId
            ? "all"
            : "pending",
      );
      setPageNum(1);
      setFocus(initialFocus);
      setActiveRef(null);
      if (notifiedFocus.current !== focusKey) {
        notifiedFocus.current = focusKey;
        clearInitialFocus();
      }
      return;
    }
    if (!initialFocus && appliedFocus !== null) {
      notifiedFocus.current = null;
      setAppliedFocus(null);
    }

    const key = JSON.stringify([queryKey, refreshNonce, revision, isOffline]);
    if (requested.current === key) return;
    const seq = ++requestSeq.current;
    setError("");
    if (tab !== "public" && !isLoggedIn) {
      requested.current = null;
      setLoaded(null);
      setLoading(false);
      return;
    }
    requested.current = key;
    setLoading(true);
    void fetchPage(query)
      .then((page) => {
        if (seq !== requestSeq.current) return;
        setLoaded({ key: queryKey, page });
        if (focusItemId || focusRef) setActiveRef(page.groups[0]?.ref ?? null);
        else setActiveRef((ref) => (page.groups.some((group) => group.ref === ref) ? ref : null));
      })
      .catch((err) => {
        if (seq !== requestSeq.current) return;
        requested.current = null;
        setError(isOffline ? "当前离线，无法加载提问箱。" : actionErrorMessage(err));
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [
    initialFocus,
    appliedFocus,
    focusKey,
    focusItemId,
    focusRef,
    query,
    queryKey,
    tab,
    isLoggedIn,
    isOffline,
    refreshNonce,
    revision,
  ]);

  useEffect(() => {
    onLoadingChange?.(loading);
  }, [loading, onLoadingChange]);

  const pendingCount = data?.viewer?.pending ?? 0;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <TopProgressThread active={loading} />
      <div className="ps-ask-toolbar">
        <div
          className="ps-segment ps-ask-sections flex-wrap"
          data-local
          role="group"
          aria-label="提问箱分类"
        >
          {(
            [
              ["public", "公开问答"],
              ["received", pendingCount > 0 ? `我收到的 (${pendingCount})` : "我收到的"],
              ["sent", "我发出的"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="ps-choice"
              aria-pressed={tab === key}
              onClick={() => {
                setFocus(null);
                setTab(key);
                setPageNum(1);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="ps-cta ps-cta--compact"
          onClick={() => {
            if (!isLoggedIn) {
              onRequireLogin();
              return;
            }
            setComposeSession(++composeSessionRef.current);
          }}
        >
          <Icon name="pen-line" size={14} />
          写提问
        </button>
      </div>

      {tab === "received" && isLoggedIn && (
        <div className="flex flex-wrap items-center gap-1">
          <div className="ps-segment flex-wrap" data-local role="group" aria-label="筛选收到的提问">
            {(
              [
                ["pending", "待回答"],
                ["answered", "已回答"],
                ["all", "全部"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key && !focusItemId}
                className="ps-choice whitespace-nowrap"
                onClick={() => {
                  setFocus(null);
                  setFilter(key);
                  setPageNum(1);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          {focusItemId && (
            <button
              type="button"
              className="ps-ui-label ml-auto min-h-[44px] min-w-[44px] cursor-pointer border-0 bg-transparent px-2 text-[12px] text-[var(--accent-vermilion-ink)] underline underline-offset-4"
              onClick={() => setFocus(null)}
            >
              查看全部提问
            </button>
          )}
        </div>
      )}

      {error && (
        <div className="flex items-center justify-between gap-2">
          <Feedback error={error} />
          <button type="button" className={control} onClick={refresh}>
            重试
          </button>
        </div>
      )}

      {(tab === "received" || tab === "sent") && !isLoggedIn ? (
        <EmptyPlate
          title="登录后查看你的提问箱"
          description="登录后可向作者提问，并在这里查看与回答你收到的提问。"
          primaryAction={<ActionButton onClick={onRequireLogin}>登录破晓账号</ActionButton>}
        />
      ) : loading && !data ? (
        <Feedback>正在加载提问箱…</Feedback>
      ) : !data?.groups.length ? (
        <EmptyPlate
          title={
            tab === "received"
              ? filter === "pending"
                ? "暂无待回答的提问"
                : "还没有收到提问"
              : tab === "sent"
                ? "还没有发出过提问"
                : "暂无公开问答"
          }
          description={
            tab === "public"
              ? "这里会显示公开的问答。你也可以向作者提问。"
              : "有新的提问或回答时会出现在这里，并同步到站内消息。"
          }
          primaryAction={
            isLoggedIn ? (
              <button
                type="button"
                className="ps-cta ps-cta--compact"
                onClick={() => setComposeSession(++composeSessionRef.current)}
              >
                写提问
              </button>
            ) : (
              <ActionButton onClick={onRequireLogin}>登录后提问</ActionButton>
            )
          }
        />
      ) : (
        <>
          <div className="ps-ask-list">
            {data.groups.map((group) => {
              const { preview, status, answeredCount } = deliveryPreview(group);
              const context = [group.work && `《${group.work.title}》`, group.event?.title]
                .filter(Boolean)
                .join(" · ");
              return (
                <article key={group.ref} className="ps-ask-entry">
                  <div className="ps-ask-kicker ps-ui-label">
                    {context && <span className="min-w-0 truncate">{context}</span>}
                    <time className="ps-tabular" dateTime={group.createdAt}>
                      {group.createdAt.slice(5, 10)}
                    </time>
                  </div>
                  <div className="ps-ask-turn ps-ask-question">
                    <span className="ps-ask-name ps-ui-label inline-flex min-w-0 items-center gap-1.5">
                      {group.sender.profile && (
                        <MoonWindowAvatar
                          src={group.sender.profile.avatarUrl}
                          name={group.sender.name}
                          size={24}
                        />
                      )}
                      <span className="truncate">{group.sender.name}</span>
                    </span>
                    <span className="ps-ask-role">问</span>
                    <h2 className="ps-display-title">
                      <button type="button" onClick={() => setActiveRef(group.ref)}>
                        <span className="line-clamp-2">{group.question}</span>
                      </button>
                    </h2>
                  </div>
                  {preview?.answer && (
                    <div className="ps-ask-turn ps-ask-answer">
                      <span className="ps-ask-name ps-ui-label inline-flex min-w-0 items-center gap-1.5">
                        {preview.answer.author.profile && (
                          <MoonWindowAvatar
                            src={preview.answer.author.profile.avatarUrl}
                            name={preview.answer.author.name}
                            size={24}
                          />
                        )}
                        <span className="truncate">{preview.answer.author.name}</span>
                      </span>
                      <span className="ps-ask-role">答</span>
                      <div className="ps-ask-answer-body">
                        <RichEditorialHtml
                          preview
                          html={preview.answer.html}
                          onMedia={setMedia}
                          onRead={onReadWork}
                        />
                      </div>
                    </div>
                  )}
                  <footer className="ps-ui-label">
                    <span className="ps-ask-stamp">{status}</span>
                    {group.deliveries.length > 1 ? (
                      <span>
                        {group.deliveries.length} 位收件人 · {answeredCount} 条回答
                      </span>
                    ) : (
                      preview?.recipient && (
                        <span className="min-w-0 truncate">致 {preview.recipient.name}</span>
                      )
                    )}
                    <Icon name="arrow-right" size={15} />
                  </footer>
                </article>
              );
            })}
          </div>
          {(pageNum > 1 || data.more) && (
            <div className="flex items-center justify-center gap-3 pt-2">
              {pageNum > 1 && (
                <button
                  type="button"
                  className={control}
                  disabled={loading}
                  onClick={() => setPageNum((n) => Math.max(1, n - 1))}
                >
                  上一页
                </button>
              )}
              {data.more && (
                <button
                  type="button"
                  className={control}
                  disabled={loading}
                  onClick={() => setPageNum((n) => n + 1)}
                >
                  下一页
                </button>
              )}
            </div>
          )}
        </>
      )}

      <AskboxDetailHost
        owner={isLoggedIn ? accountKey : null}
        refreshing={loading || !!error}
        retryRefresh={error && !loading ? refresh : undefined}
        group={activeGroup}
        tab={tab}
        onClose={() => {
          setActiveRef(null);
          setFocus(null);
        }}
        onRunAction={async (action) => {
          await onRunAction(action);
          onNotify?.(action.op === "reply" ? "回答已提交" : "操作已完成", "success");
          setActiveRef((ref) => (ref === activeGroup?.ref ? null : ref));
          setFocus(null);
          refresh();
        }}
        onMedia={setMedia}
        onReadWork={onReadWork}
      />

      {composeSession !== null && (
        <AskboxComposeSheet
          key={composeSession}
          accountKey={accountKey}
          onLoadPage={onLoadPage}
          onLoadWorks={onLoadWorks}
          onSubmit={async (action) => {
            const openedSession = composeSession;
            await onRunAction(action);
            writeComposeDraft(accountKey, null);
            onNotify?.("提问已发送", "success");
            setComposeSession((current) => (current === openedSession ? null : current));
            setFocus(null);
            setTab("sent");
            setPageNum(1);
            refresh();
          }}
          onClose={() => setComposeSession(null)}
        />
      )}

      {media && <EditorialMediaOverlay media={media} onClose={() => setMedia(null)} />}
    </div>
  );
}

interface AskboxDetailProps {
  owner: string | null;
  refreshing: boolean;
  retryRefresh: (() => void) | undefined;
  tab: AskTab;
  onClose: () => void;
  onRunAction: (action: BoxAction) => Promise<void>;
  onMedia: (item: EditorialMedia) => void;
  onReadWork: (work: WorkTarget) => void;
}

interface ReplyDraft {
  version: number;
  text: string;
  publish: boolean;
  pen: string;
}

// AskboxContent remounts on account changes. Keep this host mounted across page
// changes, without retaining a stale group or rerendering the list on each edit.
function AskboxDetailHost({
  group,
  ...props
}: AskboxDetailProps & { group: BoxGroup | undefined }) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, ReplyDraft>>(() => new Map());
  if (!group) return null;
  const draftKey = (ref: string) => JSON.stringify([props.owner, group.ref, ref]);
  const editableRefs = group.deliveries
    .filter((delivery) => delivery.capabilities.includes("reply"))
    .map((delivery) => delivery.ref);
  function discard(refs: string[]) {
    setDrafts((previous) => {
      const next = new Map(previous);
      for (const ref of refs) {
        // A newer edit may have been made while a submission was in flight.
        const key = draftKey(ref);
        if (next.get(key) === drafts.get(key)) next.delete(key);
      }
      return next;
    });
  }
  return (
    <AskboxDetailSheet
      {...props}
      key={group.ref}
      group={group}
      getDraft={(ref) => drafts.get(draftKey(ref))}
      onDraftChange={(ref, draft) => {
        if (draft) setDrafts((previous) => new Map(previous).set(draftKey(ref), draft));
        else discard([ref]);
      }}
      onClose={() => {
        discard(editableRefs);
        props.onClose();
      }}
      onRunAction={async (action) => {
        await props.onRunAction(action);
        if (action.op === "reply") discard([action.ref]);
        if (action.op === "mute") discard(editableRefs);
      }}
    />
  );
}

function AskboxDetailSheet({
  owner,
  refreshing,
  retryRefresh,
  group,
  tab,
  getDraft,
  onDraftChange,
  onClose,
  onRunAction,
  onMedia,
  onReadWork,
}: AskboxDetailProps & {
  group: BoxGroup;
  getDraft: (ref: string) => ReplyDraft | undefined;
  onDraftChange: (ref: string, draft: ReplyDraft | null) => void;
}) {
  const [busyRef, setBusyRef] = useState<string | null>(null);
  const submitting = useRef(false);
  const mute = useConfirmIntent<{
    owner: string;
    groupRef: string;
    ref: string;
    version: number;
  }>();
  const { pending, invalidate } = mute;
  useLayoutEffect(() => invalidate, [owner, group.ref, invalidate]);
  const [error, setError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [pendingWorkLink, setPendingWorkLink] = useState<{ slug: string; title: string } | null>(
    null,
  );

  const hasUnsavedReply = group.deliveries.some(
    (delivery) => delivery.capabilities.includes("reply") && getDraft(delivery.ref),
  );

  function requestClose() {
    if (submitting.current || pending) return;
    if (hasUnsavedReply) {
      setPendingWorkLink(null);
      setConfirmDiscard(true);
      return;
    }
    onClose();
  }

  function requestOpenWork(work: { slug: string; title: string }) {
    if (submitting.current || pending) return;
    if (hasUnsavedReply) {
      setPendingWorkLink(work);
      setConfirmDiscard(true);
      return;
    }
    onClose();
    onReadWork(work);
  }

  useBackHandler(true, requestClose);

  async function submitAction(ref: string, action: BoxAction) {
    if (submitting.current) return;
    submitting.current = true;
    setBusyRef(ref);
    setError("");
    try {
      await onRunAction(action);
    } catch (err) {
      setError(actionErrorMessage(err));
    } finally {
      submitting.current = false;
      setBusyRef(null);
    }
  }

  return (
    <WarmDrawer
      open
      presentation="reading"
      title={tab === "received" ? "收到的提问" : tab === "sent" ? "发出的提问" : "提问箱问答"}
      onClose={requestClose}
      maxHeightClass="max-h-[92dvh]"
    >
      <div className="ps-ask-detail">
        {confirmDiscard && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ps-radius-control)] border border-[var(--accent-vermilion)] bg-[var(--bg-whisper)] px-3 py-2.5"
          >
            <span className="ps-ui-label text-[13px] text-[var(--ink-primary)]">
              当前有未提交的回答草稿，确认放弃并关闭吗？
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={control}
                onClick={() => {
                  setConfirmDiscard(false);
                  setPendingWorkLink(null);
                }}
              >
                继续编辑
              </button>
              <button
                type="button"
                className={`${control} ps-ask-discard`}
                onClick={() => {
                  const target = pendingWorkLink;
                  setPendingWorkLink(null);
                  onClose();
                  if (target) onReadWork(target);
                }}
              >
                {pendingWorkLink ? "放弃并前往作品" : "放弃并关闭"}
              </button>
            </div>
          </div>
        )}
        <div className="ps-ask-question">
          <div className="ps-ui-label mb-2 flex flex-wrap items-center gap-2 text-[var(--ink-muted)]">
            <span className="ps-ask-role">问</span>
            {group.sender.profile && (
              <MoonWindowAvatar
                src={group.sender.profile.avatarUrl}
                name={group.sender.name}
                size={28}
              />
            )}
            <span className="text-[var(--ink-primary)]">{group.sender.name}</span>
            <time className="ps-tabular" dateTime={group.createdAt}>
              {group.createdAt.slice(0, 16).replace("T", " ")}
            </time>
            {group.work && (
              <button
                type="button"
                className="cursor-pointer border-0 bg-transparent p-0 text-[var(--accent-vermilion-ink)] underline underline-offset-4"
                onClick={() =>
                  requestOpenWork({ slug: group.work!.slug, title: group.work!.title })
                }
              >
                《{group.work.title}》
              </button>
            )}
            {group.event && <span>· {group.event.title}</span>}
          </div>
          <p className="ps-display-title m-0 text-[19px] leading-relaxed whitespace-pre-wrap text-[var(--ink-primary)]">
            {group.question}
          </p>
        </div>

        {error && <Feedback error={error} />}
        {retryRefresh && (
          <div className="ps-ui-label flex flex-wrap items-center gap-2">
            <span role="status">
              {hasUnsavedReply ? "刷新失败，回答草稿已保留。" : "刷新失败。"}请刷新后再提交。
            </span>
            <button type="button" className={control} onClick={retryRefresh}>
              重试刷新
            </button>
          </div>
        )}

        <div>
          {group.deliveries.map((delivery) => {
            const canReply = !!owner && delivery.capabilities.includes("reply");
            const saved = canReply ? getDraft(delivery.ref) : undefined;
            const stale = saved && saved.version !== delivery.version;
            const current = stale ? undefined : saved;
            // D86 privacy invariant: first answer defaults to private (publish: false)
            // and requires explicit user opt-in; edits preserve current visibility.
            const defaults: ReplyDraft = {
              version: delivery.version,
              text: delivery.answer?.markdown ?? "",
              publish: delivery.status === "public",
              pen: delivery.answer ? "" : (delivery.answerPens[0]?.slug ?? ""),
            };
            const draft = current?.text ?? defaults.text;
            const publish =
              delivery.status === "pending"
                ? delivery.canPublish && !!current?.publish
                : defaults.publish;
            const chosenPen =
              current && delivery.answerPens.some((pen) => pen.slug === current.pen)
                ? current.pen
                : defaults.pen;
            function edit(change: Partial<Omit<ReplyDraft, "version">>) {
              const next = {
                version: delivery.version,
                text: draft,
                publish,
                pen: chosenPen,
                ...change,
              };
              const unchanged =
                next.text === defaults.text &&
                next.publish === defaults.publish &&
                next.pen === defaults.pen;
              onDraftChange(delivery.ref, unchanged ? null : next);
            }
            const busy = busyRef !== null;

            return (
              <section key={delivery.ref} className="ps-ask-answer">
                <div className="ps-ui-label mb-2 flex items-center justify-between gap-2 text-[var(--ink-secondary)]">
                  <span className="ps-ask-role">答</span>
                  <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
                    {delivery.recipient?.profile && (
                      <MoonWindowAvatar
                        src={delivery.recipient.profile.avatarUrl}
                        name={delivery.recipient.name}
                        size={24}
                      />
                    )}
                    <span className="truncate">
                      {delivery.recipient ? `致 ${delivery.recipient.name}` : "活动团队"}
                    </span>
                  </span>
                  <span className="ps-ask-stamp">{statusLabel(delivery.status)}</span>
                </div>

                {delivery.answer ? (
                  <div className="ps-ask-answer-body my-2">
                    <RichEditorialHtml
                      html={delivery.answer.html}
                      onMedia={onMedia}
                      onRead={onReadWork}
                    />
                    <p className="ps-ui-label mt-2 mb-0 flex items-center gap-2 text-[12px] text-[var(--ink-muted)]">
                      {delivery.answer.author.profile && (
                        <MoonWindowAvatar
                          src={delivery.answer.author.profile.avatarUrl}
                          name={delivery.answer.author.name}
                          size={24}
                        />
                      )}
                      <span>
                        {delivery.answer.author.name} ·{" "}
                        {delivery.answer.at.slice(0, 16).replace("T", " ")}
                        {delivery.answer.edited ? "（已编辑）" : ""}
                      </span>
                    </p>
                  </div>
                ) : (
                  <p className="ps-ui-label my-2 text-[var(--ink-muted)]">暂未回答</p>
                )}

                {stale && (
                  <div className="ps-ui-label flex flex-wrap items-center gap-2">
                    <span role="status">回答状态已更新，请核对后再使用草稿。</span>
                    <button
                      type="button"
                      className={control}
                      disabled={busy}
                      onClick={() => edit({ text: saved.text })}
                    >
                      恢复草稿
                    </button>
                    <button
                      type="button"
                      className={control}
                      disabled={busy}
                      onClick={() => onDraftChange(delivery.ref, null)}
                    >
                      放弃草稿
                    </button>
                  </div>
                )}
                {canReply && !stale && (
                  <div className="mt-3 flex flex-col gap-2.5 border-t border-[var(--border-hair)] pt-3">
                    <textarea
                      rows={4}
                      value={draft}
                      disabled={busy}
                      placeholder="写下你的回答…"
                      onChange={(e) => edit({ text: e.target.value })}
                      aria-label="回答内容"
                    />
                    {delivery.answerPens.length > 1 && (
                      <label className="ps-ui-label flex items-center gap-2 text-[var(--ink-secondary)]">
                        <span>署名笔名</span>
                        <select
                          value={chosenPen}
                          disabled={busy}
                          onChange={(e) => edit({ pen: e.target.value })}
                          className="min-h-[44px] rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-2.5 text-[13px] text-[var(--ink-primary)]"
                        >
                          {delivery.answer && (
                            <option value="">保持原署名（{delivery.answer.author.name}）</option>
                          )}
                          {delivery.answerPens.map((pen) => (
                            <option key={pen.slug} value={pen.slug}>
                              {pen.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {delivery.status === "pending" && delivery.canPublish && (
                      <WarmSwitch
                        label="公开展示这条回答"
                        checked={publish}
                        disabled={busy}
                        onCheckedChange={(checked) => edit({ publish: checked })}
                      />
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className="ps-cta ps-cta--compact"
                        disabled={busy || refreshing || !draft.trim()}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "reply",
                            ref: delivery.ref,
                            version: delivery.version,
                            markdown: draft.trim(),
                            publish,
                            pen: chosenPen || null,
                          })
                        }
                      >
                        {busyRef === delivery.ref
                          ? "正在提交…"
                          : delivery.answer
                            ? "更新回答"
                            : "提交回答"}
                      </button>
                    </div>
                  </div>
                )}

                {delivery.capabilities.some((cap) => cap !== "reply") && (
                  <div className="mt-3 flex flex-wrap gap-2 border-t border-[var(--border-hair)] pt-2">
                    {delivery.capabilities.includes("approve") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "approve",
                            ref: delivery.ref,
                            version: delivery.version,
                          })
                        }
                      >
                        同意公开
                      </button>
                    )}
                    {delivery.capabilities.includes("reject") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "reject",
                            ref: delivery.ref,
                            version: delivery.version,
                          })
                        }
                      >
                        保持私密
                      </button>
                    )}
                    {delivery.capabilities.includes("unpublish") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "unpublish",
                            ref: delivery.ref,
                            version: delivery.version,
                          })
                        }
                      >
                        转为仅双方可见
                      </button>
                    )}
                    {delivery.capabilities.includes("withdraw") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "withdraw",
                            ref: delivery.ref,
                            version: delivery.version,
                          })
                        }
                      >
                        撤回提问
                      </button>
                    )}
                    {delivery.capabilities.includes("request") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "request",
                            ref: delivery.ref,
                            version: delivery.version,
                          })
                        }
                      >
                        申请公开展示
                      </button>
                    )}
                    {delivery.capabilities.includes("archive") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "archive",
                            items: [{ ref: delivery.ref, version: delivery.version }],
                          })
                        }
                      >
                        归档
                      </button>
                    )}
                    {delivery.capabilities.includes("restore") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy}
                        onClick={() =>
                          void submitAction(delivery.ref, {
                            op: "restore",
                            ref: delivery.ref,
                            version: delivery.version,
                          })
                        }
                      >
                        取消归档
                      </button>
                    )}
                    {delivery.capabilities.includes("mute") && (
                      <button
                        type="button"
                        className={control}
                        disabled={busy || !owner || refreshing}
                        onClick={() => {
                          if (!owner || submitting.current || refreshing) return;
                          mute.request({
                            owner,
                            groupRef: group.ref,
                            ref: delivery.ref,
                            version: delivery.version,
                          });
                        }}
                      >
                        屏蔽提问者
                      </button>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
      {pending && (
        <ConfirmDialog
          key={pending.id}
          cancelLabel="取消"
          title="屏蔽该提问者？"
          message={
            hasUnsavedReply
              ? "以后将不再收到对方的提问。当前未提交的回答也会丢失。"
              : "以后将不再收到对方的提问。"
          }
          actions={[{ value: "mute", label: "屏蔽", tone: "danger" }]}
          onDismiss={() => mute.dismiss(pending.id)}
          onChoose={() => {
            const intent = mute.take(pending.id);
            if (!intent || submitting.current || busyRef || refreshing) return;
            const delivery = group.deliveries.find((item) => item.ref === intent.ref);
            if (
              owner !== intent.owner ||
              group.ref !== intent.groupRef ||
              delivery?.version !== intent.version ||
              !delivery.capabilities.includes("mute")
            )
              return;
            void submitAction(delivery.ref, {
              op: "mute",
              ref: delivery.ref,
              version: delivery.version,
            });
          }}
        />
      )}
    </WarmDrawer>
  );
}

function AskboxComposeSheet({
  accountKey,
  onLoadPage,
  onLoadWorks,
  onSubmit,
  onClose,
}: {
  accountKey: string;
  onLoadPage: (query: BoxQuery) => Promise<BoxPage>;
  onLoadWorks: (
    scope: "event" | "standalone",
    eventSlug?: string,
  ) => Promise<readonly BoxWorkDirectoryItem[]>;
  onSubmit: (action: BoxAction) => Promise<void>;
  onClose: () => void;
}) {
  const savedDraft = useRef<ComposeDraftSnapshot | null>(readComposeDraft(accountKey));
  const [mode, setMode] = useState<"person" | "work">(savedDraft.current?.mode ?? "person");
  const [directory, setDirectory] = useState<BoxPage | null>(null);
  const [selectedPersonSlug, setSelectedPersonSlug] = useState(
    savedDraft.current?.selectedPersonSlug ?? "",
  );
  const [selectedEventSlug, setSelectedEventSlug] = useState(
    savedDraft.current?.selectedEventSlug ?? "",
  );
  const [worksList, setWorksList] = useState<readonly BoxWorkDirectoryItem[]>([]);
  const [selectedWorkSlug, setSelectedWorkSlug] = useState(
    savedDraft.current?.selectedWorkSlug ?? "",
  );
  const [workDetail, setWorkDetail] = useState<BoxPage["work"]>(null);
  const [workDetailLoading, setWorkDetailLoading] = useState(false);
  const [workDetailError, setWorkDetailError] = useState("");
  const [workDetailNonce, setWorkDetailNonce] = useState(0);
  const [selectedWorkRecipients, setSelectedWorkRecipients] = useState<readonly string[]>(
    savedDraft.current?.selectedWorkRecipients ?? [],
  );
  const [sendAllWorkAuthors, setSendAllWorkAuthors] = useState<boolean>(
    savedDraft.current?.sendAllWorkAuthors ?? true,
  );
  const [identity, setIdentity] = useState<"anonymous" | "account" | "pen">(
    savedDraft.current?.identity ?? "anonymous",
  );
  const [penSlug, setPenSlug] = useState(savedDraft.current?.penSlug ?? "");
  const [allowPublic, setAllowPublic] = useState(savedDraft.current?.allowPublic ?? true);
  const [question, setQuestion] = useState(savedDraft.current?.question ?? "");
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [pendingSendMeta, setPendingSendMeta] = useState<{
    fingerprint: string;
    key: string;
  } | null>(() =>
    savedDraft.current?.pendingSendFingerprint && savedDraft.current?.pendingSendKey
      ? {
          fingerprint: savedDraft.current.pendingSendFingerprint,
          key: savedDraft.current.pendingSendKey,
        }
      : null,
  );
  const sendKeyRef = useRef<{ fingerprint: string; key: string } | null>(pendingSendMeta);

  useEffect(() => {
    writeComposeDraft(accountKey, {
      mode,
      selectedPersonSlug,
      selectedEventSlug,
      selectedWorkSlug,
      selectedWorkRecipients,
      sendAllWorkAuthors,
      identity,
      penSlug,
      allowPublic,
      question,
      ...(pendingSendMeta
        ? {
            pendingSendFingerprint: pendingSendMeta.fingerprint,
            pendingSendKey: pendingSendMeta.key,
          }
        : {}),
    });
  }, [
    accountKey,
    mode,
    selectedPersonSlug,
    selectedEventSlug,
    selectedWorkSlug,
    selectedWorkRecipients,
    sendAllWorkAuthors,
    identity,
    penSlug,
    allowPublic,
    question,
    pendingSendMeta,
  ]);

  function requestClose() {
    if (submitting) return;
    if (question.trim() && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    onClose();
  }

  useBackHandler(true, requestClose);

  const fetchDirectoryPage = useEffectEvent(onLoadPage);
  const fetchWorksList = useEffectEvent(onLoadWorks);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    void fetchDirectoryPage({ mode })
      .then((page) => {
        if (!active) return;
        setDirectory(page);
        if (mode === "person") {
          const candidates = (page.peopleDirectory ?? []).filter((p) => p.enabled && !p.self);
          // P1-6: Never silently redirect a saved draft to a different recipient
          // when the original target disabled their askbox. Only auto-pick when blank.
          setSelectedPersonSlug((prev) => (prev ? prev : (candidates[0]?.slug ?? "")));
        } else {
          const firstEvent = page.workCatalog?.events[0];
          setSelectedEventSlug((prev) => prev || firstEvent?.slug || "__standalone__");
        }
      })
      .catch((err) => {
        if (active) setError(actionErrorMessage(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [mode]);

  useEffect(() => {
    if (mode !== "work" || !selectedEventSlug) return;
    let active = true;
    const isStandalone = selectedEventSlug === "__standalone__";
    void fetchWorksList(
      isStandalone ? "standalone" : "event",
      isStandalone ? undefined : selectedEventSlug,
    )
      .then((items) => {
        if (!active) return;
        setWorksList(items);
        // P1-6: Preserve an unavailable saved work slug as invalid instead of
        // silently switching to another work; auto-pick only when blank.
        setSelectedWorkSlug((prev) =>
          prev ? prev : (items.find((w) => !w.unavailable)?.slug ?? ""),
        );
      })
      .catch(() => {
        if (active) setWorksList([]);
      });
    return () => {
      active = false;
    };
  }, [mode, selectedEventSlug]);

  useEffect(() => {
    if (mode !== "work" || !selectedWorkSlug) {
      setWorkDetail(null);
      setWorkDetailLoading(false);
      setWorkDetailError("");
      return;
    }
    let active = true;
    // Clear stale recipients immediately while the newly selected work loads.
    setWorkDetail(null);
    setWorkDetailLoading(true);
    setWorkDetailError("");
    void fetchDirectoryPage({
      work: selectedWorkSlug,
      ...(selectedEventSlug && selectedEventSlug !== "__standalone__"
        ? { event: selectedEventSlug }
        : {}),
    })
      .then((page) => {
        if (active) setWorkDetail(page.work);
      })
      .catch((err) => {
        if (active) {
          setWorkDetail(null);
          setWorkDetailError(actionErrorMessage(err));
        }
      })
      .finally(() => {
        if (active) setWorkDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [mode, selectedWorkSlug, selectedEventSlug, workDetailNonce]);

  const people = useMemo(
    () => (directory?.peopleDirectory ?? []).filter((p) => p.enabled && !p.self),
    [directory],
  );
  const activePerson = people.find((p) => p.slug === selectedPersonSlug);
  const personTargetUnavailable =
    mode === "person" && !loading && Boolean(selectedPersonSlug) && !activePerson;
  const activeWorkEntry = worksList.find((w) => w.slug === selectedWorkSlug);
  const workTargetUnavailable =
    mode === "work" &&
    !loading &&
    Boolean(selectedWorkSlug) &&
    (!activeWorkEntry || Boolean(activeWorkEntry.unavailable));
  const workEligibleRecipients = useMemo(
    () => (workDetail?.recipients ?? []).filter((r) => r.enabled && !r.self),
    [workDetail],
  );
  // Server supports either all eligible coauthors (`all: true`) or one explicit recipient (`all: false`).
  const explicitRecipientSlug = !sendAllWorkAuthors ? (selectedWorkRecipients[0] ?? "") : "";
  const explicitRecipientMatch = explicitRecipientSlug
    ? workEligibleRecipients.find((r) => r.slug === explicitRecipientSlug)
    : undefined;
  const workRecipientUnavailable =
    mode === "work" &&
    !loading &&
    !workDetailLoading &&
    !workDetailError &&
    Boolean(workDetail) &&
    !sendAllWorkAuthors &&
    Boolean(explicitRecipientSlug) &&
    !explicitRecipientMatch;
  const isCoauthored = workEligibleRecipients.length > 1;
  const showWorkRecipientPicker =
    mode === "work" &&
    !workDetailLoading &&
    !workDetailError &&
    workEligibleRecipients.length > 0 &&
    (isCoauthored || workRecipientUnavailable);
  const chosenWorkRecipients = sendAllWorkAuthors
    ? workEligibleRecipients
    : explicitRecipientMatch
      ? [explicitRecipientMatch]
      : [];
  const viewerPens = directory?.viewer?.pens ?? [];
  const allowAnon =
    mode === "person"
      ? (activePerson?.allowAnonymous ?? true)
      : chosenWorkRecipients.length > 0
        ? chosenWorkRecipients.some((r) => r.allowAnonymous)
        : true;
  const anonymousBlocked = identity === "anonymous" && !allowAnon;

  async function handleSend() {
    const trimmed = question.trim();
    if (
      !trimmed ||
      submitting ||
      workDetailLoading ||
      Boolean(workDetailError) ||
      anonymousBlocked ||
      personTargetUnavailable ||
      workTargetUnavailable ||
      workRecipientUnavailable
    )
      return;
    const recipients =
      mode === "person"
        ? activePerson
          ? [activePerson.slug]
          : []
        : chosenWorkRecipients
            .filter((r) => identity !== "anonymous" || r.allowAnonymous)
            .map((r) => r.slug);
    if (!recipients.length) {
      setError("请选择可接收提问的对象。");
      return;
    }
    setSubmitting(true);
    setError("");
    const workField = mode === "work" ? selectedWorkSlug || null : null;
    const eventField =
      mode === "work" && selectedEventSlug && selectedEventSlug !== "__standalone__"
        ? selectedEventSlug
        : null;
    const penField = identity === "pen" ? penSlug || viewerPens[0]?.slug || null : null;
    const sendAllFlag = mode === "work" && sendAllWorkAuthors;
    const fingerprint = JSON.stringify({
      work: workField,
      event: eventField,
      recipients,
      all: sendAllFlag,
      identity,
      pen: penField,
      question: trimmed,
      allowPublic,
    });
    const idempotencyKey =
      sendKeyRef.current?.fingerprint === fingerprint ? sendKeyRef.current.key : makeUuid();
    const nextMeta = { fingerprint, key: idempotencyKey };
    sendKeyRef.current = nextMeta;
    setPendingSendMeta(nextMeta);
    try {
      await onSubmit({
        op: "send",
        key: idempotencyKey,
        work: workField,
        event: eventField,
        recipients,
        all: sendAllFlag,
        identity,
        pen: penField,
        question: trimmed,
        allowPublic,
      });
      sendKeyRef.current = null;
      setPendingSendMeta(null);
    } catch (err) {
      setError(actionErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <WarmDrawer
      open
      presentation="reading"
      title="写提问"
      onClose={requestClose}
      maxHeightClass="max-h-[92dvh]"
    >
      <div className="ps-ask-compose">
        {confirmClose && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ps-radius-control)] border border-[var(--accent-vermilion)] bg-[var(--bg-whisper)] px-3 py-2.5"
          >
            <span className="ps-ui-label text-[13px] text-[var(--ink-primary)]">
              草稿已暂存，下次打开可继续编写。确认先收起窗口吗？
            </span>
            <div className="flex items-center gap-2">
              <button type="button" className={control} onClick={() => setConfirmClose(false)}>
                继续编写
              </button>
              <button type="button" className={control} onClick={onClose}>
                暂存并关闭
              </button>
              <button
                type="button"
                className={`${control} ps-ask-discard`}
                onClick={() => {
                  writeComposeDraft(accountKey, null);
                  onClose();
                }}
              >
                清空草稿
              </button>
            </div>
          </div>
        )}
        <SegmentTrack
          count={2}
          index={mode === "person" ? 0 : 1}
          className="ps-ask-sections"
          role="group"
          aria-label="提问方式"
        >
          {(
            [
              ["person", "按作者提问"],
              ["work", "按作品提问"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="ps-choice"
              aria-pressed={mode === key}
              onClick={() => setMode(key)}
            >
              {label}
            </button>
          ))}
        </SegmentTrack>

        {loading ? (
          <Feedback>正在加载可提问名单…</Feedback>
        ) : mode === "person" ? (
          <label className="flex flex-col gap-1.5">
            <span className="ps-ui-label text-[var(--ink-secondary)]">收件作者</span>
            <select
              value={activePerson ? selectedPersonSlug : ""}
              onChange={(e) => setSelectedPersonSlug(e.target.value)}
              className="min-h-[44px] rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[14px] text-[var(--ink-primary)]"
            >
              {personTargetUnavailable && (
                <option value="">原收件人暂未开放提问，请重新选择</option>
              )}
              {people.length === 0 ? (
                <option value="">暂无开放提问箱的成员</option>
              ) : (
                people.map((p) => (
                  <option key={p.slug} value={p.slug}>
                    {p.nickname}
                    {p.bylines.length ? `（${p.bylines.slice(0, 2).join(" / ")}）` : ""}
                  </option>
                ))
              )}
            </select>
            {personTargetUnavailable && (
              <p
                role="alert"
                className="ps-ui-label m-0 text-[13px] text-[var(--accent-vermilion-ink)]"
              >
                草稿原收件人已关闭提问箱，请明确重新选择收件作者后再发送。
              </p>
            )}
            {activePerson && (
              <div className="mt-1 flex items-center gap-2.5 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/45 px-3 py-2">
                <MoonWindowAvatar
                  src={activePerson.avatarUrl}
                  name={activePerson.nickname}
                  size={32}
                />
                <div className="min-w-0 flex-1">
                  <div className="ps-ui-label truncate text-[13px] text-[var(--ink-primary)]">
                    {activePerson.nickname}
                  </div>
                  {activePerson.intro && (
                    <p className="ps-ui-label m-0 truncate text-[12px] text-[var(--ink-muted)]">
                      {activePerson.intro}
                    </p>
                  )}
                </div>
              </div>
            )}
          </label>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="ps-ui-label text-[var(--ink-secondary)]">活动 / 分类</span>
                <select
                  value={selectedEventSlug}
                  onChange={(e) => {
                    setSelectedEventSlug(e.target.value);
                    setSelectedWorkSlug("");
                    setWorkDetail(null);
                    setSelectedWorkRecipients([]);
                    setSendAllWorkAuthors(true);
                  }}
                  className="min-h-[44px] rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[14px] text-[var(--ink-primary)]"
                >
                  {(directory?.workCatalog?.events ?? []).map((ev) => (
                    <option key={ev.slug} value={ev.slug}>
                      {ev.title}（{ev.workCount}）
                    </option>
                  ))}
                  {(directory?.workCatalog?.standaloneCount ?? 0) > 0 && (
                    <option value="__standalone__">
                      个人发布（{directory?.workCatalog?.standaloneCount}）
                    </option>
                  )}
                </select>
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="ps-ui-label text-[var(--ink-secondary)]">选择作品</span>
                <select
                  value={workTargetUnavailable ? "" : selectedWorkSlug}
                  onChange={(e) => {
                    setSelectedWorkSlug(e.target.value);
                    setSelectedWorkRecipients([]);
                    setSendAllWorkAuthors(true);
                  }}
                  className="min-h-[44px] rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[14px] text-[var(--ink-primary)]"
                >
                  {workTargetUnavailable && (
                    <option value="">原选作品暂不可提问，请重新选择</option>
                  )}
                  {worksList.length === 0 ? (
                    <option value="">暂无可选作品</option>
                  ) : (
                    worksList.map((w) => (
                      <option key={w.slug} value={w.slug} disabled={Boolean(w.unavailable)}>
                        {w.title}
                        {w.bylines.length ? ` · ${w.bylines.join(" / ")}` : ""}
                        {w.unavailable ? "（暂不可提问）" : ""}
                      </option>
                    ))
                  )}
                </select>
              </label>
            </div>
            {workTargetUnavailable && (
              <p
                role="alert"
                className="ps-ui-label m-0 text-[13px] text-[var(--accent-vermilion-ink)]"
              >
                草稿原选作品当前不可提问，请明确重新选择作品后再发送。
              </p>
            )}
            {workDetailLoading && <Feedback>正在加载作品收件作者…</Feedback>}
            {workDetailError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--ps-radius-control)] border border-[var(--accent-vermilion)] bg-[var(--bg-whisper)] px-3 py-2"
              >
                <span className="ps-ui-label text-[13px] text-[var(--accent-vermilion-ink)]">
                  {workDetailError}
                </span>
                <button
                  type="button"
                  className={control}
                  onClick={() => setWorkDetailNonce((n) => n + 1)}
                >
                  重试
                </button>
              </div>
            )}
            {workRecipientUnavailable && (
              <p
                role="alert"
                className="ps-ui-label m-0 text-[13px] text-[var(--accent-vermilion-ink)]"
              >
                草稿原指定作者已关闭提问箱，请明确重新确认收件作者后再发送。
              </p>
            )}
            {showWorkRecipientPicker && (
              <div className="flex flex-col gap-2 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/40 p-3">
                <span className="ps-ui-label text-[12.5px] text-[var(--ink-secondary)]">
                  {isCoauthored
                    ? "合著作品收件人（可选全部作者或指定一位作者）"
                    : "确认作品收件作者"}
                </span>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    aria-pressed={sendAllWorkAuthors}
                    className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[13px] text-[var(--ink-secondary)] aria-pressed:border-[var(--accent-vermilion)] aria-pressed:text-[var(--accent-vermilion-ink)]"
                    onClick={() => {
                      setSendAllWorkAuthors(true);
                      setSelectedWorkRecipients([]);
                    }}
                  >
                    {isCoauthored ? `全部作者（${workEligibleRecipients.length}）` : "全部开放作者"}
                  </button>
                  {workEligibleRecipients.map((recipient) => {
                    const checked = !sendAllWorkAuthors && explicitRecipientSlug === recipient.slug;
                    return (
                      <button
                        key={recipient.slug}
                        type="button"
                        aria-pressed={checked}
                        className="ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center gap-2 rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[13px] text-[var(--ink-secondary)] aria-pressed:border-[var(--accent-vermilion)] aria-pressed:text-[var(--accent-vermilion-ink)]"
                        onClick={() => {
                          setSendAllWorkAuthors(false);
                          setSelectedWorkRecipients([recipient.slug]);
                        }}
                      >
                        <MoonWindowAvatar
                          src={recipient.avatarUrl}
                          name={recipient.nickname}
                          size={24}
                        />
                        <span>{recipient.nickname}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        <label className="ps-ask-writing">
          <span className="ps-ui-label">问题内容</span>
          <textarea
            rows={6}
            maxLength={1000}
            value={question}
            placeholder="写下想问的话（最多 1000 字）…"
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>
        <div className="ps-ask-signature flex flex-wrap items-center gap-3">
          <span className="ps-ui-label text-[var(--ink-secondary)]">落款身份</span>
          {(
            [
              ["anonymous", "匿名", !allowAnon],
              ["account", "账号昵称", false],
              ...(viewerPens.length > 0 ? ([["pen", "笔名", false]] as const) : []),
            ] as const
          ).map(([key, label, disabled]) => (
            <button
              key={key}
              type="button"
              disabled={disabled}
              aria-pressed={identity === key}
              className="ps-ui-label min-h-[44px] min-w-[44px] cursor-pointer rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-3 text-[13px] text-[var(--ink-secondary)] aria-pressed:border-[var(--accent-vermilion)] aria-pressed:text-[var(--accent-vermilion-ink)] disabled:opacity-45"
              onClick={() => setIdentity(key)}
            >
              {label}
            </button>
          ))}
          {identity === "pen" && viewerPens.length > 0 && (
            <select
              value={penSlug || viewerPens[0]!.slug}
              onChange={(e) => setPenSlug(e.target.value)}
              className="min-h-[44px] rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-2.5 text-[13px] text-[var(--ink-primary)]"
            >
              {viewerPens.map((pen) => (
                <option key={pen.slug} value={pen.slug}>
                  {pen.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <WarmSwitch
          label="允许对方公开回答"
          description="关闭后回答仅限你与对方可见"
          checked={allowPublic}
          onCheckedChange={setAllowPublic}
        />

        {anonymousBlocked && (
          <p
            role="alert"
            className="ps-ui-label m-0 text-[13px] text-[var(--accent-vermilion-ink)]"
          >
            对方未开放匿名提问，请先手动选择「账号昵称」或「笔名」后再发送。
          </p>
        )}

        {error && <Feedback error={error} />}

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" className="ps-cta ps-cta--quiet" onClick={requestClose}>
            取消
          </button>
          <button
            type="button"
            className="ps-cta ps-cta--compact"
            disabled={
              submitting ||
              workDetailLoading ||
              Boolean(workDetailError) ||
              anonymousBlocked ||
              personTargetUnavailable ||
              workTargetUnavailable ||
              workRecipientUnavailable ||
              (mode === "work" && chosenWorkRecipients.length === 0) ||
              !question.trim()
            }
            onClick={() => void handleSend()}
          >
            {submitting ? "正在发送…" : "发送提问"}
          </button>
        </div>
      </div>
    </WarmDrawer>
  );
}
