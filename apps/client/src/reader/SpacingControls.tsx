import { useEffect, useEffectEvent, useRef, useState, type CSSProperties } from "react";
import type { ReaderTypographyPrefs } from "@/ports/types";
import { marginOf, matchingPreset, sliderValue, SPACING_PRESETS, SPACING_RANGE } from "./spacing";

type Field = keyof typeof SPACING_RANGE;
type Patch = Partial<ReaderTypographyPrefs>;

function SpacingSlider({
  field,
  label,
  value,
  text,
  live,
  onPreview,
  onCommit,
}: {
  field: Field;
  label: string;
  value: number;
  text: string;
  live: boolean;
  onPreview: (patch: Patch) => void;
  onCommit: (patch: Patch) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [active, setActive] = useState(false);
  const { min, max, step } = SPACING_RANGE[field];
  const percent = (at: number) => ((Math.min(max, Math.max(min, at)) - min) / (max - min)) * 100;
  const commit = useEffectEvent(() =>
    onCommit({ [field]: sliderValue(field, input.current!.valueAsNumber, active) }),
  );
  useEffect(() => {
    // 原生 change 只在松手或按键后触发一次，正好用来保存；拖动途中只预览。
    const el = input.current!;
    const save = () => commit();
    el.addEventListener("change", save);
    return () => el.removeEventListener("change", save);
  }, []);
  useEffect(() => {
    if (!active) return;
    // 拖动时面板让开，只留手里这一根，整页正文都能看见。
    const panel = live ? input.current?.closest<HTMLElement>('[role="dialog"]') : null;
    panel?.setAttribute("data-adjusting", "");
    const end = (event: Event) => {
      // 手势被系统接走时不会有 change，按当前位置收尾。
      if (event.type === "pointercancel") commit();
      setActive(false);
    };
    for (const name of ["pointerup", "pointercancel", "blur"]) window.addEventListener(name, end);
    return () => {
      panel?.removeAttribute("data-adjusting");
      for (const name of ["pointerup", "pointercancel", "blur"])
        window.removeEventListener(name, end);
    };
  }, [active, live]);
  return (
    <label className="reader-slider" data-active={active || undefined}>
      <span className="ps-ui-label">{label}</span>
      <span className="reader-slider-track">
        {SPACING_PRESETS.map((preset) => (
          <i
            key={preset.label}
            aria-hidden="true"
            style={{ "--at": percent(preset[field]) / 100 } as CSSProperties}
          />
        ))}
        <input
          ref={input}
          type="range"
          className="ps-range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-valuetext={text}
          style={{ "--range-pct": `${percent(value)}%` } as CSSProperties}
          onPointerDown={() => setActive(true)}
          onChange={(event) =>
            onPreview({ [field]: sliderValue(field, event.currentTarget.valueAsNumber, active) })
          }
        />
      </span>
      <output className="ps-tabular">{text}</output>
    </label>
  );
}

export function SpacingControls({
  prefs,
  paragraphs,
  live,
  onPreview,
  onCommit,
}: {
  prefs: ReaderTypographyPrefs;
  /** 能调段距的阅读页才显示段距。 */
  paragraphs: boolean;
  /** 背后就是正文时，拖动中让面板让开。 */
  live: boolean;
  onPreview: (patch: Patch) => void;
  onCommit: (patch: Patch) => void;
}) {
  const preset = matchingPreset(prefs);
  const [open, setOpen] = useState(!preset);
  const slider = { live, onPreview, onCommit };
  return (
    <div className="reader-spacing">
      <div className="reader-choices" role="group" aria-label="间距">
        <span className="ps-ui-label">间距</span>
        {SPACING_PRESETS.map(({ label, ...values }) => (
          <button
            type="button"
            key={label}
            aria-pressed={!open && preset?.label === label}
            onClick={() => {
              setOpen(false);
              onCommit(values);
            }}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={open || !preset}
          aria-expanded={open}
          onClick={() => setOpen(true)}
        >
          自定
        </button>
      </div>
      <div className="reader-tune" data-open={open || undefined} inert={!open}>
        <div>
          <SpacingSlider
            {...slider}
            field="lineHeight"
            label="行距"
            value={prefs.lineHeight}
            text={prefs.lineHeight.toFixed(2)}
          />
          {paragraphs && (
            <SpacingSlider
              {...slider}
              field="paragraphGap"
              label="段距"
              value={prefs.paragraphGap}
              text={prefs.paragraphGap ? `${+prefs.paragraphGap.toFixed(2)} 字` : "无"}
            />
          )}
          <SpacingSlider
            {...slider}
            field="marginPx"
            label="边距"
            value={marginOf(prefs)}
            text={String(Math.round(marginOf(prefs)))}
          />
        </div>
      </div>
    </div>
  );
}
