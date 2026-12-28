import "../../styles/reader-controls.css";
import { useEffect, useRef, useState } from "react";
import {
  browseFonts,
  previewFace,
  fontCoverage,
  faceFamily,
  filterFaces,
  weightOf,
  type LocalFace,
} from "../../lib/local-fonts";
import { getClientPort, nativePlatform } from "@/ports/client-port";
import type { ReadingFontPreset } from "../../lib/v3-tokens";

function usePreview(face?: LocalFace) {
  const [preview, setPreview] = useState<{
    face: LocalFace;
    value?: Awaited<ReturnType<typeof previewFace>>;
  }>();
  useEffect(() => {
    if (!face) return;
    let active = true;
    let release: (() => void) | undefined;
    void previewFace(face).then(
      (value) => {
        if (!active) {
          value.release();
          return;
        }
        release = value.release;
        setPreview({ face, value });
      },
      () => {
        if (active) setPreview({ face });
      },
    );
    return () => {
      active = false;
      release?.();
    };
  }, [face]);
  return preview?.face === face ? preview : undefined;
}
function PreviewText({ face, text }: { face: LocalFace; text: string }) {
  const preview = usePreview(face);
  return (
    <span style={{ fontFamily: preview?.value?.font.cssFamily, fontWeight: weightOf(face) }}>
      {preview?.value ? text : preview ? "字体无法载入" : "正在载入…"}
    </span>
  );
}
function FaceRow({
  face,
  text,
  choose,
  disabled,
}: {
  face: LocalFace;
  text: string;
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
  return (
    <button ref={row} type="button" disabled={disabled} onClick={choose}>
      <span className="ps-ui-label">
        {face.fullName} · {weightOf(face)}
      </span>
      {visible && <PreviewText face={face} text={text} />}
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
  const [limit, setLimit] = useState(24);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [trial, setTrial] = useState<LocalFace>();
  const preview = usePreview(trial);
  const [warning, setWarning] = useState<LocalFace>();
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const matches = faces && filterFaces(faces, query);
  async function run(face?: LocalFace) {
    const id = ++generation.current;
    setBusy(true);
    setStatus(face ? "正在检查样句字形…" : "正在读取字体列表…");
    try {
      if (face) {
        const valid = onStart?.();
        if (!preview?.value || preview.face !== face) throw new Error("字体无法载入");
        const { font, save } = preview.value;
        const grade = await fontCoverage(document, faceFamily(font), text);
        if (generation.current !== id) return;
        if (grade !== "full" && warning !== face) {
          setWarning(face);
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
        save();
        onSelect(font, weightOf(face));
        setStatus("已选择 " + font.label);
        setTrial(undefined);
        setFaces(undefined);
      } else {
        const fonts = await browseFonts(getClientPort().listSystemFonts);
        if (generation.current !== id) return;
        setFaces(fonts);
        setStatus(fonts.length ? "" : "未找到字体，请导入字体文件。");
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
        浏览已安装字体 ›
      </button>
      <div className="ps-ui-label" role="status">
        {status}
      </div>
      {!!matches && !!faces?.length && (
        <>
          <search>
            <label>
              搜索字体
              <input
                disabled={busy}
                type="search"
                placeholder="中文名、英文名或字重"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(24);
                  setTrial(undefined);
                  setStatus("");
                }}
              />
            </label>
          </search>
          {trial && (
            <>
              <div className="local-comparison">
                <div>
                  <span className="ps-ui-label">{current ? "当前字体" : "默认字体示例"}</span>
                  <p style={{ fontFamily: current?.cssFamily ?? "var(--font-body-serif)" }}>
                    {text}
                  </p>
                </div>
                <div>
                  <span className="ps-ui-label">{trial.fullName}</span>
                  <p
                    style={{
                      fontFamily: preview?.value?.font.cssFamily,
                      fontWeight: weightOf(trial),
                    }}
                  >
                    {preview?.value ? text : preview ? "字体无法载入" : "正在载入…"}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={busy || !preview?.value}
                onClick={() => void run(trial)}
              >
                {warning === trial ? "仍然使用" : "使用这款本机字体"}
              </button>
            </>
          )}
          <div className="local-results">
            {!matches.length && <p role="status">没有匹配的字体</p>}
            {matches.slice(0, limit).map((face, i) => (
              <FaceRow
                key={face.fullName + i}
                face={face}
                text={text}
                disabled={busy}
                choose={() => {
                  setWarning(undefined);
                  setTrial(face);
                  setStatus("");
                }}
              />
            ))}
            {matches.length > limit && (
              <button type="button" onClick={() => setLimit((n) => n + 24)}>
                显示更多字体
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
