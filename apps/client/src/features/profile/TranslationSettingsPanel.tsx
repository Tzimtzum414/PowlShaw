// 层次：接口预设与必填凭证优先，语言与并发次之，提示词与缓存清理折叠收口。
import { useEffect, useState } from "react";
import { Icon } from "@/components/primitives";
import { getClientPort } from "@/ports/client-port";
import type {
  TranslationProviderKind,
  TranslationProviderProfile,
  TranslationSettings,
} from "@/ports/types";
import { Choices, SettingsGroup, useProfileAction } from "./ProfileShared";

export const TRANSLATION_PRESETS = [
  {
    id: "openai",
    name: "OpenAI",
    kind: "openai_compatible" as TranslationProviderKind,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    kind: "openai_compatible" as TranslationProviderKind,
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  {
    id: "gemini",
    name: "Gemini",
    kind: "openai_compatible" as TranslationProviderKind,
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
  },
  {
    id: "siliconflow",
    name: "硅基流动",
    kind: "openai_compatible" as TranslationProviderKind,
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-7B-Instruct",
  },
  {
    id: "deepl",
    name: "DeepL",
    kind: "deepl" as TranslationProviderKind,
    baseUrl: "https://api-free.deepl.com/v2/translate",
    model: "deepl-free",
  },
  {
    id: "custom",
    name: "自定义接口",
    kind: "openai_compatible" as TranslationProviderKind,
    baseUrl: "",
    model: "",
  },
] as const;

const TARGET_LANGS = [
  ["zh-CN", "简体中文"],
  ["zh-TW", "繁体中文"],
  ["en", "英语"],
  ["ja", "日语"],
  ["ko", "韩语"],
  ["fr", "法语"],
  ["de", "德语"],
  ["es", "西班牙语"],
] as const;

const CONCURRENCY_OPTIONS = [
  ["1", "1 路"],
  ["2", "2 路"],
  ["3", "3 路"],
  ["4", "4 路"],
] as const;

const DEFAULT_SETTINGS: TranslationSettings = {
  activeProviderId: "openai",
  targetLang: "zh-CN",
  concurrency: 2,
  providers: [
    {
      id: "openai",
      name: "OpenAI",
      kind: "openai_compatible",
      presetId: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      hasApiKey: false,
    },
  ],
};

export function TranslationSettingsPanel({
  onNotify,
}: Readonly<{
  onNotify: (message: string, tone?: "neutral" | "success" | "error") => void;
}>) {
  const port = getClientPort();
  const { run, status, busy, clear } = useProfileAction();
  const [settings, setSettings] = useState<TranslationSettings>(DEFAULT_SETTINGS);
  const [selectedPreset, setSelectedPreset] = useState<string>("openai");
  const [name, setName] = useState("OpenAI");
  const [kind, setKind] = useState<TranslationProviderKind>("openai_compatible");
  const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
  const [model, setModel] = useState("gpt-4.1-mini");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [targetLang, setTargetLang] = useState("zh-CN");
  const [concurrency, setConcurrency] = useState(2);

  function loadProviderIntoForm(profile: TranslationProviderProfile) {
    setSelectedPreset(profile.presetId ?? profile.id);
    setName(profile.name);
    setKind(profile.kind);
    setBaseUrl(profile.baseUrl);
    setModel(profile.model);
    setSystemPrompt(profile.systemPrompt ?? "");
    setHasSavedKey(profile.hasApiKey);
    setApiKeyDraft("");
  }

  useEffect(() => {
    if (!port.getTranslationSettings) return;
    let active = true;
    void port
      .getTranslationSettings()
      .then((loaded) => {
        if (!active) return;
        setSettings(loaded);
        setTargetLang(loaded.targetLang || "zh-CN");
        setConcurrency(loaded.concurrency || 2);
        const current =
          loaded.providers.find((p) => p.id === loaded.activeProviderId) ?? loaded.providers[0];
        if (current) loadProviderIntoForm(current);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [port]);

  function selectPreset(presetId: string) {
    clear();
    setSelectedPreset(presetId);
    const existing = settings.providers.find((p) => p.id === presetId || p.presetId === presetId);
    if (existing) {
      loadProviderIntoForm(existing);
      return;
    }
    const preset = TRANSLATION_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    setName(preset.name);
    setKind(preset.kind);
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
    setSystemPrompt("");
    setHasSavedKey(false);
    setApiKeyDraft("");
  }

  function buildNextSettings(): TranslationSettings {
    const providerId = selectedPreset || "custom";
    const updatedProfile: TranslationProviderProfile = {
      id: providerId,
      name: name.trim() || providerId,
      kind,
      presetId: selectedPreset,
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      ...(systemPrompt.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
      hasApiKey: hasSavedKey || Boolean(apiKeyDraft.trim()),
    };
    const others = settings.providers.filter((p) => p.id !== providerId);
    return {
      activeProviderId: providerId,
      targetLang,
      concurrency,
      providers: [updatedProfile, ...others],
    };
  }

  async function save(clearKey = false) {
    if (!port.saveTranslationSettings) {
      onNotify("请在客户端中保存翻译配置。", "error");
      return;
    }
    const next = buildNextSettings();
    const key = apiKeyDraft.trim();
    await run(
      "正在保存翻译配置…",
      (saved) => {
        setSettings(saved);
        const active = saved.providers.find((p) => p.id === saved.activeProviderId);
        if (active) setHasSavedKey(active.hasApiKey);
        setApiKeyDraft("");
        return {
          state: "success",
          message: clearKey ? "已清除密钥并保存配置。" : "翻译配置已保存。",
        };
      },
      "保存失败，请检查接口地址与密钥后重试。",
      () =>
        port.saveTranslationSettings!(
          next,
          !clearKey && key ? key : undefined,
          clearKey ? true : undefined,
          next.activeProviderId ?? undefined,
        ),
    );
  }

  async function testConnection() {
    if (!port.testTranslationProvider) return;
    const draft = buildNextSettings();
    const targetId = draft.activeProviderId ?? "openai";
    const targetProfile = draft.providers.find((p) => p.id === targetId);
    const key = apiKeyDraft.trim();
    const probePayload = targetProfile
      ? { ...targetProfile, targetLang: draft.targetLang, concurrency: draft.concurrency }
      : undefined;
    await run(
      "正在测试接口连通性…",
      (res) =>
        res.ok
          ? {
              state: "success",
              message: `连接成功（${res.latencyMs} ms）${res.sample ? ` · 示例：${res.sample}` : ""}`,
            }
          : { state: "error", message: res.message || "连接失败，请核对地址、模型和密钥。" },
      "连接测试失败，请检查网络与代理设置。",
      () => port.testTranslationProvider!(targetId, probePayload, key || undefined),
    );
  }

  async function clearCache() {
    if (!port.clearTranslationCache) return;
    await run(
      "正在清理译文缓存…",
      () => ({ state: "success", message: "已清理全部本地译文缓存。" }),
      "清理译文缓存失败，请重试。",
      () => port.clearTranslationCache!(),
    );
  }

  return (
    <div className="profile-stack">
      <p className="profile-hint m-0">
        导入自有翻译接口后，可在阅读器中开启双语对照或仅看译文。密钥保存在本机系统密钥链中，请求直接发往你配置的接口，不经过破晓服务器。
      </p>

      <SettingsGroup title="接口预设">
        <div className="profile-presets" role="group" aria-label="翻译接口预设">
          {TRANSLATION_PRESETS.map((preset) => {
            const saved = settings.providers.find((p) => p.id === preset.id);
            const active = selectedPreset === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                disabled={busy}
                onClick={() => selectPreset(preset.id)}
              >
                <span>{preset.name}</span>
                <span className="profile-hint">
                  <span>
                    {saved?.hasApiKey
                      ? "已配置密钥"
                      : preset.kind === "deepl"
                        ? "DeepL"
                        : "OpenAI 兼容"}
                  </span>
                  {active && <Icon name="check" size={14} />}
                </span>
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      <SettingsGroup title="接口参数">
        <div className="profile-stack">
          <Choices
            label="接口协议"
            options={[
              ["openai_compatible", "OpenAI 兼容"],
              ["deepl", "DeepL"],
            ]}
            value={kind}
            disabled={busy}
            onChange={(nextKind) => {
              clear();
              setKind(nextKind);
              if (nextKind === "deepl" && !baseUrl.includes("deepl")) {
                setBaseUrl("https://api-free.deepl.com/v2/translate");
                setModel("deepl-free");
              }
            }}
          />

          <label className="profile-field">
            接口地址（Base URL）
            <input
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              placeholder={
                kind === "deepl"
                  ? "https://api-free.deepl.com/v2/translate"
                  : "https://api.openai.com/v1"
              }
              disabled={busy}
              value={baseUrl}
              onChange={(e) => {
                clear();
                setBaseUrl(e.currentTarget.value);
              }}
            />
          </label>

          {kind === "openai_compatible" && (
            <label className="profile-field">
              模型名称
              <input
                type="text"
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                placeholder="例如 gpt-4.1-mini / deepseek-chat"
                disabled={busy}
                value={model}
                onChange={(e) => {
                  clear();
                  setModel(e.currentTarget.value);
                }}
              />
            </label>
          )}

          <label className="profile-field">
            接口密钥（{hasSavedKey ? "已保存在本机，留空保持不变" : "必填"}）
            <input
              type="password"
              autoComplete="off"
              placeholder={hasSavedKey ? "••••••••（如需更换请重新输入）" : "粘贴你的接口密钥"}
              disabled={busy}
              value={apiKeyDraft}
              onChange={(e) => {
                clear();
                setApiKeyDraft(e.currentTarget.value);
              }}
            />
          </label>

          <label className="profile-field">
            默认目标语言
            <select
              value={targetLang}
              disabled={busy}
              onChange={(e) => setTargetLang(e.currentTarget.value)}
            >
              {TARGET_LANGS.map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>

          <div className="profile-field">
            <span>翻译并发数</span>
            <Choices
              label="翻译并发数"
              options={CONCURRENCY_OPTIONS}
              value={String(concurrency) as "1" | "2" | "3" | "4"}
              disabled={busy}
              onChange={(v) => setConcurrency(Number(v))}
            />
          </div>

          {kind === "openai_compatible" && (
            <details className="profile-disclosure">
              <summary>自定义翻译提示词（可选）</summary>
              <div className="pb-3">
                <label className="profile-field">
                  系统提示词
                  <textarea
                    rows={3}
                    placeholder="留空使用内置文学翻译提示词（忠实流畅、保持原有段落结构）"
                    disabled={busy}
                    value={systemPrompt}
                    onChange={(e) => setSystemPrompt(e.currentTarget.value)}
                  />
                </label>
              </div>
            </details>
          )}

          <div className="profile-form-actions">
            <button
              type="button"
              className="profile-button"
              disabled={busy || !baseUrl.trim()}
              onClick={() => void testConnection()}
            >
              测试连接
            </button>
            <button
              type="button"
              className="profile-button"
              data-tone="accent"
              disabled={busy || !baseUrl.trim()}
              onClick={() => void save(false)}
            >
              保存配置
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {hasSavedKey && (
              <button
                type="button"
                className="profile-link ps-tap-44"
                disabled={busy}
                onClick={() => void save(true)}
              >
                清除已存密钥
              </button>
            )}
            <button
              type="button"
              className="profile-link ps-tap-44 ml-auto"
              disabled={busy}
              onClick={() => void clearCache()}
            >
              清理译文缓存
            </button>
          </div>

          {status}
        </div>
      </SettingsGroup>
    </div>
  );
}
