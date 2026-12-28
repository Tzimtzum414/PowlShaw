import { useExtraCopy } from "@/lib/ui/site-copy-context";
import { setBookLayout, useBookLayout } from "@/lib/ui/book-layout";

export function BookLayoutControls({ author }: { author: boolean }) {
  const copy = useExtraCopy("readingPaper");
  const prefs = useBookLayout();
  return (
    <section className="grid gap-2 border-t border-[var(--border-hair)] pt-2 font-[family-name:var(--font-ui)] text-[12px] font-medium">
      <div className="grid grid-cols-2 gap-2">
        {(["turn", "guide"] as const).map((key) => (
          <button
            key={key}
            type="button"
            className="min-h-[44px] border border-[var(--border-control)] aria-pressed:bg-[var(--surface-mark-reading)] aria-pressed:text-[var(--accent-vermilion-ink)]"
            aria-pressed={prefs[key]}
            onClick={() => setBookLayout({ [key]: !prefs[key] })}
          >
            {prefs[key] && <span aria-hidden="true">✓ </span>}
            {key === "turn" ? copy.turnLabel : copy.guideLabel}
          </button>
        ))}
      </div>
      {prefs.turn && <span>{copy.turnHint}</span>}
      {author ? (
        <p className="m-0 text-[var(--ink-secondary)]">{copy.skinHint}</p>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {(
            [
              ["leading", copy.leadingSectionTitle, 1.2, 3, 0.05, ""],
              ["gap", copy.gapLabel, 0, 3, 0.05, "em"],
              ["width", copy.measureLabel, 360, 720, 1, "px"],
              ["gutter", copy.gutterLabel, 8, 64, 1, "px"],
            ] as const
          ).map(([key, label, min, max, step, unit]) => (
            <label key={key} className="flex min-w-0 items-center justify-between gap-1">
              {label}
              {unit && " (" + unit + ")"}
              <input
                key={String(prefs[key])}
                className="min-h-[44px] w-[4.75rem] border border-[var(--border-control)] bg-[var(--bg-sheet)] px-1 tabular-nums"
                type="number"
                min={min}
                max={max}
                step={step}
                aria-label={label}
                placeholder={copy.autoLabel}
                defaultValue={prefs[key] ?? ""}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                onBlur={(e) => {
                  const field = e.currentTarget;
                  if (!field.validity.valid) {
                    field.value = String(prefs[key] ?? "");
                    return;
                  }
                  setBookLayout({ [key]: field.value === "" ? null : field.valueAsNumber });
                }}
              />
            </label>
          ))}
        </div>
      )}
    </section>
  );
}
