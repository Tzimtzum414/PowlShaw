import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const client = "apps/client/src/";
const native = "apps/client/src-tauri/";
const sheet = read(client + "features/profile/ByosSyncSheet.tsx");
const history = read(client + "features/profile/SyncHistoryPanel.tsx");
const commands = read(native + "src/commands.rs");
const cloud = read(native + "src/sync/key_envelopes.rs").split("#[cfg(test)]")[0]!;
const crypto = read(native + "crates/ps_sync_byos/src/extensions/encrypted_keys.rs");
const contract = read("packages/contracts/src/mobile/v3/byos-extensions.ts");
const service = read(client + "ports/client-port.ts");

function between(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error("Missing contract boundary");
  return source.slice(from, to);
}

// Execute the actual form logic and adapter independently of the DOM or a native host.
function evaluate(source: string, context: Record<string, unknown> = {}) {
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  return new Script(js).runInNewContext(context);
}
type Change = { enabled: boolean; passphrase?: string };
const input = evaluate(
  between(sheet, "const rotateTag =", "function TranslationKeySync(") + "\nkeySyncInput",
) as (action: string, old: string, value: string, repeated?: string) => Change | string;
const dummy = "<REDACTED>";
const next = "<REDACTED-2>";

describe("translation key consent and recovery", () => {
  it("excludes consent, unlock status and binary flags from the editable metadata", () => {
    const groups = between(sheet, "const extensionGroups =", "type ExtensionKey");
    const flags = evaluate(
      groups +
        between(sheet, "function extensionFlags(", "function isSyncCancelled(") +
        "\nextensionFlags",
    ) as (value: Record<string, boolean>) => Record<string, boolean>;
    expect(
      flags({
        encryptedTranslationKeys: true,
        translationKeysUnlocked: true,
        syncFontFiles: true,
        syncDictionaryFiles: true,
        syncDictionaryCatalog: true,
        syncFontPreferences: false,
      }),
    ).toEqual({ syncDictionaryCatalog: true, syncFontPreferences: false });
    const policy = read("packages/contracts/src/mobile/v3/byos-policy.ts");
    expect(policy.includes("encryptedTranslationKeys: false")).toBe(true);
    expect(commands.includes("object.get(key) == Some(value)")).toBe(true);
    expect(
      cloud.indexOf("if !policy.encrypted_translation_keys") < cloud.indexOf("remote.collection("),
    ).toBe(true);
    expect(cloud.includes("KeyStore")).toBe(false);
  });

  it("rejects blank, mismatched and ambiguous operations before IPC", () => {
    for (const result of [
      input("enable", "", dummy, next),
      input("unlock", "", "  "),
      input("rotate", "", next, next),
      input("rotate", next, next, next),
      input("enable", "", "\u001ebyos-rotate-v1:[]", "\u001ebyos-rotate-v1:[]"),
    ])
      expect(typeof result === "string").toBe(true);
  });

  it("preserves literal unlock input and uses exactly one existing adapter call per action", () => {
    const calls: { name: string; input: Change }[] = [];
    const adapter = evaluate(
      "({" + between(service, "setByosTranslationKeySync: (input)", "exportByosExtensions:") + "})",
      {
        tauriInvoke: (name: string, input: Change) => {
          calls.push({ name, input });
          return Promise.resolve();
        },
      },
    ) as { setByosTranslationKeySync(value: Change): void };
    for (const action of [
      input("enable", "", dummy, dummy),
      input("unlock", "", " " + dummy),
      input("refresh", "", dummy),
      input("rotate", dummy, next, next),
      { enabled: false },
    ]) {
      if (typeof action === "string") throw new Error("Unexpected rejection");
      adapter.setByosTranslationKeySync(action);
    }
    expect(calls.length).toBe(5);
    expect(calls.every((c) => c.name === "byos_set_translation_key_sync")).toBe(true);
    expect(calls[1]?.input.passphrase === " " + dummy).toBe(true);
    expect(calls[2]?.input.passphrase === dummy).toBe(true);
    expect(
      calls[3]?.input.passphrase === "\u001ebyos-rotate-v1:" + JSON.stringify([dummy, next]),
    ).toBe(true);
    expect(calls[4]?.input.passphrase === undefined && !calls[4]?.input.enabled).toBe(true);
    expect(commands.includes("\\u{001e}byos-rotate-v1:")).toBe(true);
  });

  it("uses the original endpoint-first cloud path and account-bound migration", () => {
    const legacy = between(cloud, "fn legacy_paths(", "fn download(");
    expect(legacy.includes('format!("{NAMESPACE}/{endpoint}-{id}.json")')).toBe(true);
    expect(legacy.includes("sha256(profile.base_url.as_bytes())")).toBe(true);
    expect(commands.includes('"byos_translation_key_envelope:{}:{}"')).toBe(true);
    expect(commands.includes('get(p, "byos_history_destination", V::Null)')).toBe(true);
    expect(cloud.includes("translation_keys::destination(p)? == destination")).toBe(true);
    expect(cloud).toMatch(
      /let raw = remote\.get\(path\)\?;[\s\S]*read_legacy_envelope\(&raw, &profile\)/,
    );
  });

  it("executes the sheet and adapter once per action, even on rejection or double submit", async () => {
    const handler = between(sheet, "function changeEncryption(", "// Serialize row writes");
    const submit = between(sheet, "async function save(change: EncryptionChange)", "\n  return (");
    const adapter = between(service, "setByosTranslationKeySync: (input)", "exportByosExtensions:");
    const calls: Change[] = [];
    const views: boolean[] = [];
    let failure = "";
    let extraReads = 0;
    let safeError = false;
    let visibleError = "";
    const save = evaluate(
      "const port = ({" +
        adapter +
        "});\n" +
        handler +
        "\nconst onChange = changeEncryption;\n" +
        submit +
        "\nsave",
      {
        ready: true,
        bookBusy: false,
        busy: false,
        destination: "test",
        extensionRequest: { current: 1 },
        submitting: { current: false },
        extensionView: null,
        setPending: () => {},
        setEdit: () => {},
        publish: () => {},
        setError: (message: string) => {
          visibleError = message;
        },
        content: {
          refresh: () => {
            extraReads++;
          },
        },
        setExtensionRead: ({ view }: { view: { translationKeysUnlocked: boolean } }) => {
          views.push(view.translationKeysUnlocked);
        },
        action: {
          run: async (_a: string, _b: string, _c: string, work: () => Promise<void>) => {
            try {
              await work();
              return true;
            } catch (error) {
              safeError = String(error) === "Error: translation_key_sync_failed";
              return false;
            }
          },
        },
        tauriInvoke: (name: string, change: Change) => {
          if (name !== "byos_set_translation_key_sync") throw new Error("Unexpected call");
          calls.push(change);
          if (failure === "sync") throw new Error(dummy);
          if (failure === "async") return Promise.reject(new Error(dummy));
          return Promise.resolve({
            translationKeyPolicy: {
              encryptedTranslationKeys: change.enabled,
              translationKeysUnlocked: change.enabled && calls.length > 1,
            },
          });
        },
      },
    ) as (change: Change) => Promise<void>;
    for (const action of [
      input("enable", "", dummy, dummy),
      input("unlock", "", dummy),
      input("rotate", dummy, next, next),
      { enabled: false },
    ]) {
      if (typeof action === "string") throw new Error("Unexpected rejection");
      await Promise.all([save(action), save(action)]);
    }
    expect(calls.length).toBe(4);
    expect(views).toEqual([false, true, true, false]);
    expect(Object.hasOwn(calls[3]!, "passphrase")).toBe(false);
    failure = "async";
    await save({ enabled: true, passphrase: dummy });
    expect(safeError && !!visibleError && !visibleError.includes(dummy)).toBe(true);
    expect(calls.length).toBe(5);
    safeError = false;
    failure = "sync";
    await save({ enabled: true, passphrase: dummy });
    expect(safeError && !!visibleError && !visibleError.includes(dummy)).toBe(true);
    expect(calls.length).toBe(6);
    expect(views.length).toBe(4);
    expect(extraReads).toBe(0);
    expect(commands.includes('status["translationKeyPolicy"] = get_extension_policy(p)?')).toBe(
      true,
    );
  });

  it("uses the exact runtime slot and native byte array format", () => {
    const provider = read(native + "src/translation/provider.rs");
    expect(provider.includes("Sha256::digest(self.base_url.as_bytes())")).toBe(true);
    expect(crypto.includes('"translation-{}-{}"')).toBe(true);
    expect(crypto.includes("sha256(base_url.as_bytes())")).toBe(true);
    expect(crypto.includes("byos_tkey:")).toBe(false);
    expect(crypto.includes("Algorithm::Argon2id") && crypto.includes("XChaCha20Poly1305")).toBe(
      true,
    );
    const current = between(
      contract,
      "interface EncryptedCredentialEnvelopeV1",
      "interface LegacyEncrypted",
    );
    for (const field of ["mCost", "tCost", "pCost"]) {
      expect(current.includes(field + ": number")).toBe(true);
    }
    for (const field of ["salt", "nonce", "ciphertext"]) {
      expect(current.includes(field + ": readonly number[]")).toBe(true);
    }
  });

  it("keeps downloads quarantined and bounds work before authentication", () => {
    const receive = between(cloud, "fn download(", "fn authorized(");
    expect(receive.includes("bytes.len() <= MAX_BODY")).toBe(true);
    expect(receive.indexOf("bytes.len()") < receive.indexOf("serde_json::from_slice")).toBe(true);
    expect(receive).toMatch(
      /envelope\.validate\(\)\.map_err\(\|_\| anyhow::anyhow!\(INVALID\)\)\?/,
    );
    expect(cloud.includes("translation_keys::granted(p, destination)")).toBe(true);
    expect(cloud.includes("state.upload && state.incoming.is_none()")).toBe(true);
    const republish = between(
      cloud,
      "if current_not_listed",
      "if state.upload && state.incoming.is_none()",
    );
    expect(republish).toContain("state.incoming.is_none()");
    expect(republish).toContain("state.current.is_some()");
    expect(cloud).toContain("let current_not_listed = latest.as_ref() < known.as_ref()");
    expect(republish).toContain("object_if_present(remote.get(&path))?");
    expect(republish).toContain("None => state.upload = true");
    expect(cloud.includes("version.digest == record.digest()?")).toBe(true);
    expect(cloud.includes("latest.max(Some(version))")).toBe(true);
    expect(cloud.includes("remote.put_new(")).toBe(true);
    expect(cloud.includes("remote.delete(")).toBe(false);
    expect(crypto.includes("envelope.validate()?")).toBe(true);
  });

  it("clears fields before submission and keeps diagnostics and file promises out of the sheet", () => {
    const form = between(sheet, "function TranslationKeySync(", "function SyncPolicySettings(");
    expect(form.indexOf("event.currentTarget.reset()") < form.indexOf("void save(input)")).toBe(
      true,
    );
    for (const copy of ["未开启", "待解锁", "已解锁", "失败", "输入口令解锁", "更换口令"]) {
      expect(form.includes(copy)).toBe(true);
    }
    expect(/syncDictionaryFiles|syncFontFiles|按需下载/.test(sheet)).toBe(false);
    expect(/localStorage|sessionStorage|console\.|error\.message/.test(form)).toBe(false);
    expect(history.includes("口令|私钥|密钥内容")).toBe(true);
    const exchange = between(cloud, "let result = exchange(", "fn exchange(");
    expect(exchange).toContain("transport_failure(&error)");
    expect(exchange).toContain("classified_error(");
    expect(exchange).toContain("Err(anyhow::anyhow!(INVALID))");
    expect(exchange).not.toMatch(/format!|println!|error\.to_string/);
  });
});
