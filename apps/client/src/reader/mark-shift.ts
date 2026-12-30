import { useEffect, type RefObject } from "react";

type Metrics = Pick<
  TextMetrics,
  | "fontBoundingBoxAscent"
  | "fontBoundingBoxDescent"
  | "actualBoundingBoxAscent"
  | "actualBoundingBoxDescent"
>;

/** 字框中心到字形中心的距离，向下为正，单位为字号。 */
export function markShift(m: Metrics, size: number) {
  const box = m.fontBoundingBoxAscent - m.fontBoundingBoxDescent;
  const ink = m.actualBoundingBoxAscent - m.actualBoundingBoxDescent;
  const shift = (box - ink) / 2 / size;
  return Number.isFinite(shift) ? Math.max(-0.3, Math.min(0.3, shift)) : 0;
}

type FontMetrics = {
  context: CanvasRenderingContext2D;
  shifts: Map<string, { revision: string; value: string }>;
};
const documents = new WeakMap<Document, FontMetrics>();
const faceIds = new WeakMap<FontFace, number>();
let nextFaceId = 0;

function fontMetrics(doc: Document) {
  const cached = documents.get(doc);
  if (cached) return cached;
  const context = doc.createElement("canvas").getContext("2d");
  if (!context) return;
  const metrics: FontMetrics = { context, shifts: new Map() };
  documents.set(doc, metrics);
  return metrics;
}

const familyName = (name: string) =>
  name
    .trim()
    .replace(/^["']|["']$/g, "")
    .toLowerCase();

// An already loaded local face can be replaced between mounts without a
// loadingdone event. Do not keep the underlying FontFace objects alive.
function loadedFontRevision(fonts: FontFaceSet, families: Set<string>) {
  let revision = "";
  fonts.forEach?.((face) => {
    if (face.status !== "loaded" || !families.has(familyName(face.family))) return;
    if (!faceIds.has(face)) faceIds.set(face, ++nextFaceId);
    revision += ":" + faceIds.get(face);
  });
  return revision;
}

/** 各字体的字框高低不一，按当前字体实测，让划线底色以字形为中心。只影响背景，不触发排版。 */
export function useMarkShift(track: RefObject<HTMLElement | null>, fontFamily: string) {
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const doc = el.ownerDocument;
    const metrics = fontMetrics(doc);
    if (!metrics) return;
    const { context, shifts } = metrics;
    let timer: number | null = null;
    let families: Set<string>;
    let spec: string;
    const measure = () => {
      timer = null;
      const body = el.querySelector(".reader-paragraph:not([data-special]) > p");
      const { fontWeight, fontFamily: family } = getComputedStyle(body ?? el);
      spec = `${fontWeight} 100px ${family}`;
      // A quoted CSS family may itself contain commas.
      const names = family.match(/"[^"]*"|'[^']*'|[^,'"\s][^,]*/g) ?? [];
      families = new Set(names.map(familyName));
      const revision = loadedFontRevision(doc.fonts, families);
      let cached = shifts.get(spec);
      if (cached?.revision !== revision) {
        context.font = spec;
        const shift = markShift(context.measureText("国"), 100);
        cached = { revision, value: `${shift.toFixed(3)}em` };
        shifts.set(spec, cached);
        if (shifts.size > 32) shifts.delete(shifts.keys().next().value!);
      }
      if (el.style.getPropertyValue("--mark-shift") !== cached.value)
        el.style.setProperty("--mark-shift", cached.value);
    };
    measure();
    const loaded = (event: FontFaceSetLoadEvent) => {
      const faces = event.fontfaces;
      if (!faces?.length || faces.some((face) => !face.family)) shifts.clear();
      else if (faces.some((face) => families.has(familyName(face.family)))) shifts.delete(spec);
      else return;
      if (timer === null) timer = requestAnimationFrame(measure);
    };
    doc.fonts.addEventListener("loadingdone", loaded);
    return () => {
      if (timer !== null) cancelAnimationFrame(timer);
      doc.fonts.removeEventListener("loadingdone", loaded);
    };
  }, [track, fontFamily]);
}
