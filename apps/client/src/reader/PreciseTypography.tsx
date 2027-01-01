import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  DEFAULT_READER_TYPOGRAPHY_V2 as defaults,
  mergeTypographyOverrides,
  typographyScales,
  type TypographyField,
  type TypographyOverride,
  type ReaderTypographyV2,
} from "@powlshaw/contracts";
import { fieldPatch, fieldValue } from "../lib/typography";
import { WarmSwitch } from "@/components/primitives";
import type { ReadingFontPreset } from "@/lib/v3-tokens";

function weightSupport(font?: ReadingFontPreset) {
  if (font?.isVariable) {
    const { weightMin, weightMax } = font;
    return weightMin && weightMax && weightMin <= weightMax
      ? `当前字体支持可变字重 ${weightMin}–${weightMax}。`
      : "当前字体支持可变字重。";
  }
  const weights = [...new Set(font?.weights ?? font?.variants?.map((face) => face.weight))]
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  return weights.length ? `当前字体提供 ${weights.join("、")}。` : "";
}

type Scale = keyof typeof typographyScales;
const labels: Record<Scale, string> = {
  size: "字号",
  weight: "字重",
  lineHeight: "行高",
  paragraphBefore: "段前距",
  paragraphAfter: "段后距",
  letterSpacing: "字距",
  wordSpacing: "词距",
  firstLineIndent: "首行缩进",
  left: "左页边距",
  right: "右页边距",
  top: "上页边距",
  bottom: "下页边距",
  columnGap: "双栏间距",
  maxLineWidth: "单栏最大行宽",
};
const groups: [string, TypographyField[]][] = [
  ["字体", ["weight", "family"]],
  ["字号", ["size"]],
  [
    "段落",
    [
      "lineHeight",
      "paragraphBefore",
      "paragraphAfter",
      "letterSpacing",
      "wordSpacing",
      "firstLineIndent",
      "textAlign",
    ],
  ],
  ["页边距", ["left", "right", "top", "bottom"]],
  ["版面", ["maxLineWidth", "columnGap", "columns", "writingDirection"]],
  ["翻页", ["turnMode", "motionSpeed"]],
];
const choices = {
  textAlign: [
    "对齐方式",
    { publisher: "原书", left: "左对齐", justify: "两端对齐", center: "居中", right: "右对齐" },
  ],
  writingDirection: [
    "阅读方向",
    { horizontal: "横排", "vertical-rl": "竖排", publisher: "遵循原书" },
  ],
  columns: ["栏数", { auto: "自动", single: "单栏", double: "双栏" }],
  turnMode: ["翻页方式", { cover: "覆盖", slide: "平移", none: "无动画", scroll: "滚动" }],
  motionSpeed: ["翻页速度", { fast: "快", standard: "标准", slow: "慢" }],
} as const;

function Numeric({
  name,
  value,
  change,
}: {
  name: Scale;
  value: number;
  change: (n: number) => void;
}) {
  const id = useId();
  const [min, max, step] = typographyScales[name];
  const unit = ["size", "left", "right", "top", "bottom", "columnGap"].includes(name)
    ? "px"
    : ["weight", "lineHeight"].includes(name)
      ? ""
      : "em";
  const label = labels[name];
  const [draft, setDraft] = useState<string | null>(null);
  const frame = useRef(0),
    next = useRef(value);
  function flush() {
    if (frame.current) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      change(next.current);
    }
  }
  useLayoutEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    },
    [],
  );
  function schedule(n: number) {
    if (!Number.isFinite(n)) return;
    next.current = Math.min(
      max,
      Math.max(min, Math.round(Math.round((n + 1e-9) / step) * step * 100) / 100),
    );
    if (!frame.current) frame.current = requestAnimationFrame(flush);
  }
  function commit() {
    if (draft?.trim()) schedule(Number(draft));
    flush();
    setDraft(null);
  }
  return (
    <div className="type-number">
      <label htmlFor={id}>
        {label} {unit}
      </label>
      {draft === null ? (
        <button
          type="button"
          aria-label={label + "，当前值 " + value + "，点击输入"}
          onClick={() => setDraft(String(value))}
        >
          {value}
        </button>
      ) : (
        <input
          ref={(node) => {
            if (node && document.activeElement !== node) {
              node.focus();
              node.select();
            }
          }}
          aria-label={label + "精确值"}
          type="number"
          step={step}
          min={min}
          max={max}
          value={draft ?? value}
          onChange={(e) => {
            setDraft(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") {
              e.stopPropagation();
              setDraft(null);
            }
          }}
          onBlur={commit}
        />
      )}
      <input
        id={id}
        aria-label={label + "滑杆"}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => schedule(e.target.valueAsNumber)}
        onPointerUp={flush}
        onPointerCancel={flush}
        onBlur={flush}
        onKeyUp={flush}
      />
    </div>
  );
}

export function PreciseTypography({
  section,
  margins,
  value,
  apply,
  reset,
  local,
  linked,
  setLinked,
  activeFont,
}: {
  section: "precision" | "paragraph" | "margins";
  margins: { top?: number | undefined; bottom?: number | undefined } | undefined;
  value: ReaderTypographyV2;
  apply: (patch: TypographyOverride) => void;
  reset: (keys: TypographyField[]) => void;
  local: boolean;
  linked: boolean;
  setLinked: (next: boolean) => void;
  activeFont?: ReadingFontPreset;
}) {
  const [automatic, setAutomatic] = useState<{ top?: number; bottom?: number }>({});
  useLayoutEffect(() => {
    const canvas = document.querySelector(".reader-canvas, .ps-work-canvas");
    if (!canvas) return;
    const style = getComputedStyle(canvas);
    const refresh = () =>
      setAutomatic({
        top: parseFloat(style.getPropertyValue("--reader-default-top")),
        bottom: parseFloat(style.getPropertyValue("--reader-default-bottom")),
      });
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, { attributeFilter: ["data-platform"] });
    observer.observe(canvas, {
      attributeFilter: ["data-chrome-hidden", "data-folio-visible", "data-meta-visible"],
    });
    return () => observer.disconnect();
  }, []);
  function adjust(field: TypographyField, v: unknown) {
    if (linked && (field === "left" || field === "right"))
      apply({ version: 2, layout: { margins: { left: Number(v), right: Number(v) } } });
    else apply(fieldPatch(field, v));
  }
  return (
    <div className="precise-type">
      <div className="ps-ui-label space-y-1 text-[12px] leading-relaxed text-[var(--ink-secondary)]">
        <p>
          {local
            ? "仅本书 · 修改后自动启用独立排版，重置后沿用全局默认。"
            : "全局默认 · 适用于未单独设置的书。"}
        </p>
        <p>字号、页边距、栏数、栏间距、行宽、翻页方式和速度仅保存在本机。</p>
      </div>
      {groups
        .filter(
          ([name]) =>
            section === "precision" ||
            (section === "paragraph"
              ? ["字体", "字号", "段落"]
              : ["页边距", "版面", "翻页"]
            ).includes(name),
        )
        .map(([title, fields]) => (
          <fieldset key={title}>
            <legend>{title}</legend>
            {title === "字体" && (
              <p className="ps-ui-label text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                字体和字重可随阅读偏好同步。{weightSupport(activeFont)}
                实际字重取决于设备上的字体。
              </p>
            )}
            {title === "页边距" && (
              <>
                <WarmSwitch label="左右联动" checked={linked} onCheckedChange={setLinked} />
                <p className="ps-ui-label text-[12px] text-[var(--ink-secondary)]">
                  上下边距默认随设备调整，不含安全区。开启页眉或页码时会预留位置。
                </p>
              </>
            )}
            {fields.map((field) => {
              const v =
                field === "top" || field === "bottom"
                  ? (margins?.[field] ?? (automatic[field] || fieldValue(value, field)))
                  : fieldValue(value, field);
              if (field === "family" || field === "publisherMode") return null;
              if (field in choices) {
                const [label, options] = choices[field as keyof typeof choices];
                return (
                  <div className="type-choice" key={field}>
                    <label>
                      {label}
                      <select value={v} onChange={(e) => adjust(field, e.target.value)}>
                        {Object.entries(options).map(([k, text]) => (
                          <option key={k} value={k}>
                            {text}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                );
              }
              return (
                <div key={field}>
                  {field === "maxLineWidth" && (
                    <div className="type-choice">
                      <label>
                        行宽模式
                        <select
                          value={typeof v === "number" ? "number" : v}
                          onChange={(e) =>
                            adjust(field, e.target.value === "number" ? 39 : e.target.value)
                          }
                        >
                          <option value="number">指定宽度</option>
                          <option value="auto">自动</option>
                          <option value="unlimited">不限</option>
                        </select>
                      </label>
                    </div>
                  )}
                  {typeof v === "number" && (
                    <Numeric name={field as Scale} value={v} change={(n) => adjust(field, n)} />
                  )}
                </div>
              );
            })}
            <button type="button" onClick={() => reset(fields)}>
              重置{title === "字体" ? "字体和字重" : title}
            </button>
          </fieldset>
        ))}
      <button
        type="button"
        onClick={() => reset([...groups.flatMap(([, fields]) => fields), "publisherMode"])}
      >
        {local ? "重置本书全部排版" : "恢复全局排版初始值"}
      </button>
    </div>
  );
}

/** Compatibility helper for preview values only. Resets remove fields via resetReaderTypography. */
export function defaultFields(fields: TypographyField[]) {
  return fields.reduce<TypographyOverride>(
    (patch, key) => mergeTypographyOverrides(patch, fieldPatch(key, fieldValue(defaults, key))),
    { version: 2 },
  );
}
