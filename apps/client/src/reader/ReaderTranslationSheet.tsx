import { useEffect, useState } from "react";
import type { ParagraphTranslationState, TranslationSheetControls } from "./useBookTranslation";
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
  readonly controls: TranslationSheetControls;
  readonly selection?:
    { original: string; result: ParagraphTranslationState | null; retry: () => void } | undefined;
  readonly onTargetLangChange: (lang: string) => void;
  readonly onOpenSettings: () => void;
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
  controls,
  selection,
  onTargetLangChange,
  onOpenSettings,
  onClose,
}: ReaderTranslationSheetProps) {
  useBackHandler(open, onClose);
  const reload = controls.reloadSettings;
  const [clearing, setClearing] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => {
    if (open) void reload();
  }, [open, reload]);
  const { progress } = controls;
  const result = selection?.result;
  useEffect(() => setCopyStatus(""), [result, open]);
  return (
    <WarmDrawer
      open={open}
      onClose={onClose}
      title={selection ? "划词翻译" : "沉浸式翻译"}
      mobileHeight="compact"
      maxHeightClass="max-h-[64dvh]"
    >
      <div className="flex flex-col gap-4 pb-2">
        {selection ? (
          <div className="flex flex-col gap-3 text-[var(--ink-primary)]">
            <p className="m-0 text-[14px] whitespace-pre-wrap wrap-anywhere text-[var(--ink-secondary)]">
              {selection.original}
            </p>
            {isConfigured && (
              <div className="border-t border-[var(--border-hair)] pt-3">
                {result?.text && (
                  <p className="m-0 text-[16px] leading-relaxed whitespace-pre-wrap wrap-anywhere">
                    {result.text}
                  </p>
                )}
                {result?.error ? (
                  <div role="alert">
                    {result.error}
                    <button
                      className="reader-action min-h-[44px] px-3"
                      type="button"
                      onClick={selection.retry}
                    >
                      重试
                    </button>
                  </div>
                ) : !result || result.loading ? (
                  <p role="status">正在翻译…</p>
                ) : (
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      className="reader-action min-h-[44px]"
                      disabled={!result.text}
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(result.text);
                          setCopyStatus("已复制");
                        } catch {
                          setCopyStatus("复制失败，请重试");
                        }
                      }}
                    >
                      复制译文
                    </button>
                    <span role="status" className="ps-ui-label text-[13px]">
                      {copyStatus}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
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
                  !isConfigured && value !== "off" ? onOpenSettings() : onModeChange(value)
                }
              >
                {label}
              </button>
            ))}
          </div>
        )}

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
            {controls.providerModel ? " · " + controls.providerModel : ""}
            <br />
            {isCoReading || selection
              ? "正文直接发往你自行配置的接口，不经过破晓服务器。"
              : "译文保存在本机，翻页时优先读取已保存的译文。"}
          </p>
        ) : (
          <div className="rounded-[var(--ps-radius-control)] border border-[var(--border-hair)] bg-[var(--bg-whisper)] p-3">
            <p className="ps-ui-label m-0 text-[13px] text-[var(--ink-primary)]">
              尚未配置翻译接口
            </p>
            <p className="ps-ui-label mt-1 mb-0 text-[12px] text-[var(--ink-secondary)]">
              请点击下方按钮，添加并启用翻译接口。
            </p>
          </div>
        )}

        {!selection && progress.total > 0 && (
          <div role="status" className="ps-ui-label text-[13px] text-[var(--ink-primary)]">
            已翻译 {progress.done} / {progress.total} 段
            {progress.failed > 0 && (
              <p>
                {progress.failed} 段失败。{progress.error}
              </p>
            )}
          </div>
        )}
        {!selection && (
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
        <button
          type="button"
          className="ps-action-btn min-h-[44px] w-full"
          onClick={onOpenSettings}
        >
          {isConfigured ? "管理翻译接口" : "前往配置翻译接口"}
        </button>
      </div>
    </WarmDrawer>
  );
}
