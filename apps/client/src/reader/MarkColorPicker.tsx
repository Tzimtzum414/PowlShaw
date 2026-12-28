import { createContext, useContext, useState, type CSSProperties } from "react";
import {
  nearestMarkColor,
  normalizeCustomMarkColor,
  type CustomMarkColor,
} from "@powlshaw/contracts";
import { WarmDialog, Icon } from "@/components/primitives";
import {
  customMarkPaint,
  HIGHLIGHT_SWATCHES,
  HIGHLIGHT_STYLES,
  type ReadingPalette,
  type HighlightColor,
  type HighlightStyle,
} from "@/lib/v3-tokens";

export const ReadingPaletteContext = createContext<ReadingPalette | null>(null);

export function useMarkPaint() {
  const palette = useContext(ReadingPaletteContext);
  return (color?: CustomMarkColor) => {
    if (!palette || !color) return;
    const { stroke, hue } = customMarkPaint(color, palette);
    return { "--mark-stroke": stroke, "--mark-hue": hue } as CSSProperties;
  };
}

const recentKey = "ps_v3_recent_mark_colors";
function validHex(value: unknown) {
  try {
    return normalizeCustomMarkColor(value);
  } catch {
    return undefined;
  }
}
function recentColors(): CustomMarkColor[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(recentKey) ?? "[]");
    return Array.isArray(values)
      ? values.slice(0, 6).flatMap((value) => validHex(value) ?? [])
      : [];
  } catch {
    return [];
  }
}

export function CustomColorButton({
  color,
  onClick,
  disabled,
}: {
  color?: CustomMarkColor | undefined;
  onClick: () => void;
  disabled?: boolean;
}) {
  const palette = useContext(ReadingPaletteContext);
  return (
    <button
      type="button"
      className="ps-ink-button ps-custom-ink"
      aria-label="自选颜色"
      aria-pressed={!!color}
      aria-haspopup="dialog"
      onClick={onClick}
      disabled={disabled}
    >
      <span
        className="ps-ink-dot"
        style={
          color && palette
            ? { backgroundColor: color, color: customMarkPaint(color, palette).check }
            : undefined
        }
      >
        <Icon name={color ? "check" : "plus"} size={15} />
      </span>
    </button>
  );
}

export function MarkColorPicker({
  initial,
  style,
  onApply,
  onClose,
}: {
  initial: CustomMarkColor | undefined;
  style: HighlightStyle;
  onApply: (color: HighlightColor, style: HighlightStyle, custom: CustomMarkColor) => void;
  onClose: () => void;
}) {
  const [recent] = useState(recentColors);
  const [value, setValue] = useState<string>(initial ?? recent[0] ?? "#95B7C9");
  const [kind, setKind] = useState(style);
  const hex = validHex(value);
  const paint = useMarkPaint();
  const palette = useContext(ReadingPaletteContext);
  function apply() {
    if (!hex) return;
    try {
      localStorage.setItem(
        recentKey,
        JSON.stringify([hex, ...recent.filter((c) => c !== hex)].slice(0, 6)),
      );
    } catch {
      /* Storage is optional. */
    }
    onApply(nearestMarkColor(hex, HIGHLIGHT_SWATCHES), kind, hex);
    onClose();
  }
  return (
    <WarmDialog
      open
      title="自选颜色"
      onClose={onClose}
      widthClass="w-[min(360px,calc(100vw-24px))]"
    >
      <div className="reader-color-picker ps-ui-label">
        <div className="flex items-center gap-3">
          <input
            type="color"
            aria-label="调色盘"
            value={hex ?? "#95B7C9"}
            onChange={(e) => setValue(e.target.value.toUpperCase())}
          />
          <label className="flex min-w-0 flex-1 items-center gap-2">
            HEX
            <input
              type="text"
              className="min-w-0 flex-1"
              autoComplete="off"
              spellCheck={false}
              value={value}
              aria-invalid={!hex}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
        </div>
        {!hex && <span role="alert">请输入 # 和六位十六进制数字</span>}
        {recent.length > 0 && (
          <div>
            最近使用
            <div className="flex flex-wrap">
              {recent.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="ps-ink-button"
                  aria-label={c}
                  aria-pressed={hex === c}
                  onClick={() => setValue(c)}
                >
                  <span
                    className="ps-ink-dot"
                    style={{
                      backgroundColor: c,
                      color: palette ? customMarkPaint(c, palette).check : undefined,
                    }}
                  >
                    {hex === c && <Icon name="check" size={14} />}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
        <div role="group" aria-label="标注样式" className="flex">
          {HIGHLIGHT_STYLES.map((s) => (
            <button
              type="button"
              className="reader-action reader-choice flex-1"
              key={s.style}
              aria-pressed={s.style === kind}
              onClick={() => setKind(s.style)}
            >
              {s.label}
            </button>
          ))}
        </div>
        <p className="m-0 bg-[var(--bg-sheet)] py-4 text-center text-base text-[var(--ink-primary)]">
          <mark className="reader-mark" data-style={kind} style={paint(hex)}>
            在当前纸色上预览标注
          </mark>
        </p>
        <div className="flex justify-end gap-3">
          <button type="button" className="reader-action" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="reader-action ps-ink-apply"
            disabled={!hex}
            onClick={apply}
          >
            应用
          </button>
        </div>
      </div>
    </WarmDialog>
  );
}
