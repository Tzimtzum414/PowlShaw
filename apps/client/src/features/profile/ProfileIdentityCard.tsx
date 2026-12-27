import { Icon, MoonWindowAvatar, PaperCard } from "@/components/primitives";
import type { ProfileDashboardViewProps } from "./ProfileDashboardView";

type Props = Pick<
  ProfileDashboardViewProps,
  "session" | "isDark" | "onToggleDark" | "inbox" | "onOpenLogin"
> & {
  onInbox: () => void;
  onAccount: () => void;
  onSettings: () => void;
  hasUpdate: boolean;
};

export function ProfileIdentityCard({
  session,
  isDark,
  onToggleDark,
  inbox,
  onOpenLogin,
  onInbox,
  onAccount,
  onSettings,
  hasUpdate,
}: Props) {
  const unread = inbox.filter((item) => !item.read).length;
  const account = session?.authenticated ? session : null;
  const accountName = account?.displayName.trim() || account?.username.trim() || "破晓账号";
  return (
    <div>
      <header className="mb-3 grid min-h-[56px] grid-cols-[minmax(0,1fr)_repeat(3,auto)] items-center gap-1">
        <h1 className="ps-display-title min-w-0 truncate text-[25px] leading-none tracking-[0.02em] lg:text-[28px]">
          我的
        </h1>
        <button
          type="button"
          className="profile-icon"
          aria-label={isDark ? "切换到日间" : "切换到夜间"}
          onClick={onToggleDark}
        >
          <Icon name={isDark ? "sun" : "moon"} size={19} />
        </button>
        <button
          type="button"
          className="profile-icon relative"
          aria-label={unread ? `站内消息，${unread} 条未读` : "站内消息"}
          onClick={onInbox}
        >
          <Icon name="bell" size={19} />
          {unread > 0 && (
            <span className="profile-badge" aria-hidden>
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </button>
        <button
          type="button"
          className="profile-icon"
          aria-label="设置"
          aria-description={hasUpdate ? "发现新版本" : undefined}
          aria-haspopup="dialog"
          onClick={onSettings}
        >
          <span className="relative" aria-hidden>
            <Icon name="settings" size={19} />
            {hasUpdate && (
              <span className="absolute -top-1 -right-1 size-2 rounded-full bg-[var(--accent-vermilion-ink)]" />
            )}
          </span>
        </button>
      </header>
      <PaperCard className="profile-identity-card">
        <button
          type="button"
          className="profile-identity"
          onClick={account ? onAccount : onOpenLogin}
          aria-label={account ? `管理账号，${accountName}` : "登录或注册破晓账号"}
        >
          {account ? (
            <MoonWindowAvatar guest={false} src={account.avatarUrl} name={accountName} size={58} />
          ) : (
            <MoonWindowAvatar guest={true} name="" size={58} />
          )}
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2.5">
              <span className="ps-display-title min-w-0 truncate text-[21px] leading-tight tracking-[0.01em] sm:text-[23px]">
                {account ? accountName : "本机书架"}
              </span>
              {account && (
                <span className="profile-hint shrink-0 text-[12px] text-[var(--ink-muted)]">
                  破晓成员
                </span>
              )}
            </span>
            <span className="ps-marginalia mt-1 line-clamp-2 block text-[13.5px] leading-snug text-[var(--ink-secondary)]">
              {account
                ? account.bio || account.primaryPenName || account.username
                : "登录后可参与共读和讨论"}
            </span>
          </span>
          {account ? (
            <Icon name="chevron-right" size={17} className="shrink-0" />
          ) : (
            <span className="ps-cta ps-cta--compact profile-signin-cta">登录 / 注册</span>
          )}
        </button>
      </PaperCard>
    </div>
  );
}
