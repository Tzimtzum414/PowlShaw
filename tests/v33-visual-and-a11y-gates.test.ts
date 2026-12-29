import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const features = new URL("../apps/client/src/features/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, features), "utf8");
const update = new Set([
  "AppUpdateModal.tsx",
  "update.css",
  ...readdirSync(new URL("update/", features), { withFileTypes: true })
    .filter((item) => item.isFile() && !item.name.startsWith("."))
    .map((item) => item.name)
    .filter((name) => /\.(?:[cm]?[jt]s|[jt]sx|css)$/i.test(name)),
]);
const surfaces = [
  ...Array.from(update, (name) => `update/${name}`),
  "profile/ByosSyncSheet.tsx",
  "profile/SyncProgressPanel.tsx",
  "profile/CloudStoragePanel.tsx",
  "profile/SyncHistoryPanel.tsx",
  "profile/BatchConflictBar.tsx",
  "profile/SettingsSheets.tsx",
  "profile/ProfileDashboardView.tsx",
  "profile/profile.css",
];

function forbid(text: string, pattern: RegExp) {
  expect(pattern.test(text), `Forbidden style or import ${pattern.source}`).toBe(false);
}

function checkStyles(text: string) {
  forbid(text, /\bfont-weight\s*:\s*800\b/i);
  forbid(text, /\bfont-extrabold\b/);
  forbid(text, /\bcolor-mix\s*\((?!\s*in\s+oklab\s*,)/i);
}

function cssCode(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, " ");
}

describe("V6 / V3 feature styles", () => {
  it.each(surfaces.filter((file) => file.endsWith(".css")))("%s uses semantic colors", (file) => {
    const css = cssCode(read(file));
    checkStyles(css);
    // A hash in a selector or a URL fragment can be an ID, even when it looks like a color.
    const withoutUrls = css.replace(/\burl\([^)]*\)/gi, " ");
    forbid(withoutUrls, /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b(?![^;{}]*\{)/i);
    forbid(css, /!\s*important\b/i);

    // Unknown vendor pseudo-elements invalidate the entire selector list in other engines.
    for (const [, selector = ""] of css.matchAll(/([^{}]+)\{/g)) {
      if (/::-(?:webkit|moz)-progress-/i.test(selector)) {
        expect(selector.replace(/\([^()]*\)/g, "")).not.toContain(",");
      }
    }
  });
});

function inspectComponent(file: string) {
  const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  const strings: string[] = [];
  let usesIcon = false;
  let importsIcon = false;
  let progress = false;
  let status = false;

  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const specifier = node.arguments[0];
      if (specifier && ts.isStringLiteralLike(specifier)) {
        forbid(specifier.text, /^lucide-react(?:\/|$)/);
      }
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      forbid(node.moduleSpecifier.text, /^lucide-react(?:\/|$)/);
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (
        node.moduleSpecifier.text === "@/components/primitives" &&
        !clause?.isTypeOnly &&
        bindings &&
        ts.isNamedImports(bindings)
      ) {
        importsIcon ||= bindings.elements.some(
          (item) => !item.isTypeOnly && (item.propertyName ?? item.name).text === "Icon",
        );
      }
    }
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      strings.push(node.text);
    }
    if (ts.isPropertyAssignment(node) && /^["']?fontWeight["']?$/.test(node.name.getText())) {
      forbid(node.initializer.getText(), /^["']?800["']?$/);
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      usesIcon ||= tag === "Icon";
      progress ||= tag === "progress";
      status ||= node.attributes.properties.some((attr) => {
        if (!ts.isJsxAttribute(attr) || attr.name.getText() !== "role") return false;
        const value = attr.initializer;
        const role = value && ts.isJsxExpression(value) ? value.expression : value;
        return !!role && ts.isStringLiteralLike(role) && role.text === "status";
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { strings, usesIcon, importsIcon, progress, status };
}

describe("v3.3.0 feature markup", () => {
  it.each(surfaces.filter((file) => !file.endsWith(".css")))("%s follows Layer 0", (file) => {
    const view = inspectComponent(file);
    const literals = view.strings.join("\n");
    checkStyles(literals);
    forbid(literals, /(?:^|[\s:])(?:max-)?md:/);
    if (view.usesIcon) expect(view.importsIcon).toBe(true);

    if (file === "update/AppUpdateModal.tsx" || file === "profile/SyncProgressPanel.tsx") {
      expect(view.progress, "semantic <progress>").toBe(true);
      expect(view.status, "live status region").toBe(true);
    }
  });
});

// WCAG relative luminance for the opaque sRGB palette tokens.
function luminance(hex: string) {
  const channel = (index: number) => {
    const value = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

it("maintains text and control contrast across light, dark and system paper palettes", () => {
  const tokens = read("../styles/v3-tokens.css").replace(/\/\*[\s\S]*?\*\//g, " ");
  const palettes = new Set<string>();
  for (const [, selector = "", body = ""] of tokens.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
    if (!/--bg-page\s*:/.test(body)) continue;
    const paper = selector.match(/data-paper\s*=\s*["']?([\w-]+)/)?.[1] ?? "base";
    const theme = selector.match(/data-theme\s*=\s*["']?([\w-]+)/)?.[1];
    const scheme = theme === "light" ? "system-dark" : (theme ?? "light");
    const palette = `${scheme}/${paper}`;
    palettes.add(palette);
    const colors = new Map<string, number>();
    for (const [, key = "", hex = ""] of body.matchAll(/--([\w-]+)\s*:\s*#([\da-f]{6})\b/gi)) {
      colors.set(key, luminance(hex));
    }
    const color = (key: string) => {
      const value = colors.get(key);
      if (value === undefined) throw new Error(`Missing opaque --${key} in ${palette}`);
      return value;
    };
    for (const surface of ["bg-page", "bg-sheet", "bg-whisper"]) {
      for (const ink of ["ink-primary", "ink-secondary", "ink-muted", "border-control"]) {
        const a = color(surface);
        const b = color(ink);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const label = `${palette} --${ink} on --${surface}`;
        expect(ratio, label).toBeGreaterThanOrEqual(ink === "border-control" ? 3 : 4.5);
      }
    }
  }
  for (const scheme of ["light", "dark", "system-dark"]) {
    for (const paper of ["base", "washi", "porcelain", "dawn", "gallery"]) {
      expect(palettes.has(`${scheme}/${paper}`), `${scheme}/${paper}`).toBe(true);
    }
  }
});
