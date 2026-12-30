import { useExtraCopy } from "@/lib/ui/site-copy-context";
import { setBookLayout, useBookLayout } from "@/lib/ui/book-layout";

import {
  applyReadingLeadingToDom,
  READING_LEADING_OPTIONS,
  type ReadingLeadingKey,
} from "@/lib/ui/appearance";

export function LeadingControl({
  preset,
  override,
  mobile = false,
}: {
  preset: ReadingLeadingKey;
  override: number | null | undefined;
  mobile?: boolean;
}) {
  const copy = useExtraCopy("readingPaper");
  const ratio = READING_LEADING_OPTIONS.find((option) => option.key === preset)?.[
    mobile ? "mobileRatio" : "ratio"
  ];
  return (
    <div className="ps-leading-control">
      <span className="text-[var(--ink-muted)]">{copy.leadingSectionTitle}</span>
      {READING_LEADING_OPTIONS.map(({ key }) => (
        <button
          type="button"
          key={key}
          aria-pressed={override == null && preset === key}
          className="min-h-[36px] border border-[var(--border-control)] aria-pressed:border-[var(--accent-vermilion)] aria-pressed:bg-[var(--surface-mark-reading)] aria-pressed:text-[var(--accent-vermilion-ink)] [@media(pointer:coarse)]:min-h-[44px]"
          onClick={() => {
            if (override != null) setBookLayout({ leading: null });
            applyReadingLeadingToDom(key, true);
          }}
        >
          {copy.leadingLabels[key]}
        </button>
      ))}
      {override !== undefined ? (
        <input
          key={override ?? preset}
          className="min-h-[36px] min-w-0 border border-[var(--border-control)] bg-[var(--bg-sheet)] px-1 tabular-nums placeholder:text-[var(--ink-secondary)] [@media(pointer:coarse)]:min-h-[44px]"
          type="number"
          min={1.2}
          max={3}
          step={0.01}
          inputMode="decimal"
          aria-label={copy.leadingSectionTitle}
          placeholder={ratio}
          defaultValue={override ?? ""}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          onBlur={(e) => {
            const input = e.currentTarget;
            if (!input.validity.valid) {
              input.value = String(override ?? "");
              return;
            }
            const leading = input.value === "" ? null : input.valueAsNumber;
            if (leading !== override) setBookLayout({ leading });
          }}
        />
      ) : (
        <span className="text-center tabular-nums">{ratio}</span>
      )}
    </div>
  );
}

export function BookLayoutControls({ author }: { author: boolean }) {
  const copy = useExtraCopy("readingPaper");
  const prefs = useBookLayout();
  return (
    <details className="border-t border-[var(--border-hair)] font-[family-name:var(--font-ui)] text-[12px] font-medium">
      <summary className="cursor-pointer leading-[36px] [@media(pointer:coarse)]:leading-[44px]">
        {copy.moreLayout}
      </summary>
      <div className="grid gap-2">
        <div className="grid grid-cols-2 gap-2">
          {(["turn", "guide"] as const).map((key) => (
            <button
              key={key}
              type="button"
              className="min-h-[44px] border border-[var(--border-control)] px-3 aria-pressed:bg-[var(--surface-mark-reading)] aria-pressed:text-[var(--accent-vermilion-ink)]"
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
      </div>
    </details>
  );
}
