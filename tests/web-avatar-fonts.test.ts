import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it, vi, afterEach } from "vitest";
import { Avatar } from "../apps/web/src/components/primitives/Avatar";
import { registerCustomFontBuffer } from "../apps/web/src/lib/ui/reading-fonts";
import { readingFaceDescriptors } from "../apps/web/src/lib/ui/reading-font-face";

const web = createRequire(new URL("../apps/web/package.json", import.meta.url));
const React = web("react");
const { renderToStaticMarkup } = web("react-dom/server");

afterEach(() => vi.unstubAllGlobals());

it("keeps both rings, reserves compact boxes and allows only public portrait routes", () => {
  vi.stubGlobal("React", React);
  const render = (avatarUrl: string, size: 20 | 24 | 28 | 96 = 24) =>
    renderToStaticMarkup(React.createElement(Avatar, { nickname: " 素纸", avatarUrl, size }));
  const media = `/api/media/avatars/reader/${"a".repeat(64)}-512.webp`;
  for (const size of [20, 24, 28] as const) {
    const html = render(media, size);
    expect(html).toContain("-96.webp");
    expect(html).toContain(`width:${size}px;height:${size}px;padding:1px`);
    expect(html.match(/rounded-full/g)).toHaveLength(2);
  }
  expect(render(media, 96)).toContain("-192.webp");
  expect(render("/api/people/reader/avatar")).toContain('src="/api/people/reader/avatar"');
  for (const url of [
    "//other.test" + media,
    "https://other.test" + media,
    media + "?q=1",
    "/api/people/../avatar",
    "/api/people/%2f/avatar",
    "/api/people/x/avatar",
    media.replace("512", "500"),
  ]) {
    expect(render(url)).not.toContain("<img");
    expect(render(url)).toContain(">素<");
  }
});

it("replaces a failed image with the initial, including failures before hydration", async () => {
  vi.stubGlobal("React", React);
  let failed = false;
  const setFailed = (next: boolean) => {
    failed = next;
  };
  vi.doMock("react", () => ({ ...React, useState: () => [failed, setFailed] }));
  vi.resetModules();
  try {
    const { Avatar: DynamicAvatar } = await import("../apps/web/src/components/primitives/Avatar");
    const element = DynamicAvatar({ nickname: "青禾", avatarUrl: "/api/people/green/avatar" });
    const child = element.props.children.props.children;
    const render = () => child.type(child.props);
    expect(render().type).toBe("img");
    render().props.onError();
    expect(render()).toBe("青");
    failed = false;
    render().props.ref({ complete: true, naturalWidth: 0 });
    expect(render()).toBe("青");
  } finally {
    vi.doUnmock("react");
    vi.resetModules();
  }
});

it("passes public portraits to social signatures without nesting anchors in links", () => {
  const source = (path: string) => readFileSync("apps/web/src/" + path, "utf8");
  for (const [path, prop] of [
    ["components/editorial/HomeRecentCommentsList.tsx", "item.authorAvatarUrl"],
    ["components/reading/ReadingRoomClient.tsx", "bubble.publicProfile.avatarUrl"],
    ["components/reading/ProgressMatrixSection.tsx", "row.authorAvatarUrl"],
    ["components/reading/TocOverlayDrawer.tsx", "hit.avatarUrl"],
    ["app/(editorial)/reading/[slug]/essays/[essayId]/page.tsx", "essay.author.avatarUrl"],
  ] as const)
    expect(source(path)).toContain(`avatarUrl={${prop}}`);
  expect(source("components/reading/ReadingAnnotationsClient.tsx")).toContain(
    "value={m.authorKey}",
  );
});

function sfnt(weight: number, variable = false) {
  const data = new ArrayBuffer(144);
  const v = new DataView(data);
  v.setUint32(0, 65536);
  v.setUint16(4, variable ? 2 : 1);
  v.setUint32(12, 0x4f532f32);
  v.setUint32(20, 44);
  v.setUint32(24, 64);
  v.setUint16(48, weight);
  if (variable) {
    v.setUint32(28, 0x66766172);
    v.setUint32(36, 108);
    v.setUint32(40, 36);
    v.setUint16(112, 16);
    v.setUint16(116, 1);
    v.setUint16(118, 20);
    v.setUint32(124, 0x77676874);
    v.setInt32(128, 275 * 65536);
    v.setInt32(132, 400 * 65536);
    v.setInt32(136, 725 * 65536);
  }
  return data;
}

it("registers static and variable siblings under one family with the actual weights", async () => {
  const fonts = new Set();
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { fonts });
  vi.stubGlobal(
    "FontFace",
    class {
      constructor(
        readonly family: string,
        _bytes: ArrayBuffer,
        readonly descriptors: FontFaceDescriptors,
      ) {}
      async load() {
        return this;
      }
    },
  );
  const family = await registerCustomFontBuffer("test-family", sfnt(350), "Bold", [
    { data: sfnt(700) },
    { data: sfnt(400, true) },
  ]);
  expect(family).toBe("PS-Custom-Font-test-family");
  expect([...fonts]).toMatchObject(
    ["350", "700", "275 725"].map((weight) => ({ family, descriptors: { weight } })),
  );
  const broken = sfnt(0);
  new DataView(broken).setUint32(20, 0xffffffff);
  expect(readingFaceDescriptors(broken).weight).toBe("400");
  expect(readingFaceDescriptors(broken, "SemiBold Italic")).toMatchObject({
    weight: "600",
    style: "italic",
  });
});
