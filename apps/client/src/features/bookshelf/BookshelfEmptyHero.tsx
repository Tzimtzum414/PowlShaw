import { isTauriRuntime, nativePlatform } from "@/ports/client-port";

const SECONDARY_ACTION =
  "ps-focus-inset ps-ui-label inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent px-2";

export function BookshelfEmptyHero({
  onImport,
  onImportFolder,
  importing,
  onGoCoReading,
  onGoByosRestore,
}: Readonly<{
  onImport: () => void;
  onImportFolder?: () => void;
  importing: boolean;
  onGoCoReading: () => void;
  onGoByosRestore: () => void;
}>) {
  const canScanFolder =
    Boolean(onImportFolder) && ["desktop", "android"].includes(nativePlatform());
  return (
    <section className="mx-auto flex min-h-[calc(100dvh-176px)] max-w-[680px] flex-col items-center justify-center pb-16 pt-6 text-center">
      <div aria-hidden="true" className="mb-6 flex flex-col items-center gap-[4px]">
        <span className="h-px w-16 bg-[var(--border-control)]" />
        <span className="h-px w-8 bg-[color-mix(in_oklab,var(--accent-vermilion)_62%,var(--border-hair))]" />
      </div>
      <h2 className="ps-display-title m-0 text-[clamp(1.85rem,4.2vw,2.35rem)] leading-snug tracking-[0.06em] text-[var(--ink-primary)]">
        书架还是空的
      </h2>
      <p className="ps-marginalia m-0 mt-3 text-balance text-[14.5px] leading-relaxed text-[var(--ink-secondary)]">
        {isTauriRuntime()
          ? "支持 EPUB、TXT、MD、MOBI、AZW3、CBZ、ZIP"
          : "浏览器支持 TXT 和 Markdown"}
      </p>
      <button
        type="button"
        onClick={onImport}
        disabled={importing}
        className="ps-cta ps-cta--hero mt-8 disabled:cursor-wait"
      >
        导入本地电子书
      </button>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-x-7 gap-y-1">
        <button
          type="button"
          onClick={onGoCoReading}
          className={`${SECONDARY_ACTION} text-[13.5px] text-[var(--accent-vermilion-ink)] underline decoration-[var(--accent-vermilion)] decoration-[1px] underline-offset-[6px]`}
        >
          去共读室看看 <span aria-hidden="true">→</span>
        </button>
        {canScanFolder ? (
          <button
            type="button"
            disabled={importing}
            onClick={onImportFolder}
            className={`${SECONDARY_ACTION} text-[13.5px] text-[var(--ink-secondary)] underline decoration-[var(--border-control)] decoration-[1px] underline-offset-[6px]`}
          >
            扫描书库文件夹 <span aria-hidden="true">→</span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={onGoByosRestore}
          className={`${SECONDARY_ACTION} text-[13.5px] text-[var(--ink-secondary)] underline decoration-[var(--border-control)] decoration-[1px] underline-offset-[6px]`}
        >
          从云盘恢复 <span aria-hidden="true">→</span>
        </button>
      </div>
    </section>
  );
}
