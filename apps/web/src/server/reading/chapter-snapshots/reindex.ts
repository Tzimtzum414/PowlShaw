import { readingChapterSemanticsSchema } from "@powlshaw/contracts";
import type { LibsqlClient } from "../../db/index.ts";
import {
  digest,
  readReadingChapterSnapshot,
  saveReadingSnapshotsInTransaction,
  type ReadingChapterSnapshot,
} from "./index.ts";

type Chapter = {
  id: string;
  chapterIndex: number;
  sanitizedHtml: string;
  snapshotJson: unknown;
};
type Merge = { prev: Chapter; target: Chapter; mergedHtml: string; paraOffset: number };

/** Reuse the admin operation's mapping. The outer chapter is one-based,
 * embedded destinations and backlinks are zero-based. Never redirect a
 * deleted target to the next chapter that happens to acquire its number. */
export async function reindexReadingSnapshots(
  tx: Pick<LibsqlClient, "execute">,
  rows: readonly Chapter[],
  indices: ReadonlyMap<number, number>,
  timestamp: string,
  merge?: Merge,
) {
  const updates = new Map<string, ReadingChapterSnapshot | null>();
  const snapshots = new Map<string, ReadingChapterSnapshot>();
  for (const row of rows) {
    if (row.snapshotJson == null) continue;
    const { snapshot } = readReadingChapterSnapshot(
      row.snapshotJson,
      row.chapterIndex,
      row.sanitizedHtml,
    );
    if (snapshot) snapshots.set(row.id, snapshot);
    else updates.set(row.id, null);
  }

  const previous = merge && snapshots.get(merge.prev.id);
  // Source order may have gaps for rejected conversions. DOM occurrences
  // count only surviving images and must not inherit those gaps.
  const mediaOffset = previous?.media.reduce((n, m) => Math.max(n, m.order + 1), 0) ?? 0;
  const imageOffset =
    previous?.semantics.imageOccurrences.reduce(
      (n, image) => Math.max(n, image.occurrence + 1),
      0,
    ) ?? 0;
  for (const row of rows) {
    const value = snapshots.get(row.id);
    if (!value) continue;
    const index = indices.get(row.chapterIndex);
    if (index === undefined) {
      updates.set(row.id, null);
      continue;
    }
    let changed = index !== row.chapterIndex;
    let invalid = false;
    // Removing a citing chapter must not discard the surviving original note.
    if (!merge) {
      for (const body of Object.values(value.semantics.annotationBodies)) {
        if (!body.backlinks?.some((link) => !indices.has(link.chapterIndex + 1))) continue;
        body.backlinks = body.backlinks.filter((link) => indices.has(link.chapterIndex + 1));
        changed = true;
      }
    }
    // Visit every destination, including nested index entries, candidates and
    // definition backlinks, without applying the remap twice to a shared id.
    const json = JSON.stringify(value.semantics, (_, item) => {
      if (!item || typeof item.chapterKey !== "string" || !Number.isInteger(item.chapterIndex))
        return item;
      const old = item.chapterIndex + 1;
      const next = indices.get(old);
      if (next === undefined) {
        invalid = true;
        return item;
      }
      if (old === next) return item;
      changed = true;
      const dest = { ...item, chapterIndex: next - 1 };
      if (item.chapterKey === "chapter-" + old) dest.chapterKey = "chapter-" + next;
      if (merge && old === merge.target.chapterIndex) {
        if (dest.paragraphIndex !== undefined) dest.paragraphIndex += merge.paraOffset;
        if (dest.startParagraphIndex !== undefined) dest.startParagraphIndex += merge.paraOffset;
        if (dest.endParagraphIndex !== undefined) dest.endParagraphIndex += merge.paraOffset;
        if (dest.occurrence !== undefined) dest.occurrence += imageOffset;
        if (dest.anchor?.occurrence !== undefined) {
          dest.anchor = { ...dest.anchor, occurrence: dest.anchor.occurrence + imageOffset };
        }
      }
      return dest;
    });
    if (invalid) {
      updates.set(row.id, null);
      continue;
    }
    if (changed) {
      value.chapterIndex = index;
      value.semantics = readingChapterSemanticsSchema.parse(JSON.parse(json));
      updates.set(row.id, value);
    }
  }

  if (merge) {
    const right = snapshots.get(merge.target.id);
    const stale = updates.get(merge.prev.id) === null || updates.get(merge.target.id) === null;
    updates.set(merge.target.id, null);
    // The missing half of a legacy merge cannot be inferred from sanitized HTML.
    // Keep the merged original text available and flag it for source re-import.
    if (
      !previous ||
      !right ||
      previous.sourceFormat !== right.sourceFormat ||
      stale ||
      previous.semantics.semanticGeneration !== right.semantics.semanticGeneration
    ) {
      updates.set(merge.prev.id, null);
    } else {
      const left = previous.semantics;
      const incoming = right.semantics;
      for (const ref of incoming.inlineRefs) {
        ref.paragraphIndex += merge.paraOffset;
        if (ref.anchor.type !== "text" && ref.anchor.occurrence !== undefined)
          ref.anchor.occurrence += imageOffset;
        left.inlineRefs.push(ref);
      }
      for (const image of incoming.imageOccurrences) {
        image.paragraphIndex += merge.paraOffset;
        image.occurrence += imageOffset;
        left.imageOccurrences.push(image);
      }
      for (const entry of incoming.indexEntries) {
        if (entry.paragraphIndex !== undefined) entry.paragraphIndex += merge.paraOffset;
        left.indexEntries.push(entry);
      }
      left.annotationBodies = { ...left.annotationBodies, ...incoming.annotationBodies };
      previous.media.push(...right.media.map((m) => ({ ...m, order: m.order + mediaOffset })));
      previous.htmlSha256 = digest(merge.mergedHtml);
      const parsed = readingChapterSemanticsSchema.safeParse(left);
      updates.set(merge.prev.id, parsed.success ? previous : null);
    }
  }
  await saveReadingSnapshotsInTransaction(tx, updates, timestamp);
}
