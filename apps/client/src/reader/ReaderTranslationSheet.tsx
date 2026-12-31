import { useEffect, useState } from "react";
import type { TranslationModeHandler, TranslationSheetControls } from "./useBookTranslation";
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
  readonly onModeChange: TranslationModeHandler;
  readonly controls?: TranslationSheetControls;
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
  controls = onModeChange.controls,
  onTargetLangChange,
  onOpenSettings,
  onClose,
}: ReaderTranslationSheetProps) {
  useBackHandler(open, onClose);
  const reload = controls?.reloadSettings;
  const [clearing, setClearing] = useState(false);
  const [prompt, setPrompt] = useState(false);
  useEffect(() => {
    if (open) {
      setPrompt(false);
      void reload?.();
    }
  }, [open, reload]);
  const progress = controls?.progress;
  function openSettings() {
    if (!onOpenSettings) {
      setPrompt(true);
      return;
    }
    onClose();
    onOpenSettings();
  }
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
              onClick={() =>
                !isConfigured && value !== "off" ? openSettings() : onModeChange(value)
              }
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
            {providerName}
            {controls?.providerModel ? " · " + controls.providerModel : ""}
            <br />
            {isCoReading
              ? "正文直接发往你自行配置的接口，不经过破晓服务器。"
              : "译文保存在本机，翻页时优先读取已保存的译文。"}
          </p>
        ) : (
          <div className="rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] p-3">
            <p className="ps-ui-label m-0 text-[13px] text-[var(--ink-primary)]">
              尚未配置翻译接口
            </p>
            <p className="ps-ui-label mt-1 mb-0 text-[12px] text-[var(--ink-secondary)]">
              请在「我的」中打开翻译设置，添加并启用接口。
            </p>
          </div>
        )}

        {prompt && (
          <p role="alert" className="profile-hint">
            请先在「我的」中设置翻译接口。
          </p>
        )}
        {progress && progress.total > 0 && (
          <div role="status" className="ps-ui-label text-[13px] text-[var(--ink-primary)]">
            已翻译 {progress.done} / {progress.total} 段
            {progress.failed > 0 && (
              <p>
                {progress.failed} 段失败。{progress.error}
              </p>
            )}
          </div>
        )}
        {controls && (
          <button
            type="button"
            className="ps-action-btn min-h-[44px] w-full"
            disabled={clearing}
            onClick={async () => {
              setClearing(true);
              try {
                await controls.clearBookCache();
              } finally {
                setClearing(false);
              }
            }}
          >
            {clearing ? "正在清理…" : "清理本书译文并切回原文"}
          </button>
        )}
        {onOpenSettings && (
          <button
            type="button"
            className="ps-action-btn min-h-[44px] w-full"
            onClick={openSettings}
          >
            {isConfigured ? "管理翻译接口" : "前往配置翻译接口"}
          </button>
        )}
      </div>
    </WarmDrawer>
  );
}
