import "../../styles/reader-controls.css";
import { useEffect, useRef, useState } from "react";
import {
  browseFonts,
  chooseFace,
  filterFaces,
  weightOf,
  type LocalFace,
} from "../../lib/local-fonts";
import { getClientPort } from "@/ports/client-port";
import type { ReadingFontPreset } from "../../lib/v3-tokens";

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
      <span
        style={
          visible
            ? {
                fontFamily: JSON.stringify(face.family),
                fontWeight: weightOf(face),
                fontStyle: /italic|oblique/i.test(face.style) ? "italic" : "normal",
              }
            : undefined
        }
      >
        {visible ? text : ""}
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
  const [limit, setLimit] = useState(24);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [trial, setTrial] = useState<LocalFace>();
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
    setStatus(face ? "正在检查中文字形…" : "正在读取字体列表…");
    try {
      if (face) {
        const valid = onStart?.();
        const font = await chooseFace(face);
        if (valid && !valid()) {
          setStatus("");
          return;
        }
        if (generation.current !== id) return;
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
                  <span className="ps-ui-label">当前字体</span>
                  <p style={{ fontFamily: current?.cssFamily ?? "var(--font-body-serif)" }}>
                    {text}
                  </p>
                </div>
                <div>
                  <span className="ps-ui-label">{trial.fullName}</span>
                  <p
                    style={{
                      fontFamily: JSON.stringify(trial.family),
                      fontWeight: weightOf(trial),
                      fontStyle: /italic|oblique/i.test(trial.style) ? "italic" : "normal",
                    }}
                  >
                    {text}
                  </p>
                </div>
              </div>
              <button type="button" disabled={busy} onClick={() => void run(trial)}>
                使用这款本机字体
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
