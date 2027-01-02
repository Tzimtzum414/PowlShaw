// Node 24, from any directory. Default = static. Add --browser for offline Chromium.
// The browser fixture exercises the real CSS with synthetic content. Product wiring
// is checked separately so a working fixture cannot hide a missing disclosure.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const postcss = web("postcss");
const { interpolate, wcagContrast } = web("culori");
const read = (path) => readFileSync(new URL("../apps/" + path, import.meta.url), "utf8");
const source = (file) => read("client/src/reader/" + file);
const canvas = source("ReaderCanvas.tsx");
const marker = source("NoteMarker.tsx");
const chapters = source("LogicalContents.tsx");
const canvasCss = canvas.match(/const inlineCanvasStyles = `([^`]+)`/)?.[1] ?? "";
const drawer = source("ReaderSideDrawers.tsx");
const notes = source("EndnoteList.tsx");
const modal = source("NoteCandidatePicker.tsx");
const layout = source("useReaderLayout.ts");
const sheets = {
  "inline-reading.css": postcss.parse(source("inline-reading.css")),
  "reader.css": postcss.parse(source("reader.css")),
  "v3-tokens.css": postcss.parse(read("client/src/styles/v3-tokens.css")),
};

export const viewports = [
  [320, 568],
  [390, 844],
  [844, 390],
  [1024, 768],
  [1440, 900],
];

// Index unqualified declarations only. Explicit themes must never inherit an
// unrelated @media override or a nested hover rule with the same selector.
function index(root) {
  const entries = new Map();
  for (const rule of root.nodes) {
    if (rule.type !== "rule") continue;
    for (const raw of rule.selectors) {
      const selector = raw.replace(/\s+/g, " ");
      const declarations = entries.get(selector) ?? {};
      for (const node of rule.nodes) {
        if (node.type === "decl") declarations[node.prop] = node.value.replace(/\s+/g, " ");
      }
      entries.set(selector, declarations);
    }
  }
  return (selector) => {
    if (!entries.has(selector)) throw new Error("Missing CSS rule " + selector);
    return entries.get(selector);
  };
}

const reader = index(sheets["reader.css"]);
const inline = index(sheets["inline-reading.css"]);
const tokens = index(sheets["v3-tokens.css"]);

export function readingPapers() {
  const paper = index(postcss.parse(read("web/src/styles/tokens.css")));
  const result = [];
  for (const [theme, period, names] of [
    ["light", "day", ["default", "warm", "sage", "mist", "sepia"]],
    ["dark", "night", ["default", "warm", "sage", "indigo", "obsidian"]],
  ]) {
    const root = ':root[data-theme="' + theme + '"]';
    const surface = ' [data-reading-surface="true"]';
    for (const name of names) {
      const key = "[data-reading-paper-" + period + '="' + name + '"]';
      const vars = { ...paper(root + surface) };
      if (name !== "default") Object.assign(vars, paper(root + key + surface));
      result.push({ name: period + "/" + name, theme, vars });
    }
  }
  const dark = ':root[data-theme="dark"]';
  const vars = { ...tokens(dark), ...tokens(dark + '[data-paper="gallery"]') };
  if (vars["--bg-page"]?.toLowerCase() !== "#0b0b0c") throw new Error("DK2 must be #0B0B0C");
  // Test against the OLED page itself, even when the client uses a raised sheet.
  result.push({ name: "DK2", theme: "dark", vars: { ...vars, "--bg-sheet": vars["--bg-page"] } });
  return result;
}

// Resolve only the opaque colors used here. Unsupported expressions, cycles and
// missing values are failures, never substitutions of a passing reference color.
function resolve(value, vars, depth = 0) {
  if (depth > 12 || !value) throw new Error("Unresolved reader color " + value);
  if (/^#[\da-f]{6}$/i.test(value)) return value;
  const ref = value.match(/^var\((--[\w-]+)(?:,\s*(.+))?\)$/);
  if (ref) return resolve(vars[ref[1]] ?? ref[2], vars, depth + 1);
  const mix = value.match(/^color-mix\(\s*in oklab,\s*(.+) ([\d.]+)%,\s*(.+?)\s*\)$/);
  if (!mix || !(Number(mix[2]) <= 100)) throw new Error("Unsupported reader color " + value);
  const stops = [mix[3], mix[1]].map((stop) => resolve(stop, vars, depth + 1));
  return interpolate(stops, "oklab")(Number(mix[2]) / 100);
}

function stroke(value) {
  const color = value?.match(/(?:^|\s)(var\(.+\)|#[\da-f]{6}|currentColor)$/i)?.[1];
  if (!color || !/\b(?:[1-9]\d*|0?\.\d+)(?:px|em)\b/.test(value)) {
    throw new Error("Missing visible stroke in " + value);
  }
  return color;
}

export function contrastFailures(palette) {
  const root = { ...tokens(".ps-reader-root"), ...reader(".ps-reader-root") };
  const vars = { ...root, ...palette };
  const current = reader('.reader-toc[aria-current="location"] .reader-toc-meta > :first-child');
  const bar = chapters.match(/boxShadow:\s*isCurrent\s*\?\s*"([^"]+)"/)?.[1];
  const focus = inline(
    ":is(.reader-internal-link, .reader-index-term, .reader-page-ref, .reader-chip):focus-visible",
  );
  const checks = [
    ["body", root.color, 4.5],
    ["note", vars["--reader-note-ink"], 4.5],
    ["current label", current.color, 4.5],
    ["current indicator", stroke(bar), 3, current.color],
    ["read label", reader(".reader-toc-meta").color, 4.5],
    ["point ring", marker.match(/color:\s*"(var\(--reader-note-ink[^"]*)"/)?.[1], 3],
    ["chapter marker", reader(".reader-endnote > :first-child").color, 3],
    ["fine rule", vars["--reader-rule"], 3],
    ["icon", inline(".reader-inline-note-icon").color, 3],
    ["focus", stroke(focus.outline), 3, root.color],
    ["TOC focus", stroke(reader(".reader-toc:focus-visible").outline), 3],
    [
      "note focus",
      stroke(inline(".reader-canvas [data-note-marker] > button:focus-visible").outline),
      3,
    ],
    ["endnote focus", stroke(reader(".reader-endnote :focus-visible").outline), 3],
  ];
  const failures = [];
  for (const [role, value, minimum, inherited] of checks) {
    const ink = resolve(value === "currentColor" ? inherited : value, vars);
    for (const bg of ["--bg-sheet", "--bg-whisper"]) {
      const ratio = wcagContrast(ink, resolve(vars[bg], vars));
      if (!(ratio >= minimum)) {
        failures.push(role + " on " + bg + " " + ratio.toFixed(3) + " < " + minimum);
      }
    }
  }
  return failures;
}

export function structureFailures() {
  const failures = [];
  const check = (ok, message) => {
    if (!ok) failures.push(message);
  };
  for (const [name, sheet] of Object.entries(sheets)) {
    sheet.walkDecls((decl) => {
      check(!decl.important, name + ":" + decl.source.start.line + " !important");
    });
    check(!/\blucide-react\b/.test(sheet.toString()), name + " imports lucide-react");
  }
  const components = {
    canvas,
    drawer,
    chapters,
    marker,
    modal,
    notes,
    inline: source("InlineNote.tsx"),
  };
  for (const [name, text] of Object.entries(components)) {
    check(!/["']lucide-react(?:\/[^"']*)?["']/.test(text), name + " bypasses Icon");
  }
  const nav = canvas.match(/if \(navigation\)\s*\{[\s\S]*?<\/button>/)?.[0] ?? "";
  check(
    nav.includes('className="reader-internal-link"') && !nav.includes("inline-note-anchor"),
    "ordinary navigation must use reader-internal-link",
  );
  const link = inline(".reader-internal-link");
  check(link.color === "inherit" && link["text-decoration"] === "none", "TOC link base ink");
  check(
    inline(".reader-canvas button.reader-internal-link[data-kind][data-ps-skip]").color ===
      "inherit",
    "generated TOC link inherits note accent",
  );
  check(
    !/dotted|dashed/.test(inline(".inline-note-anchor")["text-decoration"]),
    "legacy note underline",
  );
  check(
    /<circle\b[^>]*strokeWidth=\{1\}[^>]*non-scaling-stroke/.test(marker) &&
      marker.includes('stroke="currentColor"') &&
      /<NoteMarker\b[^>]*variant="endnote"/.test(notes),
    "fine circle must follow note ink",
  );
  check(
    /height:\s*inline\s*\?\s*0/.test(marker) && /lineHeight:\s*0/.test(marker),
    "inline height",
  );
  check(/width:\s*44\b/.test(marker) && /height:\s*44\b/.test(marker), "marker touch area");
  check(
    drawer.includes("<LogicalContents") && /paddingInlineStart:[^\n]*depth/.test(chapters),
    "TOC depth indentation",
  );
  check(/aria-expanded=/.test(chapters) && chapters.includes("onToggle(nodeId)"), "TOC disclosure");
  check(/aria-current=/.test(chapters) && chapters.includes("已读"), "TOC current/read markers");
  check(
    /aria-expanded=/.test(notes) && notes.includes("hidden={!expanded}"),
    "chapter-end disclosure",
  );
  check(
    /lastExpanded\.current !== expanded[\s\S]{0,160}resized\(\)/.test(notes) &&
      /new MutationObserver[\s\S]*?queueMeasure\("content"\)/.test(layout),
    "chapter-end toggles must invalidate paged measurements",
  );
  const panel = inline(".ps-reader-root .annotation-modal > .ps-dialog-panel");
  check(
    panel["max-width"] === "100%" && /overflowWrap:\s*"anywhere"/.test(modal),
    "candidate wrapping",
  );
  const actions = inline(
    ':is(.annotation-modal, .inline-note-popover, .reader-preview-popover) :is(button, a[href], .reader-action, [role="button"])',
  );
  for (const key of ["min-width", "min-height"]) {
    for (const rule of [actions, reader(".reader-entry")]) {
      check(/^\d+px$/.test(rule[key]) && parseFloat(rule[key]) >= 44, "touch " + key + " < 44px");
    }
  }
  const top = tokens(":root")["--ps-safe-top"];
  check(/max\(var\(--ps-native-safe-top\), env\(safe-area-inset-top/.test(top), "native top inset");
  const inset = reader(":is(.reader-canvas, .ps-work-canvas)")["--reader-inset-top"];
  check(
    inset?.includes("--ps-safe-top") &&
      inset.includes("--meta-top") &&
      reader(".reader-frame").inset?.startsWith("var(--reader-inset-top)"),
    "chapter nine: frame must clear both safe area and running title",
  );
  const paged = reader('.reader-frame[data-mode="paged"] .reader-measure');
  const scroll = reader('.reader-frame[data-mode="scroll"] .reader-track');
  check(paged["padding-block"]?.includes("--reader-ink-pad-top"), "paged ink clearance");
  check(parseFloat(scroll["padding-block"]) >= 4, "scroll ink clearance");
  check(
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.reader-finis[^}]*transition:\s*none/.test(
      sheets["reader.css"].toString(),
    ),
    "reduced motion must disable chapter transitions",
  );
  return failures;
}

// Only synthetic text appears in the document. Network-capable CSS is excluded
// before insertion, with CSP and an offline browser context as independent guards.
function localStyles() {
  return [
    postcss.parse(read("client/src/styles/v3-client.css")),
    sheets["v3-tokens.css"],
    sheets["reader.css"],
    sheets["inline-reading.css"],
    postcss.parse(canvasCss),
  ]
    .map((sheet) => {
      const local = sheet.clone();
      local.walkAtRules(/^(import|font-face|theme)$/i, (rule) => rule.remove());
      local.walkDecls((decl) => {
        if (/url\s*\(/i.test(decl.value)) decl.remove();
      });
      return local.toString();
    })
    .join("\n");
}

const fixture = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<main class="ps-reader-root">
  <section class="reader-canvas" data-meta-visible="true" data-folio-visible="true">
    <div class="reader-frame">
      <div class="reader-measure">
        <article class="reader-track">
          <h1 class="reader-chapter-title"><span id="title">第九章</span></h1>
          <div class="reader-paragraph" data-role="toc"><p>
            <button class="reader-internal-link" data-kind="toc">第一节</button>
          </p></div>
          <p id="line">正文<label class="inline-note-anchor" data-note-marker data-ps-skip><span id="badge" data-note-marker="true">
            <svg id="ring" aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" fill="none">
              <circle cx="8" cy="8" r="7" vector-effect="non-scaling-stroke"/>
            </svg></span></label>甲</p>
          <section id="end" class="reader-endnote-list" data-ps-skip>
            <button aria-expanded="false" aria-controls="entries">章末注释</button>
            <div id="entries" hidden><ol role="list">
              <li class="reader-endnote"><button>一</button><div>合成注释</div></li>
            </ol></div>
          </section>
          <div id="tail">尾</div>
        </article>
      </div>
    </div>
  </section>
  <aside class="reader-side">
    <div class="reader-row" style="display:flex">
      <button id="branch" aria-expanded="true" aria-controls="child">折叠</button>
      <button class="reader-entry reader-toc">第一卷</button>
    </div>
    <div id="child" class="reader-row">
      <button class="reader-entry reader-toc" aria-current="location">
        <span>第九章</span><span class="reader-toc-meta"><span>当前</span><span>已读</span></span>
      </button>
    </div>
  </aside>
  <dialog class="ps-dialog annotation-modal">
    <div class="ps-dialog-panel reader-float">
      <div tabindex="0"><ul>
        <li><button class="reader-action">候选一</button></li>
        <li><button class="reader-action">候选二</button></li>
      </ul></div>
    </div>
  </dialog>
</main>`;

// Playwright serializes this function into an isolated, offline page.
function measure({ paper, width, height, panelStyle, step, cap }) {
  const get = (selector) => document.querySelector(selector);
  const rect = (selector) => get(selector).getBoundingClientRect();
  const style = (selector) => getComputedStyle(get(selector));
  const errors = [];
  const check = (ok, reason) => {
    if (!ok) errors.push(reason);
  };
  const html = document.documentElement;
  const top = width === 390 ? 47 : 24;
  const side = width === 844 ? 44 : 8;
  const native = { top, right: side, bottom: 16, left: side };
  for (const [edge, px] of Object.entries(native)) {
    html.style.setProperty("--ps-native-safe-" + edge, px + "px");
  }
  html.dataset.theme = paper.theme;
  const root = get("main");
  root.dataset.readingDark = String(paper.theme === "dark");
  for (const key of [
    "--bg-sheet",
    "--bg-whisper",
    "--ink-primary",
    "--ink-secondary",
    "--border-control",
    "--accent-vermilion-ink",
  ]) {
    root.style.setProperty(key, paper.vars[key]);
  }
  root.style.setProperty("--font-ui", "sans-serif");
  root.style.setProperty("--ps-reader-pad-header", "28px");
  root.style.setProperty("--ps-reader-pad-bottom", "26px");
  for (const edge of ["left", "right"]) root.style.setProperty("--type-" + edge, "12px");
  root.style.setProperty("--type-width", "720px");
  root.style.setProperty("--reader-gap", "32px");
  Object.assign(get("#badge").style, {
    display: "inline-block",
    position: "relative",
    height: "0",
    width: "1em",
    lineHeight: "0",
    color: "var(--reader-note-ink)",
    verticalAlign: "0.33em",
  });
  Object.assign(get("#ring").style, { position: "absolute", top: "-8px", left: "0" });
  const frame = get(".reader-frame");
  const end = get("#end");
  const branch = get("#branch");
  const child = get("#child");
  const toc = get("#child .reader-toc");
  const aside = get("aside");
  aside.hidden = false;
  child.style.paddingInlineStart = "0px";
  const initial = rect("#child .reader-toc").left;
  child.style.paddingInlineStart = "min(" + 4 * step + "px, " + cap + "%)";
  const offset = rect("#child .reader-toc").left - initial;
  check(offset > 0 && offset <= aside.clientWidth * 0.16 + 1, "nested TOC indentation");
  check(rect("#branch").height >= 44 && rect("#branch").width >= 44, "TOC toggle target");
  check(rect("#child .reader-toc").height >= 44 && toc.scrollWidth <= toc.clientWidth, "TOC row");
  branch.setAttribute("aria-expanded", "false");
  child.hidden = true;
  check(toc.getClientRects().length === 0, "collapsed TOC");
  branch.setAttribute("aria-expanded", "true");
  child.hidden = false;
  check(toc.getClientRects().length > 0, "expanded TOC");
  const colors = [
    ["current", style(".reader-toc-meta > :first-child").color, 4.5],
    ["read", style(".reader-toc-meta > :last-child").color, 4.5],
  ];
  aside.hidden = true;
  const nav = get(".reader-internal-link");
  for (const kind of ["nav", "toc", "chapter_nav", "internal_link"]) {
    nav.dataset.kind = kind;
    for (const generated of [false, true]) {
      nav.toggleAttribute("data-ps-skip", generated);
      const link = style(".reader-internal-link");
      check(
        !/dotted|dashed/.test(link.textDecorationStyle) && link.color === style("article").color,
        kind + " link styled like a note",
      );
    }
  }
  nav.removeAttribute("data-ps-skip");
  const ring = style("#ring");
  check(parseFloat(ring.strokeWidth) > 0 && ring.stroke !== "none", "missing ring");
  colors.push(["ring", ring.stroke, 3], ["body", style("article").color, 4.5]);
  get(".inline-note-anchor").dataset.keyboardFocus = "true";
  const focus = style(".inline-note-anchor");
  check(focus.outlineStyle !== "none" && parseFloat(focus.outlineWidth) > 0, "keyboard focus");
  colors.push(["focus", focus.outlineColor, 3]);
  get(".inline-note-anchor").removeAttribute("data-keyboard-focus");
  for (const mode of ["paged", "scroll"]) {
    frame.dataset.mode = mode;
    for (const size of [18, 32]) {
      get("article").style.font = size + "px/1.65 serif";
      const pad = Math.ceil(Math.max(size, parseFloat(style("h1").fontSize)) / 4);
      const line = parseFloat(style("article").lineHeight);
      const available = rect(".reader-frame").height;
      const snapped = Math.floor((available - pad * 2) / line) * line;
      const metrics = { "paged-height": snapped, "ink-pad-top": pad, "ink-pad-bottom": pad };
      for (const [name, value] of Object.entries(metrics)) {
        const prop = "--reader-" + name;
        if (mode === "paged") frame.style.setProperty(prop, value + "px");
        else frame.style.removeProperty(prop);
      }
      const track = get("article");
      if (mode === "scroll") track.style.paddingBlockStart = pad + "px";
      else track.style.removeProperty("padding-block-start");
      const box = rect(".reader-frame");
      const title = rect("#title");
      const key = mode + "/" + size + "px ";
      check(box.top >= top + 28 && box.bottom <= height - 16, key + "unsafe frame");
      check(
        title.top >= box.top + pad && title.bottom <= box.bottom && title.height > 0,
        key + "第九章 clipped",
      );
      const inkTop = rect("article").top + parseFloat(style("article").paddingBlockStart);
      check(inkTop >= box.top + pad, key + "ink inset");
      const anchor = get(".inline-note-anchor");
      anchor.style.display = "none";
      const normal = rect("#line").height;
      anchor.style.removeProperty("display");
      check(rect("#line").height <= normal + 0.5, key + "marker inflated line");
      check(rect("#end > button").height >= 44, key + "endnote toggle target");
      const position = () => [rect("#tail").left, rect("#tail").top];
      const before = position();
      get("#end > button").setAttribute("aria-expanded", "true");
      get("#entries").hidden = false;
      const after = position();
      check(after[0] > before[0] || after[1] > before[1], key + "endnotes did not reflow");
      get("#end > button").setAttribute("aria-expanded", "false");
      get("#entries").hidden = true;
      check(
        position().every((v, i) => Math.abs(v - before[i]) < 0.5),
        key + "endnotes drift",
      );
    }
  }
  const dialog = get("dialog");
  const panel = get(".ps-dialog-panel");
  Object.assign(panel.style, panelStyle);
  const actions = dialog.querySelectorAll("button");
  actions[1].textContent = "候选" + "W".repeat(96);
  dialog.showModal();
  const bounds = panel.getBoundingClientRect();
  check(
    bounds.left >= side &&
      bounds.right <= width - side &&
      bounds.top >= top &&
      bounds.bottom <= height - 16 &&
      bounds.width > 0,
    "candidate panel outside safe area",
  );
  for (const item of [panel, get(".ps-dialog-panel > div"), ...actions]) {
    check(item.scrollWidth <= item.clientWidth + 1, "candidate horizontal overflow");
  }
  for (const button of actions) {
    const box = button.getBoundingClientRect();
    check(box.width >= 44 && box.height >= 44, "candidate touch size");
  }
  for (const node of [root, dialog, panel, end, branch]) {
    const css = getComputedStyle(node);
    check(
      [css.animationDuration, css.transitionDuration].every((s) =>
        s.split(",").every((t) => parseFloat(t) === 0),
      ),
      "reduced motion " + node.tagName,
    );
  }
  dialog.close();
  return { errors, colors, background: style("main").backgroundColor };
}

async function browserFailures(papers) {
  const { chromium } = web("@playwright/test");
  const browser = await chromium.launch({ headless: true });
  const failures = [];
  try {
    const context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
      hasTouch: true,
      reducedMotion: "reduce",
    });
    await context.route("**/*", (route) => {
      failures.push("Unexpected request blocked");
      return route.abort();
    });
    const page = await context.newPage();
    await page.setContent(fixture);
    await page.addStyleTag({ content: localStyles() });
    const panelStyle = {};
    for (const key of ["width", "maxHeight", "overflowWrap"]) {
      const value = modal.match(new RegExp("\\b" + key + ':\\s*"([^"]+)"'))?.[1];
      if (!value) throw new Error("Missing picker " + key);
      panelStyle[key] = value;
    }
    const indent = chapters.match(/paddingInlineStart:.*depth \* (\d+)\}px,\s*(\d+)%/);
    if (!indent) throw new Error("Missing depth-scaled, bounded TOC padding");
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      for (const paper of papers) {
        const label = width + "×" + height + " " + paper.name + " ";
        const { errors, colors, background } = await page.evaluate(measure, {
          paper,
          width,
          height,
          panelStyle,
          step: Number(indent[1]),
          cap: Number(indent[2]),
        });
        for (const [role, color, min] of colors) {
          const ratio = wcagContrast(color, background);
          if (!(ratio >= min)) errors.push(role + " " + ratio.toFixed(3) + " < " + min);
        }
        failures.push(...errors.map((error) => label + error));
      }
    }
  } finally {
    await browser.close();
  }
  return failures;
}

async function main() {
  const mode = process.argv[2] ?? "--static";
  if (!["--static", "--browser"].includes(mode)) throw new Error("Use --static or --browser");
  const papers = readingPapers();
  const failures = structureFailures();
  for (const paper of papers) {
    failures.push(...contrastFailures(paper.vars).map((error) => paper.name + " " + error));
  }
  if (mode === "--browser") failures.push(...(await browserFailures(papers)));
  const scope =
    mode === "--browser"
      ? "offline Chromium, " + viewports.length + " viewports × " + papers.length + " surfaces"
      : "static CSS, structure and " + papers.length + " surfaces (no browser)";
  if (failures.length) {
    console.error("FAIL " + scope + " · " + failures.length + " violations");
    for (const failure of failures.slice(0, 30)) console.error("  " + failure);
    process.exitCode = 1;
  } else {
    console.log("PASS " + scope);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error("FAIL reader visual audit · " + error.message.split("\n")[0]);
    process.exitCode = 1;
  });
}
