import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { dictionaryLinkTerm } from "../apps/client/src/reader/ReaderDictionaryPanel";
import {
  TRANSLATION_PRESETS,
  translationEndpoint,
} from "../apps/client/src/features/profile/TranslationSettingsPanel";
import type { TranslationProviderKind } from "../apps/client/src/ports/types";

vi.mock("@/components/primitives", () => ({}));
vi.mock("@/components/ConfirmDialog", () => ({}));
vi.mock("@/ports/client-port", () => ({}));
vi.mock("../apps/client/src/features/profile/ProfileShared", () => ({}));

const source = (name: string) =>
  readFileSync(new URL("../apps/client/" + name, import.meta.url), "utf8");
describe("translation profile preview", () => {
  const endpoint = (kind: TranslationProviderKind, baseUrl: string) =>
    translationEndpoint({
      kind,
      baseUrl,
      id: "example",
      name: "test",
      model: "mock",
      hasApiKey: false,
    });
  it.each(["", "/", "/v1", "/v1/", "/v1/chat/completions/"])("normalizes OpenAI %s", (suffix) => {
    expect(endpoint("openai_compatible", "https://provider.test" + suffix)).toBe(
      "https://provider.test/v1/chat/completions",
    );
  });
  it("keeps explicit relay prefixes and local ports", () => {
    expect(endpoint("openai_compatible", "http://localhost:11434/chat/completions")).toBe(
      "http://localhost:11434/chat/completions",
    );
    expect(endpoint("openai_compatible", "https://provider.test/v1beta/openai")).toBe(
      "https://provider.test/v1beta/openai/chat/completions",
    );
    expect(endpoint("anthropic", "https://provider.test/v1/messages")).toBe(
      "https://provider.test/v1/messages",
    );
    expect(endpoint("gemini", "https://provider.test/v1beta/models/old:generateContent")).toBe(
      "https://provider.test/v1beta/models/mock:generateContent",
    );
    expect(endpoint("deepl", "https://provider.test/v2")).toBe(
      "https://provider.test/v2/translate",
    );
  });
  it("excludes credentials and query parameters from previews", () => {
    for (const url of [
      "file:///tmp/test",
      "https://key@host",
      "https://example.org/?key=secret",
      "https://host/#secret",
    ])
      expect(endpoint("gemini", url)).toBe("");
  });
  it("uses unique presets and native Gemini", () => {
    expect(new Set(TRANSLATION_PRESETS.map((p) => p.id)).size).toBe(10);
    expect(TRANSLATION_PRESETS.find((p) => p.id === "gemini")?.kind).toBe("gemini");
  });
  it("keeps model discovery and profile deletion on the personal lane", () => {
    const ipc = source("src-tauri/src/ipc.rs");
    const runtime = source("src-tauri/src/runtime.rs");
    const permissions = JSON.parse(source("src-tauri/capabilities/default.json")).permissions;
    expect(ipc).toContain('translation_list_models("providerId", "draft", "apiKey")');
    expect(ipc).toContain('translation_delete_profile("providerId")');
    for (const cmd of ["translation_list_models", "translation_delete_profile"]) {
      expect(runtime.split('"' + cmd + '"')).toHaveLength(3);
      expect(permissions).toContain("allow-" + cmd.replaceAll("_", "-"));
      expect(source("src/ports/client-port.ts")).toContain('"' + cmd + '"');
    }
  });
});

describe("offline dictionary navigation", () => {
  it.each([
    "https://outside.test",
    "mailto:a@b",
    "javascript:alert(1)",
    "//outside.test",
    "entry://",
    "entry://%ZZ",
    "entry://https%3A%2F%2Foutside.test",
    "entry://javascript%3Aalert(1)",
    "entry://%2F%2Foutside.test",
    "entry://a%00b",
    null,
  ])("rejects %s", (href) => {
    expect(dictionaryLinkTerm(href)).toBeNull();
  });
  it("passes only the decoded word to an in-panel lookup", () => {
    expect(dictionaryLinkTerm("entry://two%20words")).toBe("two words");
    expect(dictionaryLinkTerm("entry://词条")).toBe("词条");
    const reader = source("src/reader/ReaderDictionaryPanel.tsx");
    expect(reader).not.toMatch(/dangerouslySetInnerHTML|<a\s|window\.open|location\.|href\s*=/);
    expect(reader.match(/<button\b/g)?.length).toBe(reader.match(/type="button"/g)?.length);
    expect(reader).toContain("lookup(word)");
  });
  it("uses all-files selection for both Android import paths", () => {
    const picker = source("src-tauri/src/native.rs").split("pub fn pick_dictionary_sources")[1];
    expect(picker).toContain('"allFiles": true');
    expect(picker).not.toContain('"allFiles": folder');
  });
});
