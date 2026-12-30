import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useBackHandler } from "../ports/client-port";
import { WarmDialog } from "./primitives";

type PendingIntent<T> = { id: number; value: T };

/** Mount one dialog keyed by pending.id. Consume its token before running any action. */
export function useConfirmIntent<T>() {
  const [pending, setPending] = useState<PendingIntent<T> | null>(null);
  const claim = useRef<PendingIntent<T> | null>(null);
  const nextId = useRef(0);
  const mounted = useRef(true);

  useLayoutEffect(() => {
    mounted.current = true;
    // Activity preserves state while the hidden owner's claim is retired.
    setPending(claim.current);
    return () => {
      mounted.current = false;
      claim.current = null;
    };
  }, []);

  // The ref owns the decision even between two events in the same React batch.
  const request = useCallback((value: T) => {
    if (!mounted.current || claim.current) return;
    const intent = { id: ++nextId.current, value };
    claim.current = intent;
    setPending(intent);
  }, []);

  const invalidate = useCallback(() => {
    claim.current = null;
    setPending(null);
  }, []);

  const take = useCallback(
    (id: number): T | null => {
      const intent = claim.current;
      if (!intent || intent.id !== id) return null;
      invalidate();
      return intent.value;
    },
    [invalidate],
  );

  const dismiss = useCallback(
    (id?: number) => {
      if (id === undefined || claim.current?.id === id) invalidate();
    },
    [invalidate],
  );

  return { pending, request, take, dismiss, invalidate };
}

export type ConfirmDialogAction<V extends string = string> = {
  value: V;
  label: string;
  hint?: string;
  tone?: "danger" | "default";
};

type ConfirmDialogProps<V extends string> = {
  title: string;
  message: ReactNode;
  actions: readonly ConfirmDialogAction<V>[];
  cancelLabel?: string;
  onChoose: (value: V) => void;
  onDismiss: () => void;
  busy?: boolean;
};

const buttonClass =
  "ps-action-btn min-h-[44px] min-w-[44px] w-full flex-col whitespace-normal [overflow-wrap:anywhere] disabled:cursor-not-allowed disabled:opacity-60";

export function ConfirmDialog<V extends string = string>({
  title,
  message,
  actions,
  cancelLabel = "取消",
  onChoose,
  onDismiss: dismiss,
  busy = false,
}: ConfirmDialogProps<V>) {
  const messageId = useId();
  const cancel = useRef<HTMLButtonElement | null>(null);
  const opener = useRef<Element | null>(null);
  const settled = useRef(false);

  // One keyed mount owns one decision, including events before the owner rerenders.
  function onDismiss() {
    if (settled.current) return;
    settled.current = true;
    dismiss();
  }

  function choose(value: V) {
    if (busy || settled.current) return;
    settled.current = true;
    onChoose(value);
  }

  useBackHandler(true, onDismiss);

  // Child refs attach before WarmDialog calls showModal() in its layout effect.
  const attachCancel = useCallback((button: HTMLButtonElement | null) => {
    cancel.current = button;
    opener.current = button?.ownerDocument.activeElement ?? null;
    button?.setAttribute("autofocus", "");
  }, []);

  useLayoutEffect(() => {
    const button = cancel.current;
    const dialog = button?.closest("dialog");
    if (!button || !dialog?.open) return;
    const active = button.ownerDocument.activeElement;
    if (active === button) return;
    // A WebView may leave focus on the drawer opener. Respect a newly focused layer.
    const focusedLayer = active?.closest('dialog[open], [aria-modal="true"]');
    if (focusedLayer && focusedLayer !== dialog && active !== opener.current) return;
    button.focus({ preventScroll: true });
  }, []);

  if (actions.length < 1 || actions.length > 2) {
    throw new RangeError("ConfirmDialog requires one or two actions");
  }

  return (
    <WarmDialog open hideHeader title={title} onClose={onDismiss}>
      <div className="grid min-w-0 grid-cols-1 gap-4 [overflow-wrap:anywhere]">
        <h2 className="ps-display-title m-0 text-[20px] leading-snug text-[var(--ink-primary)]">
          {title}
        </h2>
        <div
          id={messageId}
          className="ps-ui-label text-[14px] leading-relaxed whitespace-pre-wrap text-[var(--ink-secondary)]"
        >
          {message}
        </div>
        <div className="grid min-w-0 gap-2">
          {actions.map(({ value, label, hint, tone }, index) => {
            const hintId = hint ? `${messageId}-hint-${index}` : undefined;
            return (
              <button
                key={value}
                type="button"
                className={buttonClass}
                data-tone={tone === "danger" ? "accent" : undefined}
                disabled={busy}
                aria-label={hint ? label : undefined}
                aria-describedby={hintId}
                onClick={() => choose(value)}
              >
                <span>{label}</span>
                {hint && (
                  <span
                    id={hintId}
                    className="text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--ink-secondary)]"
                  >
                    {hint}
                  </span>
                )}
              </button>
            );
          })}
          <button
            ref={attachCancel}
            type="button"
            className={buttonClass}
            aria-describedby={messageId}
            onClick={onDismiss}
          >
            {cancelLabel}
          </button>
        </div>
      </div>
    </WarmDialog>
  );
}
