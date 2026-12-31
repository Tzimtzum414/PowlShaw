// 层次：导入词典为主操作，已导入词典列表含启用开关、优先级排序与移除。
import { useCallback, useEffect, useRef, useState } from "react";
import { ConfirmDialog, useConfirmIntent } from "@/components/ConfirmDialog";
import { EmptyPlate, Icon, WarmSwitch } from "@/components/primitives";
import { getClientPort, nativePlatform } from "@/ports/client-port";
import type { DictionaryInfo, DictionaryLookupResponse } from "@/ports/types";
import { formatBytes, SettingsGroup, useProfileAction } from "./ProfileShared";

const FORMAT_LABELS: Record<DictionaryInfo["format"], string> = {
  stardict: "StarDict",
  mdict: "MDict",
  tsv: "TSV 词表",
  json: "JSON 词表",
};

const importErrors: Record<string, string> = {
  missing_idx: "缺少索引文件。请同时选择同名的 .idx 或 .idx.gz 文件。",
  missing_dict: "缺少释义文件。请同时选择同名的 .dict 或 .dict.dz 文件。",
  unsupported_encrypted_records: "无法读取加密词典，请使用未加密的版本。",
  unsupported_mdict_version: "无法读取此版本，请换用 MDict 1、2 或 3 的未加密词典。",
  empty_dictionary: "词典中没有可用的词条。",
  unsupported_dictionary: "未找到词典主文件。请选择 .ifo、.mdx、词表或包含完整词典的压缩包。",
  invalid_idx: "索引与释义文件不匹配，请检查这两个文件是否来自同一词典。",
  invalid_syn: "同义词文件不完整，请重新选择 .syn 文件。",
  invalid_mdict_checksum: "词典内容校验失败，请重新下载词典。",
  too_many_files: "文件超过 512 个，请选择范围更小的文件夹。",
  unsafe_archive: "压缩包内有不安全的路径，请检查文件来源。",
  dictionary_too_large: "文件过大，请选择较小的词典。",
  unknown_encoding: "无法识别词典编码，请改用 UTF-8 版本。",
  invalid_dictionary_files: "未能读取词典文件，请检查文件权限。",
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
  const [term, setTerm] = useState("");
  const [result, setResult] = useState<DictionaryLookupResponse | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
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
      setResult(null);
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
        if ("failure" in res) return { state: "error", message: res.failure };
        if (res && "cancelled" in res && res.cancelled) {
          return { state: "neutral", message: "" };
        }
        void reload();
        return { state: "success", message: "词典已导入，阅读划词时可直接查询。" };
      },
      "导入失败，请确认文件为完整的 StarDict、MDict（.mdx）或 TSV/JSON 词表。",
      () =>
        port.importDictionary!(mode).catch((e: unknown) => ({
          failure:
            importErrors[e instanceof Error ? e.message : String(e)] ??
            "导入失败，请检查词典文件是否完整。",
        })),
    );
  }

  async function saveOrder(next: readonly DictionaryInfo[]) {
    if (!port.configureDictionaries) return;
    setResult(null);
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
        使用手机时，请同时选择主文件和配套文件，也可导入整个文件夹或压缩包。支持
        StarDict（.ifo、.idx 或 .idx.gz、.dict 或 .dict.dz、.syn）、MDict（.mdx/.mdd）与 TSV/JSON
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

      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!term.trim() || !port.lookupDictionary) return;
          setResult(null);
          void run(
            "正在查词…",
            (res) => {
              setResult(res);
              return {
                state: "neutral",
                message: res.entries.length ? "" : "没有找到词条，请检查词典是否已启用。",
              };
            },
            "查词失败，请重试。",
            () => port.lookupDictionary!(term.trim()),
          );
        }}
      >
        <label className="profile-field flex-1">
          试查词条
          <input
            type="search"
            disabled={busy}
            value={term}
            onChange={(e) => {
              setResult(null);
              setTerm(e.target.value);
            }}
          />
        </label>
        <button
          type="submit"
          className="profile-button"
          disabled={!term.trim() || busy || !port.lookupDictionary}
        >
          查词
        </button>
      </form>
      {status}
      {result &&
        result.entries.map((entry) => (
          <article
            key={entry.dictionaryId}
            className="grid gap-1 border-b border-[var(--border-hair)] py-2"
          >
            <strong className="wrap-anywhere text-[var(--ink-primary)]">
              {entry.headword} · {entry.dictionaryName}
            </strong>
            <p className="ps-prose m-0 line-clamp-5 text-[14px] wrap-anywhere text-[var(--ink-primary)]">
              {entry.definitionText}
            </p>
          </article>
        ))}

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
              <div
                key={item.id}
                className="flex flex-col gap-2 py-3"
                draggable={!busy}
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/plain", item.id);
                  e.dataTransfer.effectAllowed = "move";
                  setDragging(item.id);
                }}
                onDragEnd={() => setDragging(null)}
                onDragOver={(e) => {
                  if (dragging) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const from = items.findIndex((p) => p.id === dragging);
                  setDragging(null);
                  if (from < 0 || from === idx || busy) return;
                  const ordered = [...items];
                  const [moved] = ordered.splice(from, 1);
                  if (moved) {
                    ordered.splice(idx, 0, moved);
                    void saveOrder(ordered);
                  }
                }}
              >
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
