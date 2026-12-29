import { useId, useState } from "react";
import { ActionButton } from "@/components/primitives";

const choices = {
  keep_local: "全部保留本机",
  keep_remote: "全部采用云端",
} as const;

type Choice = keyof typeof choices;

export function BatchConflictBar({
  count,
  busy,
  onResolveAll,
}: Readonly<{
  count: number;
  busy: boolean;
  onResolveAll: (resolution: "keep_both" | "keep_local" | "keep_remote") => void;
}>) {
  if (count <= 1) return null;

  return (
    <section className="profile-stack rounded-[var(--ps-radius-card)] bg-[var(--bg-whisper)] p-4">
      <h3 className="ps-display-title">
        批量处理 <span className="ps-tabular">{count}</span> 处冲突
      </h3>
      <BatchActions key={count} busy={busy} onResolveAll={onResolveAll} />
    </section>
  );
}

function BatchActions({
  busy,
  onResolveAll,
}: Readonly<{
  busy: boolean;
  onResolveAll: (resolution: "keep_both" | Choice) => void;
}>) {
  const [pending, setPending] = useState<Choice | null>(null);
  const warningId = useId();

  function resolve(resolution: "keep_both" | Choice) {
    setPending(null);
    onResolveAll(resolution);
  }

  return (
    <>
      <ActionButton
        appearance="primary"
        className="min-h-[44px] min-w-[44px] self-start"
        disabled={busy}
        onClick={() => resolve("keep_both")}
      >
        全部两版都保留（推荐）
      </ActionButton>
      <details
        className="profile-disclosure"
        onToggle={(event) => {
          if (!event.currentTarget.open) setPending(null);
        }}
      >
        <summary className="min-h-[44px] min-w-[44px]">更多批量处理方式</summary>
        <div className="flex flex-wrap gap-2 pb-3">
          {pending ? (
            <>
              <p id={warningId} className="w-full text-[var(--ink-secondary)]" role="status">
                仅对笔记与划线生效；其他类型记录仍会自动保留两版以防丢失。
              </p>
              <ActionButton
                className="min-h-[44px] min-w-[44px] px-3"
                aria-describedby={warningId}
                disabled={busy}
                onClick={() => resolve(pending)}
              >
                确认{choices[pending]}
              </ActionButton>
              <ActionButton
                appearance="quiet"
                className="min-h-[44px] min-w-[44px]"
                disabled={busy}
                onClick={() => setPending(null)}
              >
                取消
              </ActionButton>
            </>
          ) : (
            (["keep_local", "keep_remote"] as const).map((choice) => (
              <ActionButton
                key={choice}
                className="min-h-[44px] min-w-[44px] px-3"
                disabled={busy}
                onClick={() => setPending(choice)}
              >
                {choices[choice]}
              </ActionButton>
            ))
          )}
        </div>
      </details>
    </>
  );
}
