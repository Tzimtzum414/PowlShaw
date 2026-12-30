import {
  isValidElement,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Bell,
  BookDashed,
  BookMarked,
  BookOpen,
  Bookmark,
  Calendar,
  Check,
  CheckCircle,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudOff,
  Compass,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileText,
  FileUp,
  Flame,
  FolderOpen,
  FolderPlus,
  Globe,
  Grid,
  Hash,
  HardDrive,
  Heart,
  Image as ImageIcon,
  Info,
  CircleHelp,
  History,
  Inbox,
  Keyboard,
  KeyRound,
  Layers,
  LayoutGrid,
  Library,
  Link2,
  List,
  Lock,
  LogIn,
  LogOut,
  Mail,
  Maximize2,
  Minimize2,
  MessageCircle,
  MessageSquare,
  Minus,
  Moon,
  MoreHorizontal,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  Palette,
  PenLine,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  Send,
  ScrollText,
  Settings,
  Share2,
  Shield,
  SlidersHorizontal,
  Smartphone,
  SortAsc,
  Sparkles,
  Square,
  Star,
  Sun,
  Tag,
  Trash2,
  Type,
  Unlock,
  Upload,
  User,
  Users,
  Volume2,
  Wand2,
  WifiOff,
  X,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from "lucide-react";

const ICON_REGISTRY = {
  "alert-circle": AlertCircle,
  "arrow-left": ArrowLeft,
  "arrow-right": ArrowRight,
  bell: Bell,
  "book-marked": BookMarked,
  "book-dashed": BookDashed,
  "book-open": BookOpen,
  bookmark: Bookmark,
  calendar: Calendar,
  check: Check,
  "check-circle": CheckCircle,
  "check-square": CheckSquare,
  "chevron-down": ChevronDown,
  "chevron-left": ChevronLeft,
  "chevron-right": ChevronRight,
  cloud: Cloud,
  "cloud-off": CloudOff,
  compass: Compass,
  copy: Copy,
  download: Download,
  edit: Edit3,
  eye: Eye,
  "eye-off": EyeOff,
  "file-text": FileText,
  "file-up": FileUp,
  flame: Flame,
  "folder-open": FolderOpen,
  "folder-plus": FolderPlus,
  globe: Globe,
  grid: Grid,
  hash: Hash,
  "hard-drive": HardDrive,
  heart: Heart,
  image: ImageIcon,
  info: Info,
  "help-circle": CircleHelp,
  history: History,
  inbox: Inbox,
  keyboard: Keyboard,
  "key-round": KeyRound,
  layers: Layers,
  "layout-grid": LayoutGrid,
  library: Library,
  link: Link2,
  list: List,
  lock: Lock,
  "log-in": LogIn,
  "log-out": LogOut,
  mail: Mail,
  maximize: Maximize2,
  minimize: Minimize2,
  "message-circle": MessageCircle,
  "message-square": MessageSquare,
  minus: Minus,
  moon: Moon,
  "more-horizontal": MoreHorizontal,
  "more-vertical": MoreVertical,
  "panel-left-close": PanelLeftClose,
  "panel-left-open": PanelLeftOpen,
  palette: Palette,
  "pen-line": PenLine,
  plus: Plus,
  quote: Quote,
  refresh: RefreshCw,
  "rotate-ccw": RotateCcw,
  "rotate-cw": RotateCw,
  "scroll-text": ScrollText,
  search: Search,
  send: Send,
  settings: Settings,
  share: Share2,
  shield: Shield,
  sliders: SlidersHorizontal,
  smartphone: Smartphone,
  "sort-asc": SortAsc,
  sparkles: Sparkles,
  square: Square,
  star: Star,
  sun: Sun,
  tag: Tag,
  trash: Trash2,
  type: Type,
  unlock: Unlock,
  upload: Upload,
  user: User,
  users: Users,
  "volume-2": Volume2,
  "wand-2": Wand2,
  "wifi-off": WifiOff,
  x: X,
  "zoom-in": ZoomIn,
  "zoom-out": ZoomOut,
} as const satisfies Record<string, LucideIcon>;

export type ClientIconName = keyof typeof ICON_REGISTRY;

export function Icon({
  name,
  size = 18,
  filled = false,
  className = "",
}: Readonly<{
  name: ClientIconName;
  size?: number;
  filled?: boolean;
  className?: string;
}>) {
  const Comp = ICON_REGISTRY[name];
  return (
    <Comp
      size={size}
      aria-hidden="true"
      fill={filled ? "currentColor" : "none"}
      className={`ps-icon-stroke shrink-0 ${className}`}
    />
  );
}

/** Authentic PowlShaw Crescent Moon & Flying Swallow BrandMark (`apps/web/public/brand-mark.svg`) */
export function BrandMark({
  size = 28,
  className = "",
}: Readonly<{
  size?: number;
  className?: string;
}>) {
  const maskId = `ps-brand-mask-${useId().replace(/:/g, "")}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 1000 1000"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="1000" height="1000">
          <rect width="1000" height="1000" fill="white" />
          <g transform="translate(468 502) scale(0.89) translate(-485 -495)">
            <path
              d="M30 208C144 252 256 226 366 244C452 258 512 302 552 358C596 308 636 278 668 262C640 252 612 244 586 234C660 220 720 196 772 198C826 200 874 224 914 252C854 252 812 286 782 356C738 462 688 586 576 666C502 718 420 744 344 770C308 810 264 854 206 878C228 840 254 802 286 770C232 814 178 860 124 878C168 818 222 762 288 716C372 658 450 598 470 548C484 516 472 486 430 470C350 440 248 432 156 426C112 422 84 402 68 368C126 374 184 366 234 350C136 338 66 286 30 208Z"
              fill="black"
              stroke="black"
              strokeWidth="32"
              strokeLinejoin="round"
            />
            <path
              d="M304 100C428 134 524 208 566 312C518 258 452 224 366 214C348 212 334 212 320 212C300 174 296 136 304 100Z"
              fill="black"
              stroke="black"
              strokeWidth="56"
              strokeLinejoin="round"
            />
          </g>
        </mask>
      </defs>
      <g mask={`url(#${maskId})`}>
        <path
          d="M636.5 152.9A370.0 370.0 0 1 1 164.9 624.5A340.0 340.0 0 1 0 636.5 152.9Z"
          fill="var(--accent-vermilion)"
        />
      </g>
      <g transform="translate(468 502) scale(0.89) translate(-485 -495)">
        <path
          fill="var(--ink-primary)"
          d="M304 100C428 134 524 208 566 312C518 258 452 224 366 214C348 212 334 212 320 212C300 174 296 136 304 100Z"
        />
        <path
          fill="var(--ink-primary)"
          d="M30 208C144 252 256 226 366 244C452 258 512 302 552 358C596 308 636 278 668 262C640 252 612 244 586 234C660 220 720 196 772 198C826 200 874 224 914 252C854 252 812 286 782 356C738 462 688 586 576 666C502 718 420 744 344 770C308 810 264 854 206 878C228 840 254 802 286 770C232 814 178 860 124 878C168 818 222 762 288 716C372 658 450 598 470 548C484 516 472 486 430 470C350 440 248 432 156 426C112 422 84 402 68 368C126 374 184 366 234 350C136 338 66 286 30 208Z"
        />
      </g>
    </svg>
  );
}

function sizedAvatarSrc(raw: string, size: number): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const target = size <= 48 ? 96 : size <= 96 ? 192 : 512;
  if (target === 512) return trimmed;
  return trimmed.replace(
    /(\/api\/media\/avatars\/[^/?#]+\/[a-f0-9]{64})-512\.webp$/i,
    `$1-${target}.webp`,
  );
}

/** D80 Privileged Moon-Window Double-Ring Circular Avatar */
export function MoonWindowAvatar({
  src,
  name = "",
  guest,
  size = 44,
  className = "",
}: Readonly<{
  src?: string | null | undefined;
  name?: string;
  /** Explicit session state takes precedence over legacy placeholder names. */
  guest?: boolean;
  size?: number;
  className?: string;
}>) {
  const displayName = name.trim();
  const isGuest = guest ?? /^(?:破|破晓|未登录|游客|访客|guest)$/i.test(displayName);
  const initial = isGuest ? undefined : Array.from(displayName)[0]?.toUpperCase();
  const originalSrc = src?.trim() ?? "";
  const preferredSrc = originalSrc ? sizedAvatarSrc(originalSrc, size) : "";
  const [fallbackToOriginal, setFallbackToOriginal] = useState(false);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [retryEpoch, setRetryEpoch] = useState(0);

  useEffect(() => {
    setFallbackToOriginal(false);
    setFailedSrc(null);
  }, [originalSrc, size]);

  useEffect(() => {
    if (!failedSrc || typeof window === "undefined") return;
    const onOnline = () => {
      setFailedSrc(null);
      setFallbackToOriginal(false);
      setRetryEpoch((n) => n + 1);
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [failedSrc]);

  const activeSrc =
    preferredSrc && !fallbackToOriginal && preferredSrc !== originalSrc
      ? preferredSrc
      : originalSrc;
  const ringPadding = size < 28 ? "p-[1.5px]" : "p-[2px]";

  return (
    <span
      className={`relative inline-flex shrink-0 items-center justify-center rounded-full ${ringPadding} ${className}`}
      style={{
        width: size,
        height: size,
        border: "1px solid color-mix(in oklab, var(--accent-vermilion) 58%, var(--border-hair))",
        backgroundColor: "var(--bg-sheet)",
      }}
    >
      <span
        className="flex h-full w-full items-center justify-center overflow-hidden rounded-full"
        style={{
          border: "1px solid var(--ps-border-card)",
          backgroundColor: "var(--bg-whisper)",
        }}
      >
        {activeSrc && activeSrc !== failedSrc ? (
          <img
            key={`${activeSrc}#${retryEpoch}`}
            src={activeSrc}
            onError={() => {
              if (!fallbackToOriginal && preferredSrc && preferredSrc !== originalSrc) {
                setFallbackToOriginal(true);
              } else {
                setFailedSrc(activeSrc);
              }
            }}
            alt={name}
            className="h-full w-full object-cover"
            loading="lazy"
          />
        ) : initial ? (
          <span
            className="ps-display-title select-none text-[var(--ink-primary)]"
            style={{ fontSize: Math.max(11, Math.round(size * 0.4)) }}
          >
            {initial}
          </span>
        ) : (
          <Icon
            name="user"
            size={Math.round(size * 0.48)}
            className="text-[var(--ink-secondary)]"
          />
        )}
      </span>
    </span>
  );
}

/** Signature PowlShaw Cross-Crop Hairline CTA (max 1 per screen) */
export function ArictiaButton({
  children,
  className = "",
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type={type} className={`ps-arictia-btn ${className}`} {...rest}>
      {children}
    </button>
  );
}

const ACTION_BUTTON_CLASS_NAME =
  "ps-action-btn ps-pressable inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center gap-2 rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-sheet)] font-[family-name:var(--font-ui)] text-[var(--ink-primary)] hover:bg-[var(--bg-whisper)] active:bg-[var(--bg-whisper)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-60";

/** Everyday actions and empty states share the same quiet outline, with optional editorial CTA tiers. */
export function ActionButton({
  className = "",
  type = "button",
  appearance = "default",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  appearance?: "default" | "primary" | "compact" | "quiet";
}) {
  const base =
    appearance === "primary"
      ? "ps-cta"
      : appearance === "compact"
        ? "ps-cta ps-cta--compact"
        : appearance === "quiet"
          ? "ps-cta ps-cta--quiet"
          : ACTION_BUTTON_CLASS_NAME;
  return <button {...rest} type={type} className={`${base} ${className}`} />;
}

export function SegmentTrack({
  count,
  index,
  children,
  className = "",
  ...group
}: Readonly<{
  count: number;
  index: number;
  children: ReactNode;
  role: "group" | "radiogroup" | "tablist";
  "aria-label": string;
  "aria-orientation"?: "horizontal";
  className?: string;
}>) {
  if (!Number.isInteger(count) || count <= 0) return null;
  return (
    <div
      {...group}
      className={`ps-segment ${className}`.trim()}
      style={{ "--ps-segment-count": count, "--ps-segment-index": index } as CSSProperties}
    >
      {Number.isInteger(index) && index >= 0 && index < count && (
        <span aria-hidden="true" className="ps-segment-thumb" />
      )}
      {children}
    </div>
  );
}

export function SegmentedTabs<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
}: Readonly<{
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel: string;
  /** @deprecated Both variants share the same track. */
  variant?: "default" | "flat";
}>) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const index = options.findIndex((option) => option.value === value);
  return (
    <SegmentTrack
      count={options.length}
      index={index}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
    >
      {options.map((option, i) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={i === index}
          tabIndex={i === Math.max(index, 0) ? 0 : -1}
          ref={(button) => {
            buttons.current[i] = button;
          }}
          className="ps-choice min-h-[44px] min-w-[44px] cursor-pointer border-0 bg-transparent font-[family-name:var(--font-ui)] text-[13px] font-medium leading-tight whitespace-nowrap"
          onClick={() => {
            if (i !== index) onChange(option.value);
          }}
          onKeyDown={(event) => {
            const count = options.length;
            let next: number;
            switch (event.key) {
              case "ArrowLeft":
              case "ArrowRight": {
                const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
                const step = (event.key === "ArrowRight") !== rtl ? 1 : -1;
                next = (i + count + step) % count;
                break;
              }
              case "ArrowUp":
                next = (i + count - 1) % count;
                break;
              case "ArrowDown":
                next = (i + 1) % count;
                break;
              case "Home":
                next = 0;
                break;
              case "End":
                next = count - 1;
                break;
              default:
                return;
            }
            event.preventDefault();
            buttons.current[next]?.focus({ preventScroll: true });
            if (next !== index) onChange(options[next]!.value);
          }}
        >
          {option.label}
        </button>
      ))}
    </SegmentTrack>
  );
}

export { SegmentedTabs as SlidingSegmentedControl };

export function TopProgressThread({ active }: { active: boolean }) {
  return (
    <div className="pointer-events-none sticky top-0 z-10 h-0">
      {active && <div className="ps-progress-thread" role="progressbar" aria-label="正在更新" />}
    </div>
  );
}

export function AsyncActionButton({
  action,
  children,
  pendingLabel = "处理中…",
  doneLabel,
  errorLabel = "操作失败，重试",
  completed = false,
  completedContent,
  className = "",
  disabled,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick" | "type"> & {
  action: () => Promise<void>;
  pendingLabel?: string;
  doneLabel: string;
  errorLabel?: string | ((error: unknown) => string);
  completed?: boolean;
  completedContent?: ReactNode;
}) {
  const [state, setState] = useState<"idle" | "pending" | "done" | { error: string }>("idle");
  useEffect(() => {
    if (state !== "done") return;
    const timeout = window.setTimeout(() => setState("idle"), 900);
    return () => window.clearTimeout(timeout);
  }, [state]);

  const pending = state === "pending";
  const done = state === "done";
  // Let a parent commit fresh data immediately without interrupting the acknowledgement.
  if (completed && !pending && !done) return <>{completedContent}</>;

  async function run() {
    setState("pending");
    try {
      await action();
      setState("done");
    } catch (error) {
      setState({ error: typeof errorLabel === "function" ? errorLabel(error) : errorLabel });
    }
  }

  return (
    <ActionButton
      {...rest}
      type="button"
      className={`gap-1 ${className}`}
      aria-busy={pending}
      aria-live="polite"
      disabled={disabled || pending || done}
      onClick={run}
    >
      {pending ? (
        pendingLabel
      ) : done ? (
        <>
          <Icon name="check" size={16} />
          {doneLabel}
        </>
      ) : typeof state === "object" ? (
        <span className="text-[var(--accent-vermilion-ink)]">{state.error}</span>
      ) : (
        children
      )}
    </ActionButton>
  );
}

export function WarmSwitch({
  checked,
  onCheckedChange,
  label,
  description,
  disabled = false,
  className = "",
}: Readonly<{
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
}>) {
  const labelId = useId();
  const descriptionId = useId();
  return (
    <div className={`flex min-h-[44px] items-center justify-between gap-4 ${className}`}>
      {label || description ? (
        <div className="min-w-0">
          {label ? (
            <div id={labelId} className="ps-ui-label text-[13px] text-[var(--ink-primary)]">
              {label}
            </div>
          ) : null}
          {description ? (
            <div
              id={descriptionId}
              className="ps-ui-label mt-0.5 text-[12px] text-[var(--ink-secondary)]"
            >
              {description}
            </div>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={label ? labelId : undefined}
        aria-label={label ? undefined : "切换"}
        aria-describedby={description ? descriptionId : undefined}
        disabled={disabled}
        onClick={() => onCheckedChange(!checked)}
        className="inline-flex min-h-[44px] w-[48px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--ps-radius-switch)] border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ink-primary)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        {/* Keep the track independent of the profile row's legacy button and span styles. */}
        <span
          aria-hidden="true"
          className="pointer-events-none flex h-[26px] w-[44px] shrink-0 items-center rounded-[var(--ps-radius-switch)] p-[2px] motion-safe:transition-colors motion-safe:duration-[180ms]"
          style={{
            border: checked
              ? "1px solid var(--accent-vermilion)"
              : "1px solid var(--border-control)",
            backgroundColor: checked ? "var(--accent-vermilion)" : "var(--bg-whisper)",
          }}
        >
          <span
            className={`size-[20px] shrink-0 rounded-full motion-safe:transition-transform motion-safe:duration-[180ms] motion-safe:ease-[var(--ease-editorial)] ${
              checked
                ? "translate-x-[18px] bg-[var(--bg-sheet)]"
                : "translate-x-0 bg-[var(--border-control)]"
            }`}
          />
        </span>
      </button>
    </div>
  );
}

export function EditorialSectionHeader({
  eyebrow,
  title,
  action,
  className = "",
}: Readonly<{
  eyebrow: string;
  title: string;
  action?: ReactNode;
  className?: string;
}>) {
  return (
    <header className={`flex min-w-0 items-end justify-between gap-4 ${className}`}>
      <div className="min-w-0">
        <p className="ps-latin-eyebrow m-0 text-[var(--accent-vermilion-ink)]">{eyebrow}</p>
        <h2 className="ps-display-title m-0 mt-1 text-[clamp(1.35rem,3vw,1.9rem)] leading-tight text-[var(--ink-primary)]">
          {title}
        </h2>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </header>
  );
}

export type FleuronVariant = "cjk-rings" | "eclipse-phases";

export function Fleuron({
  variant = "cjk-rings",
  className = "",
}: Readonly<{
  variant?: FleuronVariant;
  className?: string;
}>) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 120 28"
      className={`h-7 w-[120px] text-[var(--accent-vermilion-ink)] ${className}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.15"
    >
      {variant === "cjk-rings" ? (
        <>
          <circle cx="52" cy="14" r="7" />
          <circle cx="60" cy="14" r="7" />
          <circle cx="68" cy="14" r="7" />
          <path d="M18 14h24M78 14h24" strokeLinecap="round" opacity=".55" />
          <path d="M13 14h2M105 14h2" strokeLinecap="round" opacity=".55" />
        </>
      ) : (
        <>
          <circle cx="43" cy="14" r="7" opacity=".36" />
          <path
            d="M43 7a7 7 0 0 1 0 14a5 5 0 0 0 0-14Z"
            fill="currentColor"
            stroke="none"
            opacity=".62"
          />
          <circle cx="60" cy="14" r="7" opacity=".68" />
          <circle cx="77" cy="14" r="7" />
          <path d="M15 14h17M88 14h17" strokeLinecap="round" opacity=".55" />
        </>
      )}
    </svg>
  );
}

/** Subtle dashed seal stamp. */
export function Stamp({
  children,
  tone = "vermilion",
  className = "",
}: Readonly<{
  children: ReactNode;
  tone?: "vermilion" | "celadon" | "indigo" | "neutral";
  className?: string;
}>) {
  const styleMap = {
    vermilion: {
      color: "var(--accent-vermilion-ink)",
      borderColor: "color-mix(in oklab, var(--accent-vermilion) 45%, transparent)",
      backgroundColor: "color-mix(in oklab, var(--accent-vermilion) 7%, transparent)",
    },
    celadon: {
      color: "var(--zone-salon-ink)",
      borderColor: "color-mix(in oklab, var(--zone-salon-accent) 45%, transparent)",
      backgroundColor: "color-mix(in oklab, var(--zone-salon-accent) 8%, transparent)",
    },
    indigo: {
      color: "var(--accent-indigo-ink)",
      borderColor: "color-mix(in oklab, var(--accent-indigo) 45%, transparent)",
      backgroundColor: "color-mix(in oklab, var(--accent-indigo) 8%, transparent)",
    },
    neutral: {
      color: "var(--ink-secondary)",
      borderColor: "var(--ps-border-card-strong)",
      backgroundColor: "var(--bg-whisper)",
    },
  }[tone];

  return (
    <span
      className={`ps-ui-label inline-flex items-center gap-1 rounded-[2px] border border-dashed px-1.5 py-0.5 text-[12px] leading-tight ${className}`}
      style={styleMap}
    >
      {children}
    </span>
  );
}

export function PaperCard({
  children,
  className = "",
}: Readonly<{
  children: ReactNode;
  className?: string;
}>) {
  return <section className={`ps-card ${className}`}>{children}</section>;
}

/**
 * Modern Web Guidance compliant modal dialog:
 * - Uses native `<dialog closedby="any">` + `showModal()`
 * - Implements Safari fallback for outside-click light-dismiss
 * - Implements WebKit/Firefox `data-closing` exit transition fallback
 */
let cachedDisplayTransitionSupport: boolean | null = null;
function supportsTopLayerExit(): boolean {
  if (typeof window === "undefined" || !document.body) return false;
  if (!window.CSS?.supports?.("overlay", "auto")) return false;
  if (cachedDisplayTransitionSupport !== null) return cachedDisplayTransitionSupport;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete")) {
    cachedDisplayTransitionSupport = false;
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText =
    "transition: display 1s; transition-behavior: allow-discrete; display: block;";
  document.body.appendChild(probe);
  void getComputedStyle(probe).display;
  probe.style.display = "none";
  cachedDisplayTransitionSupport = getComputedStyle(probe).display === "block";
  probe.remove();
  return cachedDisplayTransitionSupport;
}

const modalSelector = 'dialog[open], [aria-modal="true"]';
const DIALOG_EXIT_MS = 220;

// Insertion order follows showModal(), including sibling dialogs. Each opening
// owns a distinct cleanup token so a late teardown cannot retire a newer one.
const modalHosts = new Map<HTMLElement, () => void>();
const privacyBlockers = new Set<symbol>();
const libraryReaders = new Set<symbol>();
const hostListeners = new Set<() => void>();

function notifyHostChange() {
  for (const listener of hostListeners) listener();
}

function onModalHostClose(event: Event) {
  const host = event.currentTarget;
  if (host instanceof HTMLDialogElement && event.target === host && !host.open) {
    modalHosts.get(host)?.();
  }
}

export function registerModalHost(host: HTMLElement) {
  const release = () => unregisterModalHost(host, release);
  modalHosts.delete(host);
  modalHosts.set(host, release);
  host.addEventListener("close", onModalHostClose);
  notifyHostChange();
  return release;
}

export function unregisterModalHost(host: HTMLElement, token: () => void) {
  if (modalHosts.get(host) !== token) return;
  host.removeEventListener("close", onModalHostClose);
  modalHosts.delete(host);
  notifyHostChange();
}

export function registerPrivacyBlocker() {
  const token = Symbol();
  privacyBlockers.add(token);
  notifyHostChange();
  return () => {
    if (privacyBlockers.delete(token)) notifyHostChange();
  };
}

export function isLibraryReaderActive() {
  return libraryReaders.size > 0;
}

export function registerLibraryReaderActive(host?: HTMLElement) {
  const token = Symbol();
  libraryReaders.add(token);
  const release = host && registerModalHost(host);
  if (!host) notifyHostChange();
  return () => {
    if (!libraryReaders.delete(token)) return;
    // Native close may already have retired the host before React unmounts.
    if (host && release && modalHosts.get(host) === release) release();
    else notifyHostChange();
  };
}

// The reader listens on window in capture phase. Register before it mounts so
// key repeats after a drawer unmounts cannot dismiss the reader underneath.
if (typeof window !== "undefined") {
  const preventReaderEscapeRepeat = (event: KeyboardEvent) => {
    if (
      event.key === "Escape" &&
      event.repeat &&
      document.querySelector('dialog[open][data-ps-library-reader="true"]')
    ) {
      event.preventDefault();
    }
  };
  window.addEventListener("keydown", preventReaderEscapeRepeat, true);
  const hot = (import.meta as ImportMeta & { hot?: { dispose(cb: () => void): void } }).hot;
  hot?.dispose(() => window.removeEventListener("keydown", preventReaderEscapeRepeat, true));
}

// Native top-layer ordering keeps a drawer above the reader, and a later
// dialog above the drawer, even when the layers are siblings in the DOM.
function openModal(dialog: HTMLDialogElement, openerRef: RefObject<Element | null>) {
  // Strict Mode can reopen the same dialog while its control still has focus.
  if (!dialog.contains(document.activeElement)) openerRef.current = document.activeElement;
  const opener = openerRef.current;
  const owner =
    opener?.closest<HTMLElement>(modalSelector) ??
    dialog.parentElement?.closest<HTMLElement>(modalSelector);
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  const release = registerModalHost(dialog);
  // A portal's React ancestors can live outside the dialog. Tab follows the DOM.
  dialog.addEventListener("keydown", trapModalTab);

  return () => {
    dialog.removeEventListener("keydown", trapModalTab);
    if (!dialog.open) {
      release();
      return;
    }
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    release();

    // Reader controls can still be inert during unmount. Retry after the
    // commit only if native focus return left no control focused.
    window.requestAnimationFrame(() => {
      if (dialog.open) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== owner) return;
      if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) {
        opener.focus({ preventScroll: true });
        if (document.activeElement === opener) return;
      }
      const fallback =
        (owner?.isConnected && owner.matches(modalSelector) ? owner : null) ??
        document.querySelector<HTMLElement>(".reader-stage[tabindex]") ??
        document.querySelector<HTMLElement>(".ps-reader-root") ??
        document.querySelector<HTMLElement>("main") ??
        document.getElementById("root");
      if (!fallback) return;
      if (!fallback.matches("dialog, [tabindex]")) fallback.tabIndex = -1;
      fallback.focus({ preventScroll: true });
    });
  };
}

function modalTabStops(dialog: HTMLElement) {
  const controls = dialog.querySelectorAll<HTMLElement>(
    'button, [href], input, select, textarea, details > summary:first-of-type, [contenteditable="true"], [tabindex]',
  );
  return Array.from(controls).filter(
    (element) =>
      element.tabIndex >= 0 &&
      element.closest(modalSelector) === dialog &&
      !element.matches(":disabled") &&
      !element.closest('[hidden], [inert], [aria-hidden="true"]') &&
      element.getAttribute("aria-disabled") !== "true" &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility === "visible",
  );
}

function handleModalEscape(event: ReactKeyboardEvent<HTMLDialogElement>, onClose: () => void) {
  // A nested modal's keyboard events can bubble through the reader or another drawer.
  if (
    event.key !== "Escape" ||
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    !(event.target instanceof Element) ||
    event.target.closest(modalSelector) !== event.currentTarget
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat && !event.currentTarget.hasAttribute("data-closing")) onClose();
}

function trapModalTab(event: KeyboardEvent) {
  const dialog = event.currentTarget;
  if (
    event.key !== "Tab" ||
    event.defaultPrevented ||
    event.isComposing ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    !(dialog instanceof HTMLElement) ||
    !(event.target instanceof Element) ||
    event.target.closest(modalSelector) !== dialog
  )
    return;
  const stops = modalTabStops(dialog);
  const first = stops[0];
  const last = stops.at(-1);
  const active = document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    !stops.includes(active) ||
    active === (event.shiftKey ? first : last)
  ) {
    event.preventDefault();
    ((event.shiftKey ? last : first) ?? dialog).focus();
  }
}

export function WarmDialog({
  hideHeader = false,
  open,
  onClose,
  title,
  subtitle,
  headerLeft,
  footer,
  fullHeightMobile = false,
  bodyClassName = "",
  widthClass = "w-[min(460px,calc(100vw-24px))]",
  children,
}: Readonly<{
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  headerLeft?: ReactNode;
  footer?: ReactNode;
  fullHeightMobile?: boolean;
  bodyClassName?: string;
  hideHeader?: boolean;
  widthClass?: string;
  children: ReactNode;
}>) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<Element | null>(null);
  const closeRef = useRef<(() => void) | null>(null);

  // Conditional mounts bypass the animated close path.
  useLayoutEffect(() => () => closeRef.current?.(), []);

  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      el.removeAttribute("data-closing");
      if (!el.open) closeRef.current = openModal(el, openerRef);
      else notifyHostChange();
      return;
    }
    const close = () => {
      closeRef.current?.();
      closeRef.current = null;
      el.removeAttribute("data-closing");
    };
    // A native close can precede the controlled prop update. Still detach the
    // DOM key listener and discard the stale close handler.
    if (!el.open) {
      close();
      return;
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!reduced.matches && !supportsTopLayerExit()) {
      el.setAttribute("data-closing", "");
      notifyHostChange();
      const complete = () => {
        cleanup();
        close();
      };
      const timer = window.setTimeout(complete, DIALOG_EXIT_MS);
      const finish = (event: TransitionEvent) => {
        if (
          event.target === el &&
          event.propertyName === "opacity" &&
          !event.pseudoElement &&
          getComputedStyle(el).opacity === "0"
        ) {
          complete();
        }
      };
      const onMotionChange = () => {
        if (reduced.matches) complete();
      };
      const cleanup = () => {
        window.clearTimeout(timer);
        el.removeEventListener("transitionend", finish);
        reduced.removeEventListener("change", onMotionChange);
      };
      el.addEventListener("transitionend", finish);
      reduced.addEventListener("change", onMotionChange);
      return cleanup;
    }
    close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: "any" } as Record<string, string>)}
      aria-label={title}
      className={`ps-dialog overscroll-contain ${fullHeightMobile ? "ps-dialog--studio" : ""}`.trim()}
      style={{ top: "var(--ps-overlay-top)", bottom: "var(--ps-overlay-bottom)" }}
      onKeyDown={(event) => handleModalEscape(event, onClose)}
      onCancel={(e) => {
        e.stopPropagation();
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        if (open) onClose();
      }}
      onClose={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget && !e.currentTarget.open && open) onClose();
      }}
      onClick={(e) => {
        const el = dialogRef.current;
        if (!open || !el || e.target !== el) return;
        const rect = el.getBoundingClientRect();
        const inside =
          rect.top <= e.clientY &&
          e.clientY <= rect.top + rect.height &&
          rect.left <= e.clientX &&
          e.clientX <= rect.left + rect.width;
        if (!inside) onClose();
      }}
    >
      <div
        className={`ps-dialog-panel flex flex-col overflow-hidden rounded-[var(--ps-radius-modal)] border border-[var(--ps-border-card-strong)] ps-surface-mist shadow-[var(--ps-shadow-float)] ${widthClass}`}
        style={
          fullHeightMobile ? undefined : { maxHeight: "calc(var(--ps-overlay-available) - 24px)" }
        }
      >
        {!hideHeader && (
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-hair)] px-5 py-3">
            <div className="flex min-w-0 items-center gap-2">
              {headerLeft}
              <div className="min-w-0">
                <h2 className="ps-display-title m-0 truncate text-[20px] leading-snug text-[var(--ink-primary)]">
                  {title}
                </h2>
                {subtitle ? (
                  <p className="mt-1 mb-0 line-clamp-2 font-[family-name:var(--font-ui)] text-[13px] font-medium leading-relaxed text-[var(--ink-secondary)] [overflow-wrap:anywhere]">
                    {subtitle}
                  </p>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              aria-label={`关闭${title}`}
              onClick={onClose}
              className="ps-touch-btn -mr-2 flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)]"
            >
              <Icon name="x" size={18} />
            </button>
          </div>
        )}
        <div className={`ps-drawer-scroll px-5 py-4 ${bodyClassName}`.trim()}>{children}</div>
        {footer ? <div className="ps-dialog-footer">{footer}</div> : null}
      </div>
    </dialog>
  );
}

/**
 * Adaptive Sheet / Overlay distinguishing short-lived utility actions vs sustained reading surfaces:
 * - `< 640px`: swipe-to-dismiss bottom sheet.
 * - `>= 640px` (`presentation="quick"`, default): right-aligned utility drawer / floating panel (`388px`) for quick controls & menus.
 * - `>= 640px` (`presentation="reading"`): centered wide editorial reading sheet (`min(760px, 88vw)`) with optional full-width expand toggle.
 */
export function WarmDrawer({
  open,
  onClose,
  title,
  headerLeft,
  headerRight,
  maxHeightClass = "max-h-[78dvh]",
  mobileHeight = "browse",
  presentation = "quick",
  scrimLight = false,
  desktopFloating = false,
  autoHeightDesktop = false,
  children,
}: Readonly<{
  open: boolean;
  onClose: () => void;
  title: string;
  headerLeft?: ReactNode;
  headerRight?: ReactNode;
  maxHeightClass?: string;
  mobileHeight?: "browse" | "compact";
  presentation?: "quick" | "reading";
  scrimLight?: boolean;
  desktopFloating?: boolean;
  autoHeightDesktop?: boolean;
  children: ReactNode;
}>) {
  const isReading = presentation === "reading";
  const [expanded, setExpanded] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const scrimRef = useRef<HTMLButtonElement | null>(null);
  const headingId = `ps-drawer-heading-${useId().replace(/:/g, "")}`;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const openerRef = useRef<Element | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    startTime: number;
    height: number;
    lastDy: number;
  } | null>(null);

  useLayoutEffect(() => {
    if (!open) setExpanded(false);
  }, [open]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const close = openModal(dialog, openerRef);
    return () => {
      dragRef.current = null;
      close();
    };
  }, [open]);

  // The unlayered tier rules outrank Tailwind's max-h utilities. Preserve a caller's
  // smaller mobile cap without overriding desktop or custom preview geometry.
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!open || !panel) return;
    const requested = maxHeightClass.match(/(?:^|\s)max-h-\[(\d+)dvh\](?=\s|$)/)?.[1];
    if (!requested || Number(requested) >= (mobileHeight === "compact" ? 85 : 92)) return;
    const mobile = window.matchMedia("(max-width: 639px)");
    const applyLimit = () => {
      panel.style.maxHeight = mobile.matches
        ? `min(${requested}dvh, var(--ps-overlay-available))`
        : "";
    };
    applyLimit();
    mobile.addEventListener("change", applyLimit);
    return () => {
      mobile.removeEventListener("change", applyLimit);
      panel.style.maxHeight = "";
    };
  }, [open, maxHeightClass, mobileHeight]);

  // Switching pages (for example, Typography to Fonts) removes the trigger.
  // Keep focus in the drawer without reopening it or replacing its opener.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog?.open) return;
    const active = document.activeElement;
    if (active !== document.body && active !== dialog && active !== scrimRef.current) return;
    const first = modalTabStops(dialog)[0];
    (first ?? dialog.querySelector<HTMLElement>(`#${headingId}`))?.focus({ preventScroll: true });
  }, [headingId, open, title]);

  if (!open) return null;

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    const panel = panelRef.current;
    const scrim = scrimRef.current;
    if (panel) {
      panel.removeAttribute("data-dragging");
      panel.style.transform = "";
    }
    if (scrim) {
      scrim.removeAttribute("data-dragging");
      scrim.style.transition = "";
      scrim.style.opacity = "";
    }
    return drag;
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      data-presentation={presentation}
      className={`ps-drawer fixed inset-0 mt-auto mb-0 h-full w-full max-w-none flex-col justify-end overflow-visible overscroll-contain border-0 bg-transparent p-0 text-inherit open:flex sm:my-auto sm:justify-center ${
        isReading ? "sm:items-center sm:px-6" : "sm:items-end"
      }`}
      style={{ paddingBottom: "var(--ps-overlay-bottom)" }}
      onKeyDown={(event) => handleModalEscape(event, onClose)}
      onCancel={(event) => {
        event.stopPropagation();
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && !event.currentTarget.open) onClose();
      }}
    >
      {/* Translucent scrim keeping reader paper live & visible */}
      <button
        ref={scrimRef}
        type="button"
        tabIndex={-1}
        aria-label="收起面板"
        onClick={onClose}
        className="ps-sheet-scrim fixed inset-0 border-0 p-0 cursor-default"
        style={{
          backgroundColor: scrimLight ? "var(--ps-reader-scrim)" : "var(--ps-dialog-backdrop)",
        }}
      />

      {/* Drawer body with 1:1 pointer swipe-to-dismiss on mobile sheet header */}
      <div
        ref={panelRef}
        data-mobile-height={mobileHeight}
        data-presentation={presentation}
        data-expanded={isReading && expanded ? "true" : undefined}
        className={`ps-sheet-panel relative z-10 flex w-full flex-col overflow-hidden rounded-t-[var(--ps-radius-drawer)] border-t border-[var(--border-hair)] shadow-[var(--ps-shadow-float)] sm:max-h-none ${
          isReading
            ? "ps-drawer-reading sm:rounded-[var(--ps-radius-modal)] sm:border sm:border-[var(--ps-border-card-strong)]"
            : desktopFloating
              ? "ps-drawer-floating sm:w-[388px] sm:rounded-[var(--ps-radius-modal)]"
              : "sm:h-full sm:w-[388px] sm:rounded-l-[var(--ps-radius-modal)] sm:rounded-r-none sm:border-t-0 sm:border-l"
        } ${autoHeightDesktop ? "ps-drawer-compact" : ""} ${maxHeightClass}`}
        style={{
          paddingBottom: "8px",
          paddingLeft: "var(--ps-safe-left)",
          paddingRight: "var(--ps-safe-right)",
        }}
      >
        {/* Subtle handle + draggable top region for mobile bottom sheet */}
        <div
          className="flex touch-pan-x flex-col"
          onPointerDown={(e) => {
            if (dragRef.current || window.innerWidth >= 640 || e.button !== 0) return;
            if ((e.target as HTMLElement).closest("button, a, input, select, textarea, summary"))
              return;
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = {
              pointerId: e.pointerId,
              startY: e.clientY,
              startTime: performance.now(),
              height: panelRef.current?.offsetHeight ?? 320,
              lastDy: 0,
            };
            panelRef.current?.setAttribute("data-dragging", "true");
            const scrim = scrimRef.current;
            if (scrim) {
              scrim.setAttribute("data-dragging", "true");
              scrim.style.transition = "none";
            }
          }}
          onPointerMove={(e) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== e.pointerId) return;
            const rawDy = e.clientY - drag.startY;
            const dy = rawDy >= 0 ? rawDy : rawDy * 0.18;
            drag.lastDy = dy;
            const panel = panelRef.current;
            const scrim = scrimRef.current;
            if (panel) {
              panel.style.transform = `translate3d(0, ${Math.round(dy)}px, 0)`;
            }
            if (scrim && panel) {
              const h = Math.max(180, drag.height);
              const progress = Math.max(0, Math.min(1, 1 - Math.max(0, dy) / h));
              scrim.style.opacity = String(progress);
            }
          }}
          onPointerUp={(e) => {
            // Pointer capture releases automatically after pointerup / pointercancel.
            const drag = finishDrag(e);
            if (!drag) return;
            const dy = drag.lastDy;
            const dt = Math.max(16, performance.now() - drag.startTime);
            const velocity = dy / dt;
            if (dy > Math.min(120, drag.height * 0.34) || (dy > 28 && velocity > 0.45)) {
              onClose();
            }
          }}
          onPointerCancel={finishDrag}
          onLostPointerCapture={finishDrag}
        >
          <div className="flex justify-center pt-2.5 pb-1 sm:hidden" aria-hidden="true">
            <span className="h-1 w-9 rounded-full bg-[var(--border-control)]" />
          </div>

          <div
            className={`ps-drawer-heading flex items-center justify-between gap-2 border-b border-[var(--border-hair)] py-2.5 ${
              isReading ? "px-4 sm:px-6" : "px-4"
            }`}
          >
            <div className="flex min-w-0 items-center gap-2">
              {headerLeft}
              <h2
                id={headingId}
                tabIndex={-1}
                className={`ps-display-title m-0 truncate text-[var(--ink-primary)] ${
                  isReading ? "text-[17px] sm:text-[18px]" : "text-[16px]"
                }`}
              >
                {title}
              </h2>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {headerRight}
              {isReading ? (
                <button
                  type="button"
                  aria-label={expanded ? "还原阅读窗口宽度" : "展开宽幅阅读"}
                  aria-pressed={expanded}
                  onClick={() => setExpanded((prev) => !prev)}
                  className="ps-touch-btn ps-pressable hidden cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)] hover:text-[var(--ink-primary)] sm:flex"
                >
                  <Icon name={expanded ? "minimize" : "maximize"} size={16} />
                </button>
              ) : null}
              <button
                type="button"
                aria-label={`关闭${title}`}
                onClick={onClose}
                className="ps-touch-btn ps-pressable -mr-1.5 flex cursor-pointer items-center justify-center rounded-[var(--ps-radius-control)] border-0 bg-transparent text-[var(--ink-secondary)] hover:bg-[var(--bg-whisper)]"
              >
                <Icon name="x" size={18} />
              </button>
            </div>
          </div>
        </div>

        <div
          className={`ps-drawer-scroll flex-1 ${isReading ? "px-4 py-4 sm:px-7 sm:py-5" : "px-4 py-3.5"}`}
        >
          {children}
        </div>
      </div>
    </dialog>
  );
}

export function EmptyPlate({
  title,
  description,
  primaryAction,
  secondaryActions,
}: Readonly<{
  title: string;
  description?: string;
  primaryAction?: ReactNode;
  secondaryActions?: ReactNode;
  /** @deprecated Empty states use the same rule regardless of category. */
  icon?: ClientIconName;
  /** @deprecated Retained for existing callers. */
  illustration?: "shelf" | "coreading" | "circle" | "salon" | "library" | "notes";
}>) {
  // Existing lobby and feed callers pass their action as an ArictiaButton.
  const action =
    isValidElement<ButtonHTMLAttributes<HTMLButtonElement>>(primaryAction) &&
    primaryAction.type === ArictiaButton ? (
      <ActionButton {...primaryAction.props} />
    ) : (
      primaryAction
    );
  return (
    <div className="mx-auto flex w-full max-w-[420px] flex-1 flex-col items-center justify-center px-6 py-12 text-center sm:py-16">
      <span
        aria-hidden="true"
        className="mb-5 h-[5px] w-16 border-y border-[var(--ps-border-card-strong)]"
      />
      <h2 className="ps-display-title m-0 text-[21px] leading-snug text-[var(--ink-primary)] sm:text-[23px]">
        {title}
      </h2>
      {description ? (
        <p className="m-0 mt-2.5 max-w-[22em] font-[family-name:var(--font-ui)] text-[14px] leading-relaxed text-pretty text-[var(--ink-secondary)]">
          {description}
        </p>
      ) : null}
      {action ? <div className="mt-6">{action}</div> : null}
      {secondaryActions ? (
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-5 gap-y-2">
          {secondaryActions}
        </div>
      ) : null}
    </div>
  );
}

export function OfflineBanner({
  pendingCount = 0,
}: Readonly<{
  pendingCount?: number;
}>) {
  return (
    <div
      role="status"
      className="ps-ui-label flex items-center justify-between gap-2 rounded-[2px] border border-[var(--border-hair)] border-l-2 border-l-[var(--accent-vermilion)] bg-[var(--bg-whisper)] px-3.5 py-2 text-[12px] text-[var(--ink-secondary)]"
    >
      <span className="flex items-center gap-2">
        <Icon name="wifi-off" size={14} />
        <span>当前离线，仅显示已缓存内容</span>
      </span>
      {pendingCount > 0 ? (
        <span className="ps-tabular shrink-0 text-[var(--accent-vermilion-ink)]">
          {pendingCount} 条待发送
        </span>
      ) : null}
    </div>
  );
}

export interface ToastItem {
  readonly id: string;
  readonly message: string;
  readonly tone?: "neutral" | "success" | "error";
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}

// Both the lazy lock and its Suspense curtain are native modal dialogs. Never
// portal into either of them, even if another dialog is also open underneath.
const privacyCurtain =
  'dialog:not(.ps-dialog, [data-ps-library-reader]):is([aria-label="应用锁"], [aria-label="隐私保护"])';

// Until all raw dialogs register, also check the native curtain and focused
// layer on activation and dialog events. Never search newly inserted subtrees.
function toastBlocked() {
  return (
    document.hidden ||
    privacyBlockers.size > 0 ||
    !!document.querySelector(`${privacyCurtain}[open]`)
  );
}

function resolveToastHost(reading: boolean, shellTarget?: HTMLElement | null) {
  if (toastBlocked()) return null;
  const focused = document.activeElement?.closest<HTMLElement>(modalSelector);
  const latest = Array.from(modalHosts.keys()).at(-1);
  const modal =
    focused && !modalHosts.has(focused)
      ? focused
      : (latest ?? focused ?? document.querySelector<HTMLElement>(modalSelector));
  const fullscreen = document.fullscreenElement;
  const host =
    modal ??
    (fullscreen instanceof HTMLElement ? fullscreen : null) ??
    (!reading ? shellTarget : null) ??
    document.body;
  if (
    !host.isConnected ||
    host.closest('[hidden], [inert], [aria-hidden="true"], [data-closing]') ||
    host.matches(privacyCurtain) ||
    // ConfirmDialog marks its safe decision with native autofocus before opening.
    (host.matches(".ps-dialog") && host.querySelector("button[autofocus][aria-describedby]"))
  )
    return null;
  return host;
}

function useToastHost(reading: boolean, privateScreen: boolean, shellTarget?: HTMLElement | null) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const [libraryActive, setLibraryActive] = useState(false);
  useLayoutEffect(() => {
    if (privateScreen) {
      setTarget(null);
      return;
    }
    let layer: Element | null = null;
    const sync = () => {
      layer = document.activeElement?.closest(modalSelector) ?? null;
      const active = isLibraryReaderActive();
      setLibraryActive(active);
      setTarget(resolveToastHost(reading || active, shellTarget));
    };
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest(modalSelector) !== layer) sync();
    };
    const onDialog = (event: Event) => {
      if (event.target instanceof HTMLDialogElement) sync();
    };
    hostListeners.add(sync);
    document.addEventListener("fullscreenchange", sync);
    document.addEventListener("visibilitychange", sync);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("toggle", onDialog, true);
    document.addEventListener("close", onDialog, true);
    sync();
    return () => {
      hostListeners.delete(sync);
      document.removeEventListener("fullscreenchange", sync);
      document.removeEventListener("visibilitychange", sync);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("toggle", onDialog, true);
      document.removeEventListener("close", onDialog, true);
    };
  }, [reading, privateScreen, shellTarget]);
  const host = privateScreen ? null : target;
  const insideReader = reading || libraryActive || !!host?.closest("[data-ps-library-reader]");
  return { host, insideReader };
}

function useToastTimers(
  toasts: readonly ToastItem[],
  host: HTMLElement | null,
  focusedCard: HTMLElement | null,
  onDismiss: (id: string) => void,
) {
  const dismiss = useEffectEvent((toast: ToastItem) => {
    if (toasts.includes(toast)) onDismiss(toast.id);
  });
  const remaining = useRef(new Map<ToastItem, number>());
  useLayoutEffect(() => {
    // The same id can name a new retry. Carry time only for the same object.
    const times = new Map<ToastItem, number>();
    for (const toast of toasts) {
      times.set(toast, remaining.current.get(toast) ?? (toast.onAction ? 12000 : 3200));
    }
    remaining.current = times;
    if (!host) return;
    const focusedId = focusedCard?.contains(document.activeElement)
      ? focusedCard.dataset.toastId
      : undefined;
    const running = new Map(times);
    for (const toast of running.keys()) {
      if (toast.id === focusedId) running.delete(toast);
    }
    const start = performance.now();
    let timer: number | undefined;
    let cancelled = false;

    // One wakeup for the earliest deadline, regardless of the queue length.
    function schedule() {
      if (!running.size) return;
      const next = Math.min(...running.values());
      timer = window.setTimeout(
        () => {
          if (cancelled || toastBlocked()) return;
          for (const [toast, time] of running) {
            if (time === next) {
              running.delete(toast);
              times.delete(toast);
              dismiss(toast);
            }
          }
          if (!cancelled) schedule();
        },
        Math.max(0, next - (performance.now() - start)),
      );
    }
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      const elapsed = performance.now() - start;
      for (const [toast, time] of running) times.set(toast, Math.max(0, time - elapsed));
    };
  }, [toasts, host, focusedCard]);
}

function useToastAnnouncements(toasts: readonly ToastItem[], host: HTMLElement | null) {
  const status = useRef<HTMLSpanElement>(null);
  const alert = useRef<HTMLSpanElement>(null);
  const spoken = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    const polite = status.current;
    const urgent = alert.current;
    if (!host || !polite || !urgent) return;
    const messages = new Map(toasts.map((toast) => [toast.id, `${toast.tone}:${toast.message}`]));
    const pending = toasts.filter(
      (toast) => spoken.current.get(toast.id) !== messages.get(toast.id),
    );
    if (!pending.length) {
      if (spoken.current.size !== messages.size) {
        polite.textContent = "";
        urgent.textContent = "";
      }
      spoken.current = messages;
      return;
    }
    // Prime both live regions before publishing text. Controls stay outside.
    polite.textContent = "";
    urgent.textContent = "";
    const frame = window.requestAnimationFrame(() => {
      if (toastBlocked() || !host.isConnected) return;
      polite.textContent = pending
        .filter((t) => t.tone !== "error")
        .map((t) => t.message)
        .join("\n");
      urgent.textContent = pending
        .filter((t) => t.tone === "error")
        .map((t) => t.message)
        .join("\n");
      spoken.current = messages;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [host, toasts]);
  return { status, alert };
}

type ToastViewportProps = Readonly<{
  reading?: boolean;
  shellTarget?: HTMLElement | null;
  privateScreen?: boolean;
  toasts: readonly ToastItem[];
  onDismiss: (id: string) => void;
}>;

export function ToastViewport(props: ToastViewportProps) {
  if (props.toasts.length === 0) return null;
  return <ActiveToastViewport {...props} />;
}

function ActiveToastViewport({
  reading = false,
  shellTarget,
  privateScreen = false,
  toasts,
  onDismiss,
}: ToastViewportProps) {
  const { host, insideReader } = useToastHost(reading, privateScreen, shellTarget);
  const [focusedCard, setFocusedCard] = useState<HTMLElement | null>(null);
  const { status, alert } = useToastAnnouncements(toasts, host);
  useToastTimers(toasts, host, focusedCard, onDismiss);
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !insideReader) return;
    const stage = document.querySelector<HTMLElement>(".reader-stage, .ps-work-canvas");
    if (!stage) return;
    const place = () => {
      const box = stage.getBoundingClientRect();
      node.style.left = box.left + "px";
      node.style.width = box.width + "px";
      node.style.removeProperty("top");
      const dock = document.querySelector<HTMLElement>(".ps-selection-overlay");
      if (!dock || dock.style.visibility === "hidden") return;
      const toolbar = dock.getBoundingClientRect();
      const area = node.getBoundingClientRect();
      if (toolbar.bottom > area.top && toolbar.top < area.bottom + 8) {
        node.style.top = Math.min(toolbar.bottom + 8, box.bottom - area.height - 112) + "px";
      }
    };
    const observer = new ResizeObserver(place);
    observer.observe(stage);
    observer.observe(node);
    window.addEventListener("ps-selection-position", place);
    place();
    return () => {
      observer.disconnect();
      window.removeEventListener("ps-selection-position", place);
      node.style.removeProperty("left");
      node.style.removeProperty("width");
      node.style.removeProperty("top");
    };
  }, [insideReader, host, toasts]);
  if (!host) return null;
  const inStack = host === shellTarget && !insideReader;
  return createPortal(
    <div
      role="region"
      aria-label="通知提示"
      ref={viewport}
      data-reading-toast={insideReader ? "" : undefined}
      data-toast-viewport=""
      className={`pointer-events-none flex flex-col items-center gap-2 sm:items-end ${
        inStack
          ? "w-full min-w-0 shrink-0"
          : "fixed inset-x-0 bottom-[calc(var(--ps-bottom-nav-h)+var(--ps-safe-bottom)+14px)] z-[60] px-4 sm:right-6 sm:bottom-6 sm:left-auto sm:px-0"
      }`}
    >
      <span ref={status} className="sr-only" role="status" aria-live="polite" aria-atomic="true" />
      <span ref={alert} className="sr-only" role="alert" aria-atomic="true" />
      {toasts.map((toast) => (
        <div
          key={toast.id}
          data-toast-id={toast.id}
          onFocus={(event) => setFocusedCard(event.currentTarget)}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusedCard(null);
          }}
          className={`pointer-events-auto flex max-w-[min(100%,420px)] items-center gap-3 rounded-[2px] border border-[var(--border-control)] border-l-2 bg-[var(--bg-sheet)] py-1 pr-1 pl-4 text-[13px] text-[var(--ink-primary)] shadow-[var(--ps-shadow-float)] ${
            toast.tone === "error"
              ? "border-l-[var(--accent-vermilion)]"
              : toast.tone === "success"
                ? "border-l-[var(--zone-salon-accent)]"
                : "border-l-[var(--ink-primary)]"
          }`}
        >
          <span className="ps-ui-label min-w-0 text-[13px] [overflow-wrap:anywhere]">
            {toast.message}
          </span>
          {toast.actionLabel && toast.onAction ? (
            <button
              type="button"
              onClick={() => {
                onDismiss(toast.id);
                toast.onAction?.();
              }}
              className="ps-touch-btn ps-ui-label shrink-0 rounded-[2px] border-0 bg-transparent p-0 text-[var(--accent-vermilion-ink)] underline underline-offset-2 cursor-pointer"
            >
              {toast.actionLabel}
            </button>
          ) : null}
          <button
            type="button"
            aria-label={`关闭通知${toast.message}`}
            onClick={() => onDismiss(toast.id)}
            className="ps-touch-btn flex shrink-0 items-center justify-center rounded-[2px] border-0 bg-transparent text-[var(--ink-secondary)] cursor-pointer hover:bg-[var(--bg-whisper)] hover:text-[var(--ink-primary)]"
          >
            <Icon name="x" size={16} />
          </button>
        </div>
      ))}
    </div>,
    host,
  );
}

type SearchProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  "value" | "onChange" | "type"
> & {
  value: string;
  onValueChange: (value: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  onExit?: () => void;
};
export function SearchField({
  inputRef,
  value,
  onValueChange,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onExit,
  ...props
}: SearchProps) {
  const fallback = useRef<HTMLInputElement>(null);
  const input = inputRef ?? fallback;
  const [composition, setComposition] = useState<string | null>(null);
  const composing = useRef(false);
  return (
    <div className="ps-search-field">
      <Icon name="search" size={18} />
      <input
        {...props}
        ref={input}
        type="search"
        value={composition ?? value}
        onCompositionStart={(e) => {
          composing.current = true;
          onCompositionStart?.(e);
        }}
        onCompositionEnd={(e) => {
          composing.current = false;
          setComposition(null);
          onValueChange(e.currentTarget.value);
          onCompositionEnd?.(e);
        }}
        onChange={(e) => {
          if (composing.current) setComposition(e.currentTarget.value);
          else onValueChange(e.currentTarget.value);
        }}
        onKeyDown={(e) => {
          if (
            composing.current ||
            e.nativeEvent.isComposing ||
            e.keyCode === 229 ||
            e.key === "Process"
          ) {
            e.stopPropagation();
            return;
          }
          if (e.key === "Escape" && onExit) {
            e.preventDefault();
            e.stopPropagation();
            onExit();
            return;
          }
          onKeyDown?.(e);
        }}
      />
      {value && composition === null && (
        <button
          type="button"
          aria-label="清空搜索"
          className="ps-touch-btn"
          onClick={() => {
            onValueChange("");
            input.current?.focus({ preventScroll: true });
          }}
        >
          <Icon name="x" size={18} />
        </button>
      )}
    </div>
  );
}
