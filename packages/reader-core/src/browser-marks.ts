import { localMarkKey, updateLocalMarks, type LocalTextMark } from "./local-marks.ts";
const excluded =
  '.ps-block-heimu, .ps-heimu, button, [data-bubble-ui], [aria-hidden="true"], [hidden], rt';
export function attachLocalMarks(root: HTMLElement, scope: string) {
  if (!globalThis.Highlight || !CSS.highlights || !("adoptedStyleSheets" in document)) return;
  const key = localMarkKey(
    scope,
    segments()
      .map((s) => s.node.data)
      .join(""),
  );
  const sheet = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  const names: string[] = [];
  const clear = () => {
    for (const name of names) CSS.highlights.delete(name);
    names.length = 0;
  };
  function read() {
    return updateLocalMarks(JSON.parse(localStorage.getItem(key) ?? "[]"), 0, 0, null);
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
  function paint(marks: LocalTextMark[]) {
    clear();
    if (!marks.length) return;
    const nodes = segments();
    const colors = new Map<string, Highlight>();
    // Split at text nodes so a cross-paragraph selection cannot paint over
    // concealed content or over a margin control in between the endpoints.
    let index = 0;
    for (const { start, end, color } of [...marks].sort((a, b) => a.start - b.start)) {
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
      const name = "ps-mark-" + color.slice(1);
      names.push(name);
      CSS.highlights.set(name, group);
      rules.push(
        "::highlight(" +
          name +
          "){background-color:color-mix(in oklab, " +
          color +
          " var(--local-mark-strength, 16%), transparent)}",
      );
    }
    sheet.replaceSync(rules.join("\n"));
  }
  function sync() {
    try {
      paint(read());
    } catch {
      clear();
    }
  }
  function storage(event: StorageEvent) {
    if (event.key === key || event.key === null) sync();
  }
  sync();
  window.addEventListener("storage", storage);
  return {
    save(range: Range, color: string | null) {
      if (!root.contains(range.commonAncestorContainer) || range.collapsed) return false;
      const selected = segments().filter((s) => range.intersectsNode(s.node));
      const first = selected[0],
        last = selected.at(-1);
      if (!first || !last) return false;
      const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
      const end =
        last.end - (range.endContainer === last.node ? last.node.length - range.endOffset : 0);
      if (end <= start) return false;
      try {
        const next = updateLocalMarks(read(), start, end, color);
        if (next.length) localStorage.setItem(key, JSON.stringify(next));
        else localStorage.removeItem(key);
        paint(next);
        return true;
      } catch {
        return false;
      }
    },
    dispose() {
      clear();
      window.removeEventListener("storage", storage);
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
    },
  };
}
