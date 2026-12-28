import { useEffect, useId, useRef, useState } from "react";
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
  ["字体", ["size", "weight", "family", "publisherMode"]],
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
  reset,
}: {
  name: Scale;
  value: number;
  change: (n: number) => void;
  reset: () => void;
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
    repeat = useRef(0),
    next = useRef(value);
  function stop() {
    window.clearTimeout(repeat.current);
  }
  function flush() {
    if (frame.current) {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      change(next.current);
    }
  }
  useEffect(
    () => () => {
      stop();
      cancelAnimationFrame(frame.current);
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
  function button(delta: 1 | -1) {
    return (
      <button
        type="button"
        aria-label={(delta === 1 ? "增加" : "减少") + label}
        disabled={delta === 1 ? value >= max : value <= min}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          next.current = value;
          const tick = () => {
            schedule(next.current + step * delta);
            repeat.current = window.setTimeout(tick, 85);
          };
          repeat.current = window.setTimeout(tick, 430);
        }}
        onLostPointerCapture={stop}
        onPointerCancel={stop}
        onPointerUp={() => {
          stop();
          flush();
        }}
        onClick={() => {
          stop();
          schedule(value + delta * step);
          flush();
        }}
      >
        {delta === 1 ? "＋" : "−"}
      </button>
    );
  }
  return (
    <div className="type-number">
      <label htmlFor={id}>
        {label} {unit}
      </label>
      {button(-1)}
      <input
        id={id}
        type="number"
        step={step}
        min={min}
        max={max}
        value={draft ?? value}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => {
          setDraft(e.target.value);
          const n = e.target.valueAsNumber;
          if (n >= min && n <= max) schedule(n);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
        onBlur={commit}
      />
      {button(1)}
      <button type="button" aria-label={"重置" + label} onClick={reset}>
        重置
      </button>
      <input
        aria-label={label + "滑杆"}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => schedule(e.target.valueAsNumber)}
        onPointerUp={flush}
        onPointerCancel={flush}
        onKeyUp={flush}
      />
    </div>
  );
}

export function PreciseTypography({
  section,
  value,
  apply,
  reset,
  local,
}: {
  section: "precision" | "paragraph" | "margins";
  value: ReaderTypographyV2;
  apply: (patch: TypographyOverride) => void;
  reset: (keys: TypographyField[]) => void;
  local: boolean;
}) {
  const [linked, setLinked] = useState(false);
  function adjust(field: TypographyField, v: unknown) {
    if (linked && (field === "left" || field === "right"))
      apply({ version: 2, layout: { margins: { left: Number(v), right: Number(v) } } });
    else apply(fieldPatch(field, v));
  }
  return (
    <div className="precise-type">
      <p className="ps-ui-label">
        {local ? "仅本书 · 重置后继承全局排版" : "全局排版 · 重置后使用初始值"}
      </p>
      {groups
        .filter(
          ([name]) =>
            section === "precision" ||
            (section === "paragraph" ? ["字体", "段落"] : ["页边距", "版面", "翻页"]).includes(
              name,
            ),
        )
        .map(([title, fields]) => (
          <fieldset key={title}>
            <legend>{title}</legend>
            {title === "字体" && (
              <p className="ps-ui-label">
                按字体支持的字重显示，不模拟粗体。保留原书样式时优先使用书中指定的排版。
              </p>
            )}
            {title === "页边距" && (
              <>
                <WarmSwitch label="左右联动" checked={linked} onCheckedChange={setLinked} />
                <p className="ps-ui-label">
                  不含安全区。开启页眉页脚时会预留位置，空间不足时临时缩小边距。
                </p>
              </>
            )}
            {fields.map((field) => {
              const v = fieldValue(value, field);
              const clear = () => reset([field]);
              if (field === "family" || field === "publisherMode")
                return (
                  <button type="button" key={field} onClick={clear}>
                    {field === "family" ? "重置字体选择" : "重置原书排版"}
                  </button>
                );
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
                    <button type="button" aria-label={"重置" + label} onClick={clear}>
                      重置
                    </button>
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
                      <button type="button" aria-label="重置行宽模式" onClick={clear}>
                        重置
                      </button>
                    </div>
                  )}
                  {typeof v === "number" && (
                    <Numeric
                      name={field as Scale}
                      value={v}
                      change={(n) => adjust(field, n)}
                      reset={clear}
                    />
                  )}
                </div>
              );
            })}
            <button type="button" onClick={() => reset(fields)}>
              重置{title}组
            </button>
          </fieldset>
        ))}
      <button type="button" onClick={() => reset(groups.flatMap(([, fields]) => fields))}>
        {local ? "恢复全局排版" : "恢复初始排版"}
      </button>
    </div>
  );
}

export function defaultFields(fields: TypographyField[]) {
  return fields.reduce<TypographyOverride>(
    (patch, key) => mergeTypographyOverrides(patch, fieldPatch(key, fieldValue(defaults, key))),
    { version: 2 },
  );
}
