/** OpenType table offsets are big-endian. Only inspect tables within the file. */
function table(view: DataView, tag: number): DataView | undefined {
  if (view.byteLength < 12 || view.getUint32(0) === 0x774f4632) return;
  const count = view.getUint16(4);
  if (12 + count * 16 > view.byteLength) return;
  for (let i = 0; i < count; i++) {
    const entry = 12 + i * 16;
    if (view.getUint32(entry) !== tag) continue;
    const offset = view.getUint32(entry + 8);
    const length = view.getUint32(entry + 12);
    if (offset + length <= view.byteLength) return new DataView(view.buffer, offset, length);
  }
}

function variableWeight(axes?: DataView): string | undefined {
  if (!axes || axes.byteLength < 16) return;
  const offset = axes.getUint16(4);
  const count = axes.getUint16(8);
  const stride = axes.getUint16(10);
  if (offset < 16 || stride < 20 || offset + count * stride > axes.byteLength) return;
  for (let i = 0; i < count; i++) {
    const start = offset + i * stride;
    if (axes.getUint32(start) !== 0x77676874) continue; // wght
    const min = axes.getInt32(start + 4) / 65536;
    const max = axes.getInt32(start + 12) / 65536;
    if (min >= 1 && max <= 1000 && min < max) return `${min} ${max}`;
  }
}

// Local Font Access supplies a style, but no numeric weight. Compressed WOFF2
// tables are not directly readable, so use an explicit style/file hint if present.
function hintedWeight(label: string): string {
  const numeric = label.match(/(?:^|[^0-9])([1-9]00)(?:[^0-9]|$)/u);
  if (numeric) return numeric[1]!;
  const style = label.replace(/[ _-]/gu, "").toLowerCase();
  if (/thin|极细/u.test(style)) return "100";
  if (/(extra|ultra)light/u.test(style)) return "200";
  if (/light|细体/u.test(style)) return "300";
  if (/medium|中等/u.test(style)) return "500";
  if (/(semi|demi)bold|半粗/u.test(style)) return "600";
  if (/(extra|ultra)bold|特粗/u.test(style)) return "800";
  if (/black|heavy/u.test(style)) return "900";
  if (/bold|粗体/u.test(style)) return "700";
  return "400";
}

export function readingFaceDescriptors(buffer: ArrayBuffer, hint = ""): FontFaceDescriptors {
  const view = new DataView(buffer);
  const os2 = table(view, 0x4f532f32); // OS/2
  const weight = os2 && os2.byteLength >= 6 ? os2.getUint16(4) : 0;
  const italic =
    os2 && os2.byteLength >= 64
      ? (os2.getUint16(62) & 1) !== 0
      : /italic|oblique|斜体/iu.test(hint);
  return {
    weight:
      variableWeight(table(view, 0x66766172)) ??
      (weight >= 1 && weight <= 1000 ? String(weight) : hintedWeight(hint)),
    style: italic ? "italic" : "normal",
    display: "swap",
  };
}
