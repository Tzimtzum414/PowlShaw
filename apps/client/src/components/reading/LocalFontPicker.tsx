import "../../styles/reader-controls.css";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  browseFonts,
  faceFamily,
  filterFamilies,
  fontCoverage,
  groupLocalFaces,
  previewFamily,
  type LocalFace,
  type LocalFontFamilyGroup,
} from "../../lib/local-fonts";
import { getClientPort, nativePlatform } from "@/ports/client-port";
import type { ReadingFontPreset } from "../../lib/v3-tokens";

const WEIGHT_LABELS: Record<number, string> = {
  100: "极细",
  200: "特细",
  300: "细",
  400: "常规",
  500: "中等",
  600: "半粗",
  700: "粗",
  800: "特粗",
  900: "极粗",
};

function weightName(weight: number): string {
  return WEIGHT_LABELS[weight] ?? String(weight);
}

function useFamilyPreview(group?: LocalFontFamilyGroup) {
  const [preview, setPreview] = useState<{
    group: LocalFontFamilyGroup;
    value?: Awaited<ReturnType<typeof previewFamily>>;
  }>();
  useEffect(() => {
    if (!group) return;
    let active = true;
    let release: (() => void) | undefined;
    void previewFamily(group).then(
      (value) => {
        if (!active) {
          value.release();
          return;
        }
        release = value.release;
        setPreview({ group, value });
      },
      () => {
        if (active) setPreview({ group });
      },
    );
    return () => {
      active = false;
      release?.();
    };
  }, [group]);
  return preview?.group === group ? preview : undefined;
}

function FamilyRow({
  group,
  choose,
  disabled,
}: {
  group: LocalFontFamilyGroup;
  choose: () => void;
  disabled: boolean;
}) {
  const row = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = row.current;
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const preview = useFamilyPreview(visible ? group : undefined);
  const previewWeight = group.weights.includes(400) ? 400 : (group.weights[0] ?? 400);
  const badge = group.isVariable
    ? `可变字重 ${group.weightMin ?? 300}–${group.weightMax ?? 700}`
    : group.weights.length > 1
      ? `${group.weights.length} 种字重`
      : weightName(previewWeight);
  return (
    <button ref={row} type="button" disabled={disabled} onClick={choose}>
      <span className="flex items-baseline justify-between gap-2">
        <span
          className="truncate text-[16px] text-[var(--ink-primary)]"
          style={{
            fontFamily: preview?.value?.font.cssFamily ?? "var(--font-body-serif)",
            fontWeight: previewWeight,
            fontSynthesisWeight: "none",
          }}
        >
          {group.family}
        </span>
        <span className="ps-ui-label shrink-0 text-[12px] text-[var(--ink-muted)]">{badge}</span>
      </span>
    </button>
  );
}

export function LocalFontPicker({
  text,
  current,
  onSelect,
  onStart,
}: {
  onStart?: () => () => boolean;
  text: string;
  current: ReadingFontPreset | null;
  onSelect: (font: ReadingFontPreset, weight: number) => void;
}) {
  const [faces, setFaces] = useState<LocalFace[]>();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(32);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [trial, setTrial] = useState<LocalFontFamilyGroup>();
  const [trialWeight, setTrialWeight] = useState(400);
  const preview = useFamilyPreview(trial);
  const [warning, setWarning] = useState<LocalFontFamilyGroup>();
  const generation = useRef(0);

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  const families = useMemo(() => (faces ? groupLocalFaces(faces) : undefined), [faces]);
  const matches = useMemo(
    () => (families ? filterFamilies(families, query) : undefined),
    [families, query],
  );

  async function run(group?: LocalFontFamilyGroup) {
    const id = ++generation.current;
    setBusy(true);
    setStatus(group ? "正在检查样句字形…" : "正在读取已安装字体家族…");
    try {
      if (group) {
        const valid = onStart?.();
        if (!preview?.value || preview.group !== group) throw new Error("字体无法载入");
        const { font, save } = preview.value;
        const grade = await fontCoverage(document, faceFamily(font), text);
        if (generation.current !== id) return;
        if (grade !== "full" && warning !== group) {
          setWarning(group);
          setStatus(
            grade === "unknown"
              ? "无法确认样句字形是否完整。"
              : grade === "missing"
                ? "样句中的文字可能需要其他字体补齐。"
                : "部分字形将由其他字体补齐。",
          );
          return;
        }
        if (valid && !valid()) {
          setStatus("");
          return;
        }
        if (generation.current !== id) return;
        const savedPreset = save();
        onSelect(savedPreset, trialWeight);
        setStatus(`已加入本机字体库并启用「${savedPreset.label}」`);
        setTrial(undefined);
        setFaces(undefined);
      } else {
        const fonts = await browseFonts(getClientPort().listSystemFonts);
        if (generation.current !== id) return;
        setFaces(fonts);
        const groupedCount = groupLocalFaces(fonts).length;
        setStatus(
          groupedCount
            ? `已找到 ${groupedCount} 个字体家族（共 ${fonts.length} 枚字形）`
            : "未找到可用本机字体，请导入字体文件。",
        );
      }
    } catch (e) {
      if (generation.current === id)
        setStatus(
          e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)
            ? e.message
            : "字体读取失败，请换一款或导入字体文件。",
        );
    } finally {
      if (generation.current === id) setBusy(false);
    }
  }

  if (
    ["android", "ios"].includes(nativePlatform()) ||
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  )
    return null;

  return (
    <section className="local-fonts" aria-label="本机字体">
      <button type="button" disabled={busy} onClick={() => void run()}>
        {families ? "重新扫描本机字体" : "浏览本机已安装字体 ›"}
      </button>
      <div className="ps-ui-label" role="status">
        {status}
      </div>
      {!!matches && !!families?.length && (
        <>
          <search>
            <label>
              搜索本机字体家族
              <input
                disabled={busy}
                type="search"
                placeholder="中文名、英文名或字重"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(32);
                  setTrial(undefined);
                  setStatus("");
                }}
              />
            </label>
          </search>
          {trial && (
            <div className="space-y-2.5 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)]/40 p-3">
              <div className="local-comparison">
                <div>
                  <span className="ps-ui-label">{current ? "当前字体" : "默认字体示例"}</span>
                  <p style={{ fontFamily: current?.cssFamily ?? "var(--font-body-serif)" }}>
                    {text}
                  </p>
                </div>
                <div>
                  <span className="ps-ui-label">
                    {trial.family} · {weightName(trialWeight)}
                  </span>
                  <p
                    style={{
                      fontFamily: preview?.value?.font.cssFamily,
                      fontWeight: trialWeight,
                    }}
                  >
                    {preview?.value ? text : preview ? "字体无法载入" : "正在载入…"}
                  </p>
                </div>
              </div>
              {trial.weights.length > 1 && (
                <div className="min-w-0 space-y-1.5">
                  <span className="ps-ui-label block text-[12px] text-[var(--ink-secondary)]">
                    字重
                  </span>
                  <div
                    className="ps-segment"
                    data-local
                    role="group"
                    aria-label="选择字重"
                    style={{ display: "flex", flexWrap: "wrap", gap: 6 }}
                  >
                    {trial.weights.map((w) => (
                      <button
                        key={w}
                        type="button"
                        aria-pressed={trialWeight === w}
                        className="ps-choice min-h-[44px] min-w-[44px] text-[12px] whitespace-nowrap"
                        style={{ flex: "1 0 max-content", paddingInline: 6 }}
                        onClick={() => setTrialWeight(w)}
                      >
                        {weightName(w)} {w}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <button
                type="button"
                className="ps-cta ps-cta--compact w-full"
                disabled={busy || !preview?.value}
                onClick={() => void run(trial)}
              >
                {warning === trial ? "仍然启用并保存" : "启用并保存到本机字体库"}
              </button>
            </div>
          )}
          <div className="local-results">
            {!matches.length && <p role="status">没有匹配的字体家族</p>}
            {matches.slice(0, limit).map((group) => (
              <FamilyRow
                key={group.key}
                group={group}
                disabled={busy}
                choose={() => {
                  setWarning(undefined);
                  setTrial(group);
                  setTrialWeight(group.weights.includes(400) ? 400 : (group.weights[0] ?? 400));
                  setStatus("");
                }}
              />
            ))}
            {matches.length > limit && (
              <button type="button" onClick={() => setLimit((n) => n + 32)}>
                显示更多字体家族（剩余 {matches.length - limit} 个）
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
