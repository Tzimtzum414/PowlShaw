/**
 * Smart author canonicalization for bookshelf search & filtering.
 *
 * Rules agreed with adversarial review:
 * - Never strip bare single-char CJK role suffixes from a contiguous author name
 *   (e.g. "张译", "李校", "王宇图" stay untouched).
 * - Require explicit word boundary / separator / brackets before stripping role labels.
 * - Require whitespace or colon after "by" so names like "Byron" are never corrupted.
 * - Memoize per raw string so bookshelf typing/filtering never repeats NFKC/regex work.
 */

export const UNKNOWN_AUTHOR_LABEL = "作者不详";

const UNKNOWN_PLACEHOLDERS = new Set([
  "",
  "-",
  "--",
  "—",
  "?",
  "？",
  "none",
  "null",
  "n/a",
  "na",
  "unknown",
  "unknown author",
  "anonymous",
  "anon",
  "未知",
  "未知作者",
  "作者不详",
  "作者未知",
  "不详",
  "佚名",
  "匿名",
  "无名",
  "无名氏",
  "暂无",
  "无",
]);

const LEADING_ORIGIN_BRACKET_RE =
  /^(?:[\[（(【〔［<《]\s*[^\]{}）)】〕］>》]{1,10}\s*[\]）)】〕］>》]\s*)+/u;
const LEADING_ORIGIN_DOT_RE =
  /^(?:美|英|法|德|日|俄|苏|意|西|葡|荷|奥|瑞|挪|丹|芬|波|捷|匈|希|印|韩|朝|加|澳|巴|阿|墨|哥|秘|智|爱|以|土|埃|中|中国|美国|英国|法国|德国|日本|俄国|苏联|韩国|意大利|西班牙|加拿大|澳大利亚|古希腊|古罗马|唐|宋|元|明|清|先秦|汉|魏|晋|南北朝|民国)[·•.．]\s*/u;

// Trailing bracketed roles: "(著)", "（编著）", "[译]", "(Author)"
const TRAILING_BRACKET_ROLE_RE =
  /\s*[\[（(【〔［]\s*(?:原?著|编著|主编|编撰|编写|编|合著|合编|编译|译注|译评|译|翻译|校注|校订|校点|校|注|评注|批注|笺注|整理|点校|辑|绘|插图|图|摄影|口述|撰|撰文|审订|审校|导读|导言|作序|等|author|editor|ed\.?|translator|trans\.?|illus\.?)\s*[\]）)】〕］]\s*$/iu;

// Single-character role suffixes require explicit whitespace separator (e.g. "张译 著" -> "张译", never "张译" -> "张").
const TRAILING_SPACED_SINGLE_ROLE_RE = /\s+(?:等\s*)?(?:著|编|译|校|注|绘|撰|辑|图)\s*$/u;

// Multi-character role suffixes require whitespace OR at least 2 leading characters remaining.
const TRAILING_MULTI_ROLE_RE =
  /(\S{2,}?)(?:\s+等|\s*|等)(?:原著|编著|主编|编撰|编写|合著|合编|编译|译注|译评|校注|校订|校点|评注|批注|笺注|点校|整理|口述|撰文|审订|审校|导读|插图|翻译)\s*$/u;

// Explicit author prefix: "作者：", "原著：", "by " / "by:" (never matching "Byron").
const EXPLICIT_AUTHOR_PREFIX_RE = /^(?:(?:作者|原著|撰文)\s*[:：]?\s*|by(?:\s+|[:：]\s*))/iu;

const NON_AUTHOR_SEGMENT_RE =
  /(?:^|[\s（(【\[])(?:译者|翻译|译注|译评|校注|校订|评注|整理|插图|摄影|审校|导读|作序|translated\s+by|trans\.?|translator|illus\.?|illustrated\s+by)(?:[\s）)】\]:：]|$)|\s+(?:译|校|注|绘|图)\s*$/iu;

const WESTERN_LAST_FIRST_RE =
  /^[A-Za-zÀ-ÖØ-öø-ÿ'-]+,\s*[A-Za-zÀ-ÖØ-öø-ÿ.'-]+(?:\s+[A-Za-zÀ-ÖØ-öø-ÿ.'-]+){0,2}$/;

const extractCache = new Map<string, readonly string[]>();
const MAX_CACHE = 4096;

function collapseSpaces(value: string): string {
  return value
    .replace(/[\u00A0\u2000-\u200B\u3000\s]+/gu, " ")
    .replace(/([A-Za-z])\.\s+(?=[A-Za-z]\.)/g, "$1.")
    .trim();
}

function stripRolesOnce(input: string): string {
  let text = collapseSpaces(input.normalize("NFKC"));
  text = text.replace(EXPLICIT_AUTHOR_PREFIX_RE, "");
  text = text.replace(LEADING_ORIGIN_BRACKET_RE, "");
  text = text.replace(LEADING_ORIGIN_DOT_RE, "");
  text = text.replace(TRAILING_BRACKET_ROLE_RE, "");
  if (TRAILING_SPACED_SINGLE_ROLE_RE.test(text)) {
    text = text.replace(TRAILING_SPACED_SINGLE_ROLE_RE, "");
  } else {
    const multi = text.match(TRAILING_MULTI_ROLE_RE);
    if (multi && multi[1] && multi[1].trim().length >= 2) {
      text = multi[1];
    }
  }
  text = text.replace(TRAILING_BRACKET_ROLE_RE, "");
  text = collapseSpaces(text.replace(/^[,，;；/、|]+|[,，;；/、|]+$/gu, ""));
  text = text.replace(/\s*[·•‧・]\s*/gu, "·");
  if (WESTERN_LAST_FIRST_RE.test(text)) {
    const [last, first] = text.split(",").map((part) => part.trim());
    if (first && last) text = `${first} ${last}`;
  }
  return collapseSpaces(text);
}

/**
 * Pure punctuation/case-insensitive comparison key from an ALREADY normalized name.
 * Never re-strips role suffixes so calling it on "张译" never eats characters.
 */
export function authorKeyFromClean(cleanName: string): string {
  const trimmed = collapseSpaces(cleanName);
  if (!trimmed || UNKNOWN_PLACEHOLDERS.has(trimmed.toLowerCase())) return "";
  return trimmed
    .toLowerCase()
    .replace(/[·•‧・.'’\-\s]+/gu, "")
    .trim();
}

export function authorCanonicalKey(rawOrClean: string): string {
  const extracted = extractCanonicalAuthors(rawOrClean);
  if (extracted.length > 0) return authorKeyFromClean(extracted[0]!);
  return authorKeyFromClean(rawOrClean);
}

export function extractCanonicalAuthors(rawAuthor: string): string[] {
  const cached = extractCache.get(rawAuthor);
  if (cached) return [...cached];

  const trimmed = rawAuthor.trim();
  if (!trimmed || UNKNOWN_PLACEHOLDERS.has(trimmed.toLowerCase())) {
    if (extractCache.size < MAX_CACHE) extractCache.set(rawAuthor, []);
    return [];
  }

  const nfkc = collapseSpaces(trimmed.normalize("NFKC"))
    // Keep the author when a contributor credit is attached without a separator.
    .replace(/\s*[(【\[]\s*(?:译者|翻译|译注|translated by)\s*[:：]?\s*[^)】\]]+[)】\]]/giu, "")
    .replace(/\s*[(【\[]\s*[^)】\]]{2,30}\s+译\s*[)】\]]/gu, "")
    .replace(/\s+(?=(?:译者|翻译|译注|translated by)\s*[:：])/giu, "/")
    .replace(/(著|编著)\s+(?=[^/、;,]{2,20}\s*译$)/u, "$1/")
    // A dot followed by a new origin tag or explicit byline separates authors.
    // Bare middle dots commonly belong to a single transliterated name.
    .replace(/[·•‧・]\s*(?=[(【\[〔]|作者\s*:)/gu, "/")
    .replace(/(著|编著)\s*[·•‧・]\s*/gu, "$1/");
  if (!nfkc || UNKNOWN_PLACEHOLDERS.has(nfkc.toLowerCase())) {
    if (extractCache.size < MAX_CACHE) extractCache.set(rawAuthor, []);
    return [];
  }

  const rawSegments = WESTERN_LAST_FIRST_RE.test(nfkc)
    ? [nfkc]
    : nfkc
        .split(/\s*(?:[/\\|;；、&＆]|\band\b|\bwith\b|,(?!\s*(?:Jr\.?|Sr\.?|III|II|IV)\b)|，)\s*/iu)
        .map((s) => s.trim())
        .filter(Boolean);

  const primarySegments = rawSegments.filter(
    (seg, index) =>
      !NON_AUTHOR_SEGMENT_RE.test(seg) &&
      !/[(【\[]\s*(?:译|翻译|译者|校注|translator)\s*[)】\]]$/iu.test(seg) &&
      !(index > 0 && /^[\p{Script=Han}]{2,8}译$/u.test(seg)),
  );
  const effectiveSegments = primarySegments.length > 0 ? primarySegments : rawSegments;

  const seen = new Set<string>();
  const results: string[] = [];
  for (const segment of effectiveSegments) {
    const clean = stripRolesOnce(segment);
    const key = authorKeyFromClean(clean);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    results.push(clean);
  }
  if (extractCache.size < MAX_CACHE) extractCache.set(rawAuthor, [...results]);
  return results;
}

export interface AuthorFacetOption {
  readonly label: string;
  readonly count: number;
}

function pickPreferredLabel(variants: Map<string, number>): string {
  return Array.from(variants.entries()).sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const score = (name: string) =>
      (name.includes("·") ? 2 : 0) +
      (name.includes(" ") ? 1 : 0) +
      (/[A-Z]/.test(name) && /[a-z]/.test(name) ? 2 : 0);
    const diff = score(b[0]) - score(a[0]);
    if (diff !== 0) return diff;
    return a[0].localeCompare(b[0], "zh-CN");
  })[0]![0];
}

export class AuthorFacetIndex {
  private readonly buckets = new Map<string, { count: number; variants: Map<string, number> }>();

  addBook(rawAuthor: string) {
    const authors = extractCanonicalAuthors(rawAuthor);
    if (authors.length === 0) {
      const bucket = this.buckets.get(UNKNOWN_AUTHOR_LABEL) ?? {
        count: 0,
        variants: new Map([[UNKNOWN_AUTHOR_LABEL, 0]]),
      };
      bucket.count += 1;
      bucket.variants.set(UNKNOWN_AUTHOR_LABEL, bucket.count);
      this.buckets.set(UNKNOWN_AUTHOR_LABEL, bucket);
      return;
    }
    const seenForBook = new Set<string>();
    for (const name of authors) {
      const key = authorKeyFromClean(name);
      if (!key || seenForBook.has(key)) continue;
      seenForBook.add(key);
      const bucket = this.buckets.get(key) ?? { count: 0, variants: new Map() };
      bucket.count += 1;
      bucket.variants.set(name, (bucket.variants.get(name) ?? 0) + 1);
      this.buckets.set(key, bucket);
    }
  }

  toOptions(selected: string): AuthorFacetOption[] {
    const entries: Array<{ key: string; label: string; count: number }> = [];
    for (const [key, bucket] of this.buckets) {
      entries.push({
        key,
        label: pickPreferredLabel(bucket.variants),
        count: bucket.count,
      });
    }
    if (selected) {
      const normalized =
        selected === UNKNOWN_AUTHOR_LABEL
          ? UNKNOWN_AUTHOR_LABEL
          : authorCanonicalKey(selected) || selected;
      const matched =
        this.buckets.has(selected) ||
        this.buckets.has(normalized) ||
        entries.some((e) => e.label === selected);
      if (!matched) {
        entries.push({ key: normalized, label: selected, count: 0 });
      }
    }
    return entries
      .sort((a, b) => {
        const aUnknown = a.key === UNKNOWN_AUTHOR_LABEL;
        const bUnknown = b.key === UNKNOWN_AUTHOR_LABEL;
        if (aUnknown !== bUnknown) return aUnknown ? 1 : -1;
        if (b.count !== a.count) return b.count - a.count;
        return a.label.localeCompare(b.label, "zh-CN");
      })
      .map(({ label, count }) => ({ label, count }));
  }
}

export function bookMatchesAuthorFacet(rawAuthor: string, selectedAuthor: string): boolean {
  if (!selectedAuthor) return true;
  const authors = extractCanonicalAuthors(rawAuthor);
  if (selectedAuthor === UNKNOWN_AUTHOR_LABEL) {
    return authors.length === 0;
  }
  const targetKey = authorCanonicalKey(selectedAuthor) || selectedAuthor;
  return authors.some((name) => authorKeyFromClean(name) === targetKey || name === selectedAuthor);
}
