// 层次：导入词典为主操作，已导入词典列表含启用开关、优先级排序与移除。
import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmDialog, useConfirmIntent } from "@/components/ConfirmDialog";
import { EmptyPlate, Icon, WarmSwitch } from "@/components/primitives";
import { getClientPort, nativePlatform } from "@/ports/client-port";
import type { DictionaryInfo } from "@/ports/types";
import { formatBytes, SettingsGroup, useProfileAction } from "./ProfileShared";

const FORMAT_LABELS: Record<DictionaryInfo["format"], string> = {
  stardict: "StarDict",
  mdict: "MDict",
  tsv: "TSV 词表",
  json: "JSON 词表",
};

export function DictionaryManagerPanel({
  onNotify,
}: Readonly<{
  onNotify: (message: string, tone?: "neutral" | "success" | "error") => void;
}>) {
  const port = getClientPort();
  const { run, status, busy } = useProfileAction();
  const confirm = useConfirmIntent<DictionaryInfo>();
  const [items, setItems] = useState<readonly DictionaryInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const saveChainRef = useRef(Promise.resolve());
  const saveVersionRef = useRef(0);

  const reload = useCallback(async () => {
    if (!port.listDictionaries) {
      setLoaded(true);
      return;
    }
    try {
      const list = await port.listDictionaries();
      setItems([...list].sort((a, b) => a.sortOrder - b.sortOrder));
    } catch {
      onNotify("未能读取词典列表。", "error");
    } finally {
      setLoaded(true);
    }
  }, [onNotify, port]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function importDict(mode: "file" | "folder") {
    if (!port.importDictionary) return;
    await run(
      "正在导入并建立词典索引…",
      (res) => {
        if (res && "cancelled" in res && res.cancelled) {
          return { state: "neutral", message: "" };
        }
        void reload();
        return { state: "success", message: "词典已导入，阅读划词时可直接查询。" };
      },
      "导入失败，请确认文件为完整的 StarDict、MDict（.mdx）或 TSV/JSON 词表。",
      () => port.importDictionary!(mode),
    );
  }

  async function saveOrder(next: readonly DictionaryInfo[]) {
    if (!port.configureDictionaries) return;
    const normalized = next.map((item, idx) => ({ ...item, sortOrder: idx }));
    const version = ++saveVersionRef.current;
    setItems(normalized);
    const payload = normalized.map((item) => ({
      id: item.id,
      enabled: item.enabled,
      sortOrder: item.sortOrder,
    }));
    saveChainRef.current = saveChainRef.current
      .then(async () => {
        const saved = await port.configureDictionaries!(payload);
        if (saveVersionRef.current === version) {
          setItems([...saved].sort((a, b) => a.sortOrder - b.sortOrder));
        }
      })
      .catch(async () => {
        if (saveVersionRef.current === version) {
          onNotify("未能保存词典排序。", "error");
          await reload();
        }
      });
    await saveChainRef.current;
  }

  async function move(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    const copy = [...items];
    const [picked] = copy.splice(index, 1);
    if (!picked) return;
    copy.splice(target, 0, picked);
    await saveOrder(copy);
  }

  function remove(item: DictionaryInfo) {
    if (!port.removeDictionary) return;
    confirm.request(item);
  }

  function executeRemove(item: DictionaryInfo) {
    if (!port.removeDictionary) return;
    void run(
      "正在移除词典…",
      () => {
        void reload();
        return { state: "success", message: `已移除「${item.name}」。` };
      },
      "移除词典失败，请重试。",
      () => port.removeDictionary!(item.id),
    );
  }

  return (
    <div className="profile-stack">
      <p className="profile-hint m-0">
        支持离线导入 StarDict（.ifo/.idx/.dict/.dict.dz 或压缩包）、MDict（.mdx/.mdd）与 TSV/JSON
        词表。未命中本地词典时仍可调用系统词典。
      </p>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="profile-button"
          data-tone="accent"
          disabled={busy || !port.importDictionary}
          onClick={() => void importDict("file")}
        >
          <Icon name="plus" size={15} />
          <span>导入词典文件</span>
        </button>
        {nativePlatform() !== "ios" && (
          <button
            type="button"
            className="profile-button"
            disabled={busy || !port.importDictionary}
            onClick={() => void importDict("folder")}
          >
            <span>导入词典文件夹</span>
          </button>
        )}
      </div>

      {status}

      <SettingsGroup title={`已导入词典（${items.length}）`}>
        {!loaded ? (
          <p className="profile-hint m-0" role="status">
            正在读取词典…
          </p>
        ) : items.length === 0 ? (
          <EmptyPlate
            title="还没有离线词典"
            description="导入后，阅读划词点「查词」即可在本地秒查多本词典。"
          />
        ) : (
          <div className="divide-y divide-[var(--border-hair)] border-y border-[var(--border-hair)]">
            {items.map((item, idx) => (
              <div key={item.id} className="flex flex-col gap-2 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-medium text-[var(--ink-primary)]">
                      {item.name}
                    </div>
                    <div className="profile-hint ps-tabular text-[12px]">
                      {FORMAT_LABELS[item.format] ?? item.format}
                      {" · "}
                      {item.entryCount.toLocaleString("zh-CN")} 词条
                      {" · "}
                      {formatBytes(item.byteSize)}
                    </div>
                  </div>
                  <WarmSwitch
                    label={<span className="sr-only">启用 {item.name}</span>}
                    checked={item.enabled}
                    disabled={busy}
                    onCheckedChange={(enabled) => {
                      const next = items.map((entry) =>
                        entry.id === item.id ? { ...entry, enabled } : entry,
                      );
                      void saveOrder(next);
                    }}
                  />
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    className="profile-link ps-tap-44"
                    disabled={busy || idx === 0}
                    onClick={() => void move(idx, -1)}
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    className="profile-link ps-tap-44"
                    disabled={busy || idx === items.length - 1}
                    onClick={() => void move(idx, 1)}
                  >
                    下移
                  </button>
                  <button
                    type="button"
                    className="profile-link ps-tap-44 ml-auto"
                    disabled={busy}
                    onClick={() => void remove(item)}
                  >
                    移除
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingsGroup>

      {confirm.pending && (
        <ConfirmDialog<"remove">
          key={confirm.pending.id}
          cancelLabel="取消"
          title="移除词典"
          message={`确定移除「${confirm.pending.value.name}」并删除本机词典索引吗？`}
          actions={[{ value: "remove", label: "移除", tone: "danger" }]}
          onChoose={() => {
            const picked = confirm.take(confirm.pending!.id);
            if (picked) executeRemove(picked);
          }}
          onDismiss={() => confirm.dismiss(confirm.pending?.id)}
        />
      )}
    </div>
  );
}
