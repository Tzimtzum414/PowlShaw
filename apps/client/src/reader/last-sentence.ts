const MAX = 160;
let sentences: Intl.Segmenter | undefined;
let graphemes: Intl.Segmenter | undefined;

/**
 * 从续读位置起取一句话。位置在句中时只取这一屏看得见的后半句；
 * 后半句太短、认不出上下文时，顺延到下一句。
 */
export function sentenceFrom(text: string, offset: number): { start: number; end: number } | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length) return null;
  try {
    const hasSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function";
    if (!hasSegmenter) return null;
    return scanSentence(text, offset);
  } catch {
    // 部分 WebView 暴露了 Segmenter，但构造或迭代时仍可能抛错。此时跳过续读提示。
    return null;
  }
}

function scanSentence(text: string, offset: number) {
  sentences ??= new Intl.Segmenter(undefined, { granularity: "sentence" });
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });

  // 整段共用一个只前进的字素边界游标，末尾也算边界。
  const iterator = graphemes.segment(text)[Symbol.iterator]();
  const nextBoundary = () => iterator.next().value?.index ?? text.length;
  let cursor = nextBoundary();

  for (const { index, segment } of sentences.segment(text)) {
    const sentenceEnd = index + segment.length;
    if (sentenceEnd <= offset) continue;
    const from = Math.max(offset, index);
    const to = index + segment.trimEnd().length;
    if (from >= to) continue;

    while (cursor < from) cursor = nextBoundary();
    // 续读点可能在句中（如脚注标记之后），从实际起点跳过空白。
    while (cursor < to && /\s/u.test(text.charAt(cursor))) cursor = nextBoundary();
    const start = cursor;
    if (start >= to) continue;

    // 用截断前的句尾长度判断是否顺延，截断点只能落在完整字素之后。
    let end = start;
    let capped = start;
    while (cursor < to) {
      cursor = nextBoundary();
      if (cursor > to) break;
      end = cursor;
      if (end - start <= MAX) capped = end;
    }
    if (end - start < 6 && sentenceEnd < text.length) continue;
    return capped > start ? { start, end: capped } : null;
  }
  return null;
}
