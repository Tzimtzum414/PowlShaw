import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  buildTocTree,
  flattenVisibleToc,
  type ReaderCatalog,
  type ReaderTocNode,
} from "../apps/client/src/reader/logicalToc";
import {
  NoteCandidatePicker,
  noteCandidateLabel,
} from "../apps/client/src/reader/NoteCandidatePicker";
import { NoteMarker } from "../apps/client/src/reader/NoteMarker";

const read = (path: string) =>
  readFileSync(new URL("../apps/client/" + path, import.meta.url), "utf8");
const client = createRequire(new URL("../apps/client/package.json", import.meta.url));
const { createElement } = client("react") as {
  createElement(component: unknown, props: unknown): unknown;
};
const { renderToStaticMarkup } = client("react-dom/server") as {
  renderToStaticMarkup(element: unknown): string;
};
type Palette = Record<string, string>;
// Node 24 can require an ESM module without top-level await. Importing this
// module must not run the CLI, start a server or launch a browser in Vitest.
const audit = createRequire(import.meta.url)("./client-v3101-visual.mjs") as {
  viewports: [number, number][];
  readingPapers(): { name: string; theme: "light" | "dark"; vars: Palette }[];
  structureFailures(): string[];
  contrastFailures(vars: Palette): string[];
};

describe("3.10.1 reader visual contracts", () => {
  it("keeps the five viewports and both orientations in the offline audit", () => {
    expect(audit.viewports).toEqual([
      [320, 568],
      [390, 844],
      [844, 390],
      [1024, 768],
      [1440, 900],
    ]);
    expect(audit.structureFailures()).toEqual([]);
  });

  it("checks ten reading papers and the DK2 page separately from its raised surfaces", () => {
    const papers = audit.readingPapers();
    expect(papers).toHaveLength(11);
    for (const theme of ["light", "dark"]) {
      const group = papers.filter((p) => p.theme === theme && p.name !== "DK2");
      expect(new Set(group.map((p) => p.vars["--bg-sheet"])).size).toBe(5);
    }
    const oled = papers.find((p) => p.name === "DK2");
    expect(oled?.vars["--bg-sheet"]?.toUpperCase()).toBe("#0B0B0C");
    for (const paper of papers) expect(audit.contrastFailures(paper.vars), paper.name).toEqual([]);
  });

  it("does not round 4.48 or 2.995 up to the WCAG thresholds", () => {
    const paper = audit.readingPapers()[0]!.vars;
    const failures = audit.contrastFailures({
      ...paper,
      "--bg-sheet": "#ffffff",
      "--ink-primary": "#777777",
      "--border-control": "#959595",
    });
    expect(failures).toContainEqual(expect.stringMatching(/^body on --bg-sheet /));
    expect(failures).toContainEqual(expect.stringMatching(/^fine rule on --bg-sheet /));
    expect(failures).not.toContainEqual(expect.stringMatching(/^focus on --bg-sheet /));
  });

  it("rejects lost ink, unresolvable colors and an invisible focus ring", () => {
    const paper = audit.readingPapers()[0]!.vars;
    const white = "#ffffff";
    const failures = audit.contrastFailures({
      ...paper,
      "--bg-sheet": white,
      "--ink-primary": white,
      "--ink-secondary": white,
      "--accent-vermilion-ink": white,
      "--border-control": white,
    });
    const roles = [
      "body",
      "note",
      "point ring",
      "icon",
      "focus",
      "current indicator",
      "read label",
    ];
    for (const role of roles) {
      const failed = failures.some((failure) => failure.startsWith(role + " on --bg-sheet "));
      expect(failed, role).toBe(true);
    }
    const broken = { ...paper, "--ink-primary": "var(--ink-primary)" };
    expect(() => audit.contrastFailures(broken)).toThrow(/Unresolved reader color/);
  });

  it("keeps chapter order and depth through collapse and partial expansion", () => {
    const nodes = [null, "n0", "n1", null].map((parentId, order): ReaderTocNode => ({
      id: "n" + order,
      order,
      parentId,
      depth: 0,
      kind: parentId ? "section" : "chapter",
      title: ["第九章", "第一节", "小节", "第十章"][order]!,
      titleSource: "nav",
      target: { chapterKey: "c" + order, chapterIndex: order },
      countAsChapter: !parentId,
      defaultCollapsed: true,
    }));
    const catalog: ReaderCatalog = { version: 1, generation: 0, chapterCount: 2, nodes };
    const tree = buildTocTree(catalog);
    const rows = (...expanded: string[]) =>
      flattenVisibleToc(tree, new Set(expanded)).map(({ id, depth }) => [id, depth]);
    const open = rows("n0", "n1");
    expect(open).toEqual([
      ["n0", 0],
      ["n1", 1],
      ["n2", 2],
      ["n3", 0],
    ]);
    expect(rows("n0")).toEqual([
      ["n0", 0],
      ["n1", 1],
      ["n3", 0],
    ]);
    expect(rows("n1")).toEqual([
      ["n0", 0],
      ["n3", 0],
    ]);
    expect(rows("n0", "n1")).toEqual(open);
  });

  it.each(["1", "12", "123"])("keeps marker %s out of the text and line box", (trustedMarker) => {
    const html = renderToStaticMarkup(
      createElement(NoteMarker, { trustedMarker, zeroWidth: true, onClick: () => undefined }),
    );
    expect(html).toMatch(/<span[^>]+data-note-marker="true"[^>]+height:0[;"']/);
    expect(html).toContain('stroke="currentColor"');
    expect(html).toMatch(/<circle\b[^>]*stroke-width="1"[^>]*non-scaling-stroke/);
    expect(html).toMatch(/<span[^>]*position:absolute[^>]*width:44px[^>]*height:44px/);
    expect(html.replace(/<[^>]+>/g, "")).toBe("");
  });

  it("labels duplicate candidates without exposing hidden text or long source strings", () => {
    const candidates = ["a", "b"].map((id) => ({
      id,
      trustedMarker: "2",
      label: "原文".repeat(200),
    }));
    expect(noteCandidateLabel(candidates[0]!, true)).toBe("");
    const html = renderToStaticMarkup(
      createElement(NoteCandidatePicker, {
        candidates,
        hasHeimu: true,
        onSelect: () => undefined,
        onClose: () => undefined,
      }),
    );
    expect(html).toContain("选项 1");
    expect(html).toContain("选项 2");
    expect(html).not.toContain("原文");
    expect(html).not.toContain("注释 [2]");
  });
});

describe("3.10.1 client version consistency", () => {
  const target = "3.10.1";
  it("matches the client port version", () => {
    expect(
      read("src/ports/client-port.ts").match(/\bconst CURRENT_APP_VERSION\s*=\s*"([^"]+)"/)?.[1],
    ).toBe(target);
  });
  it.each(["package.json", "src-tauri/tauri.conf.json"])("matches %s", (file) => {
    expect(JSON.parse(read(file)).version).toBe(target);
  });

  it("checks the Rust package version independently of workspace dependencies", () => {
    const pkg = read("src-tauri/Cargo.toml")
      .split(/^\[package\]\s*$/m)[1]
      ?.split(/^\[/m)[0];
    expect(pkg?.match(/^version\s*=\s*"([^"]+)"/m)?.[1]).toBe(target);
  });

  it("checks the generated Android metadata read-only, including the patch component", () => {
    // Tauri Android encodes major, minor, patch as groups of three digits.
    const versionCode = (version: string) =>
      version.split(".").reduce((n, part) => n * 1000 + Number(part), 0);
    let properties: string;
    try {
      properties = read("src-tauri/gen/android/app/tauri.properties");
    } catch (error) {
      // Tauri generates this gitignored file locally. A clean checkout only has tauri.conf.json.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const version: string = JSON.parse(read("src-tauri/tauri.conf.json")).version;
      expect(version).toBe(target);
      expect(versionCode(version)).toBe(3010001);
      return;
    }
    const values = (key: string) =>
      Array.from(properties.matchAll(/^tauri\.android\.(versionName|versionCode)=(\S+)\s*$/gm))
        .filter((match) => match[1] === key)
        .map((match) => match[2]);
    expect.soft(values("versionName")).toEqual([target]);
    const code = versionCode(target);
    expect(values("versionCode")).toEqual([String(code)]);
  });
});
