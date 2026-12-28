import {
  sanitizeEpubHtml,
  decodeHtmlEntities,
  type EpubChapter,
  type EpubImage,
} from "./epub-splitter";
import {
  UploadValidationError,
  detectMime,
  MAX_READING_BOOK_BYTES,
} from "../../server/uploads/validation";

function check(value: unknown): asserts value {
  if (!value)
    throw new UploadValidationError("invalid_mobi", "Invalid or oversized PalmDB/MOBI record");
}
function slice(b: Uint8Array, start: number, len: number) {
  check(start >= 0 && len >= 0 && start + len <= b.length);
  return b.subarray(start, start + len);
}
function u16(b: Uint8Array, p: number) {
  check(p >= 0 && p + 2 <= b.length);
  return b[p]! * 256 + b[p + 1]!;
}
function u32(b: Uint8Array, p: number) {
  return u16(b, p) * 65536 + u16(b, p + 2);
}
function tag(b: Uint8Array, p: number, s: string) {
  return s.split("").every((c, i) => b[p + i] === c.charCodeAt(0));
}
function strip(b: Uint8Array, flags: number) {
  for (let bits = flags >>> 1; bits; bits >>>= 1) {
    if (!(bits & 1)) continue;
    let len = 0;
    for (let i = 0; i < 4 && i < b.length; i++) {
      const c = b[b.length - i - 1]!;
      len |= (c & 127) << (7 * i);
      if (c & 128) break;
    }
    check(len > 0);
    b = slice(b, 0, b.length - len);
  }
  return flags & 1 ? slice(b, 0, b.length - 1 - (b[b.length - 1]! & 3)) : b;
}
function palm(b: Uint8Array) {
  const out: number[] = [];
  for (let i = 0; i < b.length;) {
    const c = b[i++]!;
    if (c >= 1 && c <= 8) {
      out.push(...slice(b, i, c));
      i += c;
    } else if (c < 128) out.push(c);
    else if (c < 192) {
      const pair = u16(b, i - 1);
      i++;
      const distance = (pair >>> 3) & 2047;
      check(distance > 0 && distance <= out.length);
      for (let j = 0; j < 3 + (pair & 7); j++) out.push(out[out.length - distance]!);
    } else out.push(32, c ^ 128);
    check(out.length <= 65536);
  }
  return Uint8Array.from(out);
}

// MOBI HUFF codes are descending within each code length. CDIC phrases can themselves be encoded.
function dictionary(record: (n: number) => Uint8Array, first: number, count: number) {
  check(count >= 2 && count <= 256);
  const h = record(first);
  check(tag(h, 0, "HUFF"));
  const a = u32(h, 8),
    b = u32(h, 12);
  const prefix = Array.from({ length: 256 }, (_, i) => u32(h, a + i * 4));
  const bounds = Array.from({ length: 32 }, (_, i) => ({
    min: u32(h, b + i * 8) * 2 ** (31 - i),
    max: (u32(h, b + i * 8 + 4) + 1) * 2 ** (31 - i) - 1,
  }));
  const dict: { literal: boolean; bytes: Uint8Array }[] = [];
  let size = 0;
  for (let n = 1; n < count; n++) {
    const d = record(first + n);
    check(tag(d, 0, "CDIC"));
    const start = u32(d, 4),
      total = u32(d, 8),
      bits = u32(d, 12);
    check(bits <= 16 && total <= 1_000_000 && total >= dict.length);
    const entries = Math.min(total - dict.length, 2 ** bits);
    for (let j = 0; j < entries; j++) {
      const pos = start + u16(d, start + j * 2),
        len = u16(d, pos);
      const bytes = slice(d, pos + 2, len & 32767);
      size += bytes.length;
      check(size <= MAX_READING_BOOK_BYTES);
      dict.push({ literal: !!(len & 32768), bytes });
    }
  }
  return (data: Uint8Array) => {
    const out: number[] = [];
    let budget = 200000;
    function expand(bytes: Uint8Array, depth: number) {
      check(depth < 32);
      for (let bit = 0; bit < bytes.length * 8;) {
        check(--budget >= 0);
        const start = bit >>> 3;
        let word = 0;
        for (let j = 0; j < 5; j++) word = word * 256 + (bytes[start + j] ?? 0);
        const code = Math.floor(word / 2 ** (8 - (bit & 7))) >>> 0;
        const x = prefix[code >>> 24]!;
        let len = x & 31;
        check(len > 0);
        let max: number;
        if (x & 128) max = ((x >>> 8) + 1) * 2 ** (32 - len) - 1;
        else {
          while (len <= 32 && code < bounds[len - 1]!.min) len++;
          check(len <= 32);
          max = bounds[len - 1]!.max;
        }
        bit += len;
        if (bit > bytes.length * 8) break;
        const phrase = dict[Math.floor((max - code) / 2 ** (32 - len))];
        check(phrase);
        if (phrase.literal) out.push(...phrase.bytes);
        else expand(phrase.bytes, depth + 1);
        check(out.length <= 65536);
      }
    }
    expand(data, 0);
    return Uint8Array.from(out);
  };
}

function header(head: Uint8Array) {
  if (u16(head, 12) !== 0)
    throw new UploadValidationError("drm_encrypted", "DRM-encrypted MOBI/AZW3 is unsupported");
  check(tag(head, 16, "MOBI"));
  const length = u32(head, 20),
    end = length + 16;
  check(length >= 20 && end <= head.length);
  const fields = new Map<number, Uint8Array>();
  if (length >= 116 && u32(head, 128) & 64) {
    check(tag(head, end, "EXTH"));
    const exth = slice(head, end, u32(head, end + 4));
    const count = u32(exth, 8);
    check(count <= 10000);
    let pos = 12;
    for (let i = 0; i < count; i++) {
      const type = u32(exth, pos),
        size = u32(exth, pos + 4);
      fields.set(type, slice(exth, pos + 8, size - 8));
      pos += size;
    }
  }
  const fieldNumber = (key: number) => {
    const data = fields.get(key);
    return data?.length === 4 ? u32(data, 0) : undefined;
  };
  const encoding = u32(head, 28);
  const decode = (bytes: Uint8Array) => {
    if (encoding === 1252) return new TextDecoder("windows-1252").decode(bytes);
    if (encoding === 65001) return new TextDecoder().decode(bytes);
    try {
      return new TextDecoder("utf8", { fatal: true }).decode(bytes);
    } catch {
      return new TextDecoder("gb18030").decode(bytes);
    }
  };
  const title =
    fields.get(503) ?? (length >= 76 ? slice(head, u32(head, 84), u32(head, 88)) : undefined);
  return {
    head,
    length,
    decode,
    fieldNumber,
    count: u16(head, 8),
    firstImage: length >= 96 ? u32(head, 108) : 0,
    title: decode(title ?? new Uint8Array()).replace(/\0+$/u, ""),
    author: decode(fields.get(100) ?? new Uint8Array()),
  };
}

export function splitMobi(bytes: Uint8Array) {
  check(bytes.length <= MAX_READING_BOOK_BYTES && tag(bytes, 60, "BOOKMOBI"));
  const n = u16(bytes, 76);
  const offsets = Array.from({ length: n }, (_, i) => u32(bytes, 78 + i * 8));
  offsets.push(bytes.length);
  check(n > 0 && offsets.every((p, i) => p >= (i ? offsets[i - 1]! : 78 + n * 8)));
  const record = (i: number) => {
    check(i >= 0 && i < n);
    return bytes.subarray(offsets[i], offsets[i + 1]);
  };
  const legacy = header(record(0));
  const boundary = legacy.fieldNumber(121);
  let base = 0;
  if (boundary !== undefined && boundary > 0 && boundary < n) {
    base = tag(record(boundary), 0, "BOUNDARY") ? boundary + 1 : boundary;
  }
  const active = base ? header(record(base)) : legacy;
  const { head, count, length, decode } = active;
  check(count > 0 && base + count < n);
  const flags = length >= 228 ? u16(head, 242) : 0;
  const compression = u16(head, 0);
  check([1, 2, 17480].includes(compression));
  const decompress =
    compression === 17480
      ? dictionary(record, base + u32(head, 112), u32(head, 116))
      : compression === 2
        ? palm
        : (b: Uint8Array) => b;
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let i = 1; i <= count; i++) {
    const data = decompress(strip(record(base + i), flags));
    total += data.length;
    check(total <= MAX_READING_BOOK_BYTES);
    parts.push(data);
  }
  const text = Buffer.concat(parts, total);
  const kf8 = base > 0 || u32(head, 36) >= 8;
  const flows: Uint8Array[] = [];
  const fdst = length >= 180 ? u32(head, 192) : 0;
  if (kf8 && fdst > 0 && base + fdst < n && tag(record(base + fdst), 0, "FDST")) {
    const table = record(base + fdst),
      entries = u32(table, 8),
      start = u32(table, 4);
    check(entries <= 10000);
    let last = 0;
    for (let i = 0; i < entries; i++) {
      const from = u32(table, start + i * 8),
        to = u32(table, start + i * 8 + 4);
      check(from >= last);
      last = to;
      const flow = slice(text, from, to - from);
      if (!i || /<(?:html|body|p|div|h[1-6])\b/iu.test(decode(flow.subarray(0, 1024))))
        flows.push(flow);
    }
  }
  if (!flows.length) flows.push(text);
  const first =
    [legacy.firstImage, active.firstImage, base + active.firstImage].find(
      (i) => i > legacy.count && i < n,
    ) ?? base + count + 1;
  function raster(index: number) {
    if (index < 0 || first + index >= n) return;
    const data = record(first + index),
      mimeType = detectMime(data);
    if (mimeType?.startsWith("image/")) return { bytes: data, mimeType };
  }
  const chapters: EpubChapter[] = [];
  let cover: Uint8Array | null = null;
  for (const type of [201, 202]) {
    const index = active.fieldNumber(type) ?? legacy.fieldNumber(type);
    if (index !== undefined) {
      cover = raster(index)?.bytes ?? null;
      if (cover) break;
    }
  }
  for (const flow of flows) {
    const raw = decode(flow).replace(/[\0\x1a]+$/gu, "");
    const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu.exec(raw)?.[1] ?? raw;
    for (const section of body.split(/<mbp:pagebreak\b[^>]*>|(?=<h[1-3]\b)/giu)) {
      for (let start = 0; start < section.length;) {
        let end = Math.min(section.length, start + 65536);
        if (end < section.length) {
          const split = section.lastIndexOf(">", end - 1);
          if (split > start + 32768) end = split + 1;
          else if (/[\uD800-\uDBFF]/u.test(section[end - 1]!)) end--;
        }
        const chunk = section.slice(start, end);
        start = end;
        const refs = new Map<string, EpubImage>();
        const html = sanitizeEpubHtml(
          chunk.replace(/<img\b[^>]*>/giu, (tag) => {
            const rec = /\brecindex\s*=\s*["']?(\d+)/iu.exec(tag)?.[1];
            const embed = /kindle:embed:([0-9a-v]+)/iu.exec(tag)?.[1];
            if (!rec && !embed) return "";
            const id = rec ? Number(rec) : parseInt(embed!, 32);
            const image = raster(id - 1);
            if (!image) return "";
            const src = "mobi-img-" + id;
            refs.set(src, { href: src, src, ...image });
            return '<img src="' + src + '" />';
          }),
        );
        const images = [...refs.values()].filter((img) => html.includes('"' + img.src + '"'));
        if (!images.length && !html.replace(/<[^>]*>/gu, "").trim()) continue;
        cover ??= images[0]?.bytes ?? null;
        const index = chapters.length + 1;
        const heading = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/iu.exec(html)?.[1] ?? "";
        const title =
          decodeHtmlEntities(heading.replace(/<[^>]*>/gu, ""))
            .trim()
            .slice(0, 120) || "第 " + index + " 章";
        check(index <= 5000);
        chapters.push({ index, title, html, images });
      }
    }
  }
  check(chapters.length);
  return {
    chapters,
    cover,
    title: active.title || legacy.title,
    author: active.author || legacy.author,
    isKf8: kf8,
  };
}
