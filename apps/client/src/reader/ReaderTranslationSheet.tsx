import { WarmDrawer } from "@/components/primitives";
import { useBackHandler } from "@/ports/client-port";
import type { TranslationDisplayMode } from "@/ports/types";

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

const MODES: readonly (readonly [TranslationDisplayMode, string])[] = [
  ["off", "原文"],
  ["bilingual", "双语"],
  ["translation_only", "仅译文"],
];

export interface ReaderTranslationSheetProps {
  readonly open: boolean;
  readonly mode: TranslationDisplayMode;
  readonly targetLang: string;
  readonly isConfigured: boolean;
  readonly providerName: string | null;
  readonly isCoReading: boolean;
  readonly onModeChange: (mode: TranslationDisplayMode) => void;
  readonly onTargetLangChange: (lang: string) => void;
  readonly onOpenSettings?: (() => void) | undefined;
  readonly onClose: () => void;
}

export function ReaderTranslationSheet({
  open,
  mode,
  targetLang,
  isConfigured,
  providerName,
  isCoReading,
  onModeChange,
  onTargetLangChange,
  onOpenSettings,
  onClose,
}: ReaderTranslationSheetProps) {
  useBackHandler(open, onClose);
  return (
    <WarmDrawer
      open={open}
      onClose={onClose}
      title="沉浸式翻译"
      mobileHeight="compact"
      maxHeightClass="max-h-[64dvh]"
    >
      <div className="flex flex-col gap-4 pb-2">
        <div
          role="group"
          aria-label="译文显示方式"
          className="grid grid-cols-3 gap-1 rounded-[var(--ps-radius-control)] bg-[var(--bg-whisper)] p-1"
        >
          {MODES.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="ps-choice"
              data-local="true"
              aria-pressed={mode === value}
              disabled={!isConfigured && value !== "off"}
              onClick={() => onModeChange(value)}
            >
              {label}
            </button>
          ))}
        </div>

        <label className="flex items-center justify-between gap-3">
          <span className="ps-ui-label text-[13.5px] text-[var(--ink-primary)]">目标语言</span>
          <select
            className="ps-ui-label min-h-[44px] rounded-[var(--ps-radius-control)] border border-[var(--border-control)] bg-[var(--bg-page)] px-3 text-[13px] text-[var(--ink-primary)]"
            value={targetLang}
            onChange={(e) => onTargetLangChange(e.currentTarget.value)}
          >
            {TARGET_LANGS.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>

        {isConfigured ? (
          <p className="ps-ui-label m-0 text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
            当前接口：{providerName}。
            {isCoReading
              ? "正文直接发往你自行配置的接口，不经过破晓服务器。"
              : "翻译结果会自动缓存在本机，翻页不会消耗重复额度。"}
          </p>
        ) : (
          <div className="rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] p-3">
            <p className="ps-ui-label m-0 text-[13px] text-[var(--ink-primary)]">
              尚未配置翻译接口
            </p>
            <p className="ps-ui-label mt-1 mb-0 text-[12px] text-[var(--ink-secondary)]">
              在「我的 → 沉浸式翻译接口」导入 OpenAI 兼容或 DeepL 密钥后即可启用。
            </p>
          </div>
        )}

        {onOpenSettings && (
          <button
            type="button"
            className="ps-action-btn min-h-[44px] w-full"
            onClick={() => {
              onClose();
              onOpenSettings();
            }}
          >
            {isConfigured ? "管理翻译接口" : "前往配置翻译接口"}
          </button>
        )}
      </div>
    </WarmDrawer>
  );
}
