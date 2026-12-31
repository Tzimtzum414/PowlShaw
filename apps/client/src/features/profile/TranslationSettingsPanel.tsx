import { useEffect, useEffectEvent, useState } from "react";
import { ConfirmDialog, useConfirmIntent } from "@/components/ConfirmDialog";
import { WarmSwitch } from "@/components/primitives";
import { getClientPort } from "@/ports/client-port";
import type {
  TranslationProviderKind,
  TranslationProviderProfile,
  TranslationSettings,
} from "@/ports/types";
import { SettingsGroup, useProfileAction } from "./ProfileShared";

const PROTOCOLS: Record<TranslationProviderKind, string> = {
  openai_compatible: "OpenAI 兼容",
  anthropic: "Anthropic",
  gemini: "Gemini",
  deepl: "DeepL",
};
function preset(
  id: string,
  name: string,
  baseUrl: string,
  model: string,
  kind: TranslationProviderKind = "openai_compatible",
) {
  return { id, name, baseUrl, model, kind, allowLocal: id === "ollama" };
}
export const TRANSLATION_PRESETS = [
  preset("openai", "OpenAI", "https://api.openai.com/v1", "gpt-4.1-mini"),
  preset("deepseek", "DeepSeek", "https://api.deepseek.com/v1", "deepseek-chat"),
  preset(
    "anthropic",
    "Anthropic Claude",
    "https://api.anthropic.com",
    "claude-sonnet-4-5",
    "anthropic",
  ),
  preset(
    "gemini",
    "Google Gemini",
    "https://generativelanguage.googleapis.com/v1beta",
    "gemini-2.5-flash",
    "gemini",
  ),
  preset("siliconflow", "硅基流动", "https://api.siliconflow.cn/v1", "Qwen/Qwen2.5-7B-Instruct"),
  preset("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "openai/gpt-4o-mini"),
  preset("ollama", "Ollama 本地服务", "http://localhost:11434/v1", "llama3.2"),
  preset("deepl-free", "DeepL Free", "https://api-free.deepl.com", "deepl-free", "deepl"),
  preset("deepl-pro", "DeepL Pro", "https://api.deepl.com", "deepl-pro", "deepl"),
  preset("custom", "自定义 OpenAI 兼容", "", ""),
] as const;
const LANGS = [
  ["zh-CN", "简体中文"],
  ["zh-TW", "繁体中文"],
  ["en", "英语"],
  ["ja", "日语"],
  ["ko", "韩语"],
  ["fr", "法语"],
  ["de", "德语"],
  ["es", "西班牙语"],
];

function address(value: string) {
  try {
    const u = new URL(value.trim());
    return ["https:", "http:"].includes(u.protocol) &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
      ? u
      : null;
  } catch {
    return null;
  }
}
export function translationEndpoint(p: TranslationProviderProfile) {
  const u = address(p.baseUrl);
  if (!u) return "";
  let path = u.pathname.replace(/\/+$/, "");
  const suffix = {
    openai_compatible: "/chat/completions",
    anthropic: "/messages",
    gemini: "/models",
    deepl: "/translate",
  }[p.kind];
  if (!path) path = p.kind === "deepl" ? "/v2" : p.kind === "gemini" ? "/v1beta" : "/v1";
  else if (p.kind === "gemini" && path.includes("/models/")) path = path.split("/models/")[0] ?? "";
  else if (path.endsWith(suffix)) path = path.slice(0, -suffix.length);
  else if (path.endsWith("/models")) path = path.slice(0, -7);
  const model = p.model.trim().replace(/^models\//, "") || "模型名";
  return u.origin + path + suffix + (p.kind === "gemini" ? "/" + model + ":generateContent" : "");
}
const blank: TranslationSettings = {
  providers: [],
  activeProviderId: null,
  targetLang: "zh-CN",
  concurrency: 2,
};
export function TranslationSettingsPanel({
  onNotify,
}: Readonly<{ onNotify: (message: string, tone?: "neutral" | "success" | "error") => void }>) {
  const port = getClientPort();
  const { run, status, busy, clear } = useProfileAction();
  const confirm = useConfirmIntent<TranslationProviderProfile>();
  const [settings, setSettings] = useState(blank);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">("loading");
  const [loadAttempt, retryLoad] = useState(0);
  const notifyLoadFailure = useEffectEvent(() => onNotify("未能读取翻译配置，请重试。", "error"));
  const [presetId, setPresetId] = useState("openai");
  const [draft, setDraft] = useState<TranslationProviderProfile | null>(null);
  const [key, setKey] = useState("");
  const [reveal, setReveal] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [models, setModels] = useState<readonly string[]>([]);
  const [search, setSearch] = useState("");
  const [language, setLanguage] = useState("zh-CN");
  const [concurrency, setConcurrency] = useState(2);
  useEffect(() => {
    let live = true;
    if (!port.getTranslationSettings) return;
    void port
      .getTranslationSettings()
      .then((s) => {
        if (live) {
          setSettings(s);
          setLoadState("ready");
        }
      })
      .catch(() => {
        if (live) {
          setLoadState("failed");
          notifyLoadFailure();
        }
      });
    return () => {
      live = false;
    };
  }, [port, loadAttempt]);
  const previous = settings.providers.find((p) => p.id === draft?.id);
  const changedOrigin = Boolean(
    previous?.hasApiKey &&
    address(previous.baseUrl)?.origin !== address(draft?.baseUrl ?? "")?.origin,
  );
  const hasSavedKey = !!previous?.hasApiKey && !changedOrigin && !clearKey;
  const local =
    !!draft?.allowLocal ||
    ["localhost", "127.0.0.1", "[::1]"].includes(address(draft?.baseUrl ?? "")?.hostname ?? "");
  const matches = models.filter((m) => m.toLowerCase().includes(search.trim().toLowerCase()));

  function edit(profile: TranslationProviderProfile | null) {
    clear();
    setDraft(profile);
    setKey("");
    setReveal(false);
    setClearKey(false);
    setModels([]);
    setSearch("");
    setLanguage(settings.targetLang);
    setConcurrency(settings.concurrency);
  }
  function patch(fields: Partial<TranslationProviderProfile>) {
    clear();
    if (draft) setDraft({ ...draft, ...fields });
    if (fields.baseUrl !== undefined || fields.kind !== undefined) {
      setModels([]);
      setSearch("");
    }
  }
  function add() {
    const p = TRANSLATION_PRESETS.find((p) => p.id === presetId);
    if (p)
      edit({ ...p, id: crypto.randomUUID(), presetId: p.id, hasApiKey: false, temperature: 0.2 });
  }
  function save(profile: TranslationProviderProfile, activateOnly = false) {
    if (!port.saveTranslationSettings) return;
    const next = activateOnly
      ? { ...settings, activeProviderId: profile.id }
      : {
          providers: [
            {
              ...profile,
              name: profile.name.trim(),
              model: profile.model.trim(),
              baseUrl: profile.baseUrl.trim(),
            },
            ...settings.providers.filter((p) => p.id !== profile.id),
          ],
          activeProviderId: previous ? settings.activeProviderId : profile.id,
          targetLang: language,
          concurrency,
        };
    void run(
      "正在保存配置…",
      (result) => {
        setSettings(result);
        edit(null);
        return {
          state: "success",
          message: activateOnly ? "已切换翻译接口。" : "翻译配置已保存。",
        };
      },
      "保存失败，请检查接口地址和模型名称。",
      () =>
        port.saveTranslationSettings!(
          next,
          activateOnly ? undefined : key.trim() || undefined,
          !activateOnly && clearKey,
          profile.id,
        ),
    );
  }
  function probe(profile: TranslationProviderProfile, listing: boolean) {
    const data = { ...profile, targetLang: language, concurrency };
    const secret = clearKey ? "" : key.trim() || undefined;
    if (listing && port.listTranslationModels) {
      setModels([]);
      setSearch("");
      void run(
        "正在拉取模型列表…",
        (result) => {
          setModels(result.models);
          return {
            state: result.ok ? "success" : "error",
            message: result.ok ? "已获取 " + result.models.length + " 个模型。" : result.message,
          };
        },
        "未能获取模型列表，可手动填写模型名。",
        () => port.listTranslationModels!(profile.id, data, secret),
      );
    } else if (!listing && port.testTranslationProvider) {
      void run(
        "正在测试连接…",
        (result) => ({
          state: result.ok ? "success" : "error",
          message: result.ok
            ? "连接成功，用时 " + result.latencyMs + " 毫秒。示例译文为「" + result.sample + "」。"
            : result.message,
        }),
        "连接失败，请检查网络和代理设置。",
        () => port.testTranslationProvider!(profile.id, data, secret),
      );
    }
  }
  if (!port.getTranslationSettings)
    return <p className="profile-hint">请在客户端中配置翻译接口。</p>;
  if (loadState === "failed")
    return (
      <div className="profile-stack">
        <p className="profile-hint" role="alert">
          无法读取本机翻译配置。
        </p>
        <button
          type="button"
          className="profile-button"
          onClick={() => {
            setLoadState("loading");
            retryLoad((n) => n + 1);
          }}
        >
          重新读取
        </button>
      </div>
    );
  if (loadState === "loading")
    return (
      <p role="status" className="profile-hint">
        正在读取翻译配置…
      </p>
    );
  return (
    <div className="profile-stack">
      <SettingsGroup title="翻译接口">
        <p className="profile-hint m-0">
          译文和密钥保存在本机。翻译时，原文会直接发送至当前启用的接口。
        </p>
        <div className="grid min-w-0 gap-3">
          {settings.providers.map((p) => {
            const active = p.id === settings.activeProviderId;
            return (
              <article
                key={p.id}
                className="min-w-0 rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] p-3"
                data-active={active}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="ps-display-title text-[16px] wrap-anywhere text-[var(--ink-primary)]">
                    {p.name}
                  </strong>
                  {active && (
                    <span className="ps-ui-label rounded-full bg-[var(--bg-whisper)] px-2 py-1 text-[12px] text-[var(--ink-primary)]">
                      当前启用
                    </span>
                  )}
                </div>
                <p className="profile-hint my-1 wrap-anywhere">
                  {PROTOCOLS[p.kind]} · {p.model || "DeepL"} ·{" "}
                  {p.hasApiKey ? "已存密钥" : "未存密钥"}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {!active && (
                    <button
                      type="button"
                      className="profile-button"
                      disabled={busy || !!draft}
                      onClick={() => save(p, true)}
                    >
                      切换启用
                    </button>
                  )}
                  <button
                    type="button"
                    className="profile-link ps-tap-44"
                    disabled={busy || !!draft}
                    onClick={() => edit(p)}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className="profile-link ps-tap-44 ml-auto"
                    disabled={busy || !!draft}
                    onClick={() => confirm.request(p)}
                  >
                    删除
                  </button>
                </div>
              </article>
            );
          })}
        </div>
        {!draft && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="profile-field flex-1">
              从预设新建
              <select value={presetId} onChange={(e) => setPresetId(e.target.value)}>
                {TRANSLATION_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              data-tone="accent"
              className="profile-button"
              disabled={busy || settings.providers.length >= 32}
              onClick={add}
            >
              新增配置
            </button>
          </div>
        )}
      </SettingsGroup>
      {draft && (
        <SettingsGroup title={previous ? "编辑配置" : "新增配置"}>
          <fieldset disabled={busy} className="grid min-w-0 gap-4 border-0 p-0">
            <label className="profile-field">
              配置名称
              <input value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
            </label>
            <label className="profile-field">
              接口协议
              <select
                value={draft.kind}
                onChange={(e) => {
                  const kind = e.target.value as TranslationProviderKind;
                  patch({
                    kind,
                    ...(kind === "anthropic"
                      ? { temperature: Math.min(1, draft.temperature ?? 0.2) }
                      : {}),
                  });
                }}
              >
                {Object.entries(PROTOCOLS).map(([code, name]) => (
                  <option key={code} value={code}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            <label className="profile-field">
              接口地址
              <input
                type="url"
                spellCheck={false}
                autoCapitalize="none"
                value={draft.baseUrl}
                onChange={(e) => patch({ baseUrl: e.target.value })}
              />
            </label>
            <p className="profile-hint m-0 wrap-anywhere">
              请求地址　{translationEndpoint(draft) || "请填写有效的接口地址"}
            </p>
            <WarmSwitch
              label="允许本地和内网地址"
              checked={!!draft.allowLocal}
              onCheckedChange={(allowLocal) => patch({ allowLocal })}
            />
            {changedOrigin && (
              <p role="alert" className="profile-hint">
                接口的协议、主机或端口已变更。保存后将移除旧密钥，请重新输入。
              </p>
            )}
            <div className="flex items-end gap-2">
              <label className="profile-field flex-1">
                接口密钥{hasSavedKey ? "（已保存，留空保留）" : local ? "（可选）" : ""}
                <input
                  type={reveal ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                  value={key}
                  onChange={(e) => {
                    clear();
                    setClearKey(false);
                    setModels([]);
                    setKey(e.target.value);
                  }}
                />
              </label>
              <button
                type="button"
                className="profile-button"
                aria-pressed={reveal}
                onClick={() => setReveal(!reveal)}
              >
                {reveal ? "隐藏" : "显示"}密钥
              </button>
            </div>
            {previous?.hasApiKey && !changedOrigin && (
              <WarmSwitch
                checked={clearKey}
                label="保存时清除已存密钥"
                onCheckedChange={(v) => {
                  setClearKey(v);
                  setKey("");
                  setModels([]);
                }}
              />
            )}
            <label className="profile-field">
              模型名称
              <input
                value={draft.model}
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => patch({ model: e.target.value })}
              />
            </label>
            <button
              type="button"
              className="profile-button"
              disabled={!port.listTranslationModels || !translationEndpoint(draft)}
              onClick={() => probe(draft, true)}
            >
              拉取模型列表
            </button>
            {models.length > 0 && (
              <div className="grid gap-2">
                <label className="profile-field">
                  搜索模型
                  <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
                </label>
                <div className="grid max-h-48 overflow-y-auto">
                  {matches.length === 0 ? (
                    <p className="profile-hint">没有匹配的模型，可直接填写模型名称。</p>
                  ) : (
                    matches.map((m) => (
                      <button
                        type="button"
                        className="ps-choice min-h-[44px] text-left wrap-anywhere"
                        data-local="true"
                        key={m}
                        aria-pressed={draft.model === m}
                        onClick={() =>
                          patch({
                            model: m,
                            ...(draft.kind === "deepl"
                              ? {
                                  baseUrl:
                                    m === "deepl-free"
                                      ? "https://api-free.deepl.com"
                                      : "https://api.deepl.com",
                                }
                              : {}),
                          })
                        }
                      >
                        {m}
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <label className="profile-field">
                默认目标语言
                <select value={language} onChange={(e) => setLanguage(e.target.value)}>
                  {LANGS.map(([code, label]) => (
                    <option key={code} value={code}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="profile-field">
                同时翻译的段落数
                <select
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value))}
                >
                  {[1, 2, 3, 4].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
            </div>
            {draft.kind !== "deepl" && (
              <details className="profile-disclosure">
                <summary className="min-h-[44px]">高级选项</summary>
                <label className="profile-field">
                  自定义提示词
                  <textarea
                    rows={4}
                    value={draft.systemPrompt ?? ""}
                    onChange={(e) => patch({ systemPrompt: e.target.value })}
                  />
                </label>
                <label className="profile-field">
                  温度（{draft.temperature ?? 0.2}）
                  <input
                    type="range"
                    min={0}
                    step={0.1}
                    max={draft.kind === "anthropic" ? 1 : 2}
                    value={draft.temperature ?? 0.2}
                    onChange={(e) => patch({ temperature: Number(e.target.value) })}
                  />
                </label>
              </details>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="profile-button"
                disabled={!port.testTranslationProvider}
                onClick={() => probe(draft, false)}
              >
                测试连接
              </button>
              <button
                type="button"
                className="profile-button"
                data-tone="accent"
                disabled={
                  !draft.name.trim() ||
                  !translationEndpoint(draft) ||
                  (!draft.model.trim() && draft.kind !== "deepl")
                }
                onClick={() => save(draft)}
              >
                保存配置
              </button>
              <button type="button" className="profile-link ps-tap-44" onClick={() => edit(null)}>
                取消
              </button>
            </div>
          </fieldset>
        </SettingsGroup>
      )}
      {status}
      <button
        type="button"
        disabled={busy || !port.clearTranslationCache}
        className="profile-button"
        onClick={() =>
          void run(
            "正在清理译文…",
            (r) => ({ state: "success", message: "已清理 " + r.removed + " 条译文。" }),
            "清理失败，请重试。",
            () => port.clearTranslationCache!(),
          )
        }
      >
        清理译文缓存
      </button>
      {confirm.pending && (
        <ConfirmDialog<"delete">
          key={confirm.pending.id}
          title="删除翻译配置"
          message={"确定删除「" + confirm.pending.value.name + "」和已存密钥吗？"}
          cancelLabel="取消"
          actions={[{ value: "delete", label: "删除", tone: "danger" }]}
          onDismiss={() => confirm.dismiss(confirm.pending?.id)}
          onChoose={() => {
            const p = confirm.take(confirm.pending!.id);
            if (p && port.deleteTranslationProfile)
              void run(
                "正在删除配置…",
                (s) => {
                  setSettings(s);
                  return { state: "success", message: "配置已删除。" };
                },
                "删除失败，请重试。",
                () => port.deleteTranslationProfile!(p.id),
              );
          }}
        />
      )}
    </div>
  );
}
