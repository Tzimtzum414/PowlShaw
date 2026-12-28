import { resolveCustomMark, normalizeCustomMarkColor, type MarkPaper } from "@powlshaw/contracts";
import {
  localMarkKey,
  updateLocalMarks,
  anchorLocalMarks,
  restoreLocalMarks,
  localMarkHex,
  type LocalMarkPaint,
  type LocalTextMark,
} from "./local-marks.ts";
let instance = 0;
export interface LocalMarkTheme extends MarkPaper {
  dark: boolean;
  strength?: number;
}
function readTheme(root: HTMLElement): LocalMarkTheme {
  const style = getComputedStyle(root);
  const token = (k: string) => style.getPropertyValue(k).trim();
  const sheet = token("--bg-sheet");
  const ink1 = token("--ink-primary");
  const ink2 = token("--ink-secondary") || ink1;
  const dark = parseInt(sheet.slice(1, 3), 16) < 128;
  return {
    sheet,
    ink1,
    ink2,
    dark,
    strength: parseFloat(token("--local-mark-strength")) || (dark ? 10 : 16),
  };
}
const excluded =
  '.ps-block-heimu, .ps-heimu, button, [data-bubble-ui], [aria-hidden="true"], [hidden], rt';
export function attachLocalMarks(
  root: HTMLElement,
  scope: string,
  theme: () => LocalMarkTheme = () => readTheme(root),
) {
  if (!globalThis.Highlight || !CSS.highlights || !("adoptedStyleSheets" in document)) return;
  const key = localMarkKey(scope);
  const id = ++instance;
  const sheet = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  const names: string[] = [];
  const clear = () => {
    for (const name of names) CSS.highlights.delete(name);
    names.length = 0;
  };
  function read(nodes: ReturnType<typeof segments>) {
    const text = nodes.map((s) => s.node.data).join("");
    const raw = localStorage.getItem(key);
    if (raw !== null) return { text, ...restoreLocalMarks(text, JSON.parse(raw)) };
    const legacy = localMarkKey(scope, text);
    const prior = localStorage.getItem(legacy);
    const marks = anchorLocalMarks(text, updateLocalMarks(JSON.parse(prior ?? "[]"), 0, 0, null));
    if (prior !== null) {
      localStorage.setItem(key, JSON.stringify(marks));
      localStorage.removeItem(legacy);
    }
    return { text, marks, orphans: [] };
  }
  function segments() {
    const nodes: { node: Text; start: number; end: number }[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let offset = 0;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const node = n as Text;
      if (!node.length || node.parentElement?.closest(excluded)) continue;
      nodes.push({ node, start: offset, end: (offset += node.length) });
    }
    return nodes;
  }
  function paint(marks: LocalTextMark[], nodes: ReturnType<typeof segments>) {
    clear();
    if (!marks.length) return;
    const palette = theme();
    const colors = new Map<string, Highlight>();
    // Split at text nodes so a cross-paragraph selection cannot paint over
    // concealed content or over a margin control in between the endpoints.
    let index = 0;
    for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
      const { start, end } = mark;
      const color = localMarkHex(mark, palette.dark);
      while (index < nodes.length && nodes[index]!.end <= start) index++;
      const group = colors.get(color) ?? new Highlight();
      for (let i = index; i < nodes.length; i++) {
        const part = nodes[i]!;
        if (part.start >= end) break;
        const range = new Range();
        range.setStart(part.node, Math.max(0, start - part.start));
        range.setEnd(part.node, Math.min(part.node.length, end - part.start));
        group.add(range);
      }
      if (group.size) colors.set(color, group);
    }
    const rules: string[] = [];
    for (const [color, group] of colors) {
      const { fill, stroke } = resolveCustomMark(
        normalizeCustomMarkColor(color),
        palette,
        palette.strength,
      );
      const name = "ps-mark-" + id + "-" + color.slice(1);
      names.push(name);
      CSS.highlights.set(name, group);
      rules.push(
        "::highlight(" +
          name +
          "){background-color:" +
          fill +
          ";text-decoration:underline " +
          stroke +
          "}",
      );
    }
    sheet.replaceSync(rules.join("\n"));
  }
  function sync() {
    try {
      const nodes = segments();
      paint(read(nodes).marks, nodes);
    } catch {
      clear();
    }
  }
  function storage(event: StorageEvent) {
    if (event.key === key || event.key === null) sync();
  }
  // Reader chrome can update ancestor styles on every scroll. Only rebuild
  // ranges for content changes, or when the resolved paper actually changes.
  let lastTheme = JSON.stringify(theme());
  const observer = new MutationObserver((changes) => {
    const currentTheme = JSON.stringify(theme());
    if (
      lastTheme !== currentTheme ||
      changes.some((change) => change.type !== "attributes" || root.contains(change.target))
    )
      sync();
    lastTheme = currentTheme;
  });
  for (let element: HTMLElement | null = root; element; element = element.parentElement)
    observer.observe(element, { attributes: true });
  observer.observe(root, {
    attributes: true,
    childList: true,
    characterData: true,
    subtree: true,
    attributeFilter: ["class", "style", "hidden", "aria-hidden", "data-theme", "data-paper"],
  });
  const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");
  scheme?.addEventListener("change", sync);
  sync();
  window.addEventListener("storage", storage);
  return {
    refresh: sync,
    save(range: Range, color: LocalMarkPaint | null) {
      if (!root.contains(range.commonAncestorContainer) || range.collapsed) return false;
      const nodes = segments();
      const selected = nodes.filter((s) => range.intersectsNode(s.node));
      const first = selected[0],
        last = selected.at(-1);
      if (!first || !last) return false;
      const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
      const end =
        last.end - (range.endContainer === last.node ? last.node.length - range.endOffset : 0);
      if (end <= start) return false;
      try {
        const { text, marks, orphans } = read(nodes);
        const next = anchorLocalMarks(text, updateLocalMarks(marks, start, end, color));
        const stored = [...next, ...orphans];
        if (stored.length) localStorage.setItem(key, JSON.stringify(stored));
        else localStorage.removeItem(key);
        paint(next, nodes);
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      observer.disconnect();
      scheme?.removeEventListener("change", sync);
      clear();
      window.removeEventListener("storage", storage);
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    },
  };
}
