import { createContext } from "react";

type Draft = Readonly<{ initial: string; text: string; revision: number }>;
export type NoteEditsConfirmation = {
  accept: () => void;
  cancel: () => void;
};
type RequestConfirmation = (decision: NoteEditsConfirmation) => void;

export function noteEditKey(bookId: string, partition: string | undefined | null, markId: string) {
  return JSON.stringify([bookId, partition ?? null, markId]);
}

/** One instance per reader session. Row lifetimes only affect subscriptions. */
export function createNoteEdits(requestConfirmation?: RequestConfirmation) {
  const drafts = new Map<string, Draft>();
  const dirty = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  const saving = new Map<string, { discarded: boolean }>();
  let revision = 0;
  let pending: NoteEditsConfirmation | null = null;
  let host = requestConfirmation;

  function notify(key: string) {
    listeners.get(key)?.forEach((listener) => listener());
  }

  function write(key: string, initial: string, text: string) {
    drafts.set(key, Object.freeze({ initial, text, revision: ++revision }));
    if (text === initial) dirty.delete(key);
    else dirty.add(key);
    notify(key);
  }

  function discard(keys: readonly string[]) {
    for (const key of keys) {
      drafts.delete(key);
      dirty.delete(key);
      const operation = saving.get(key);
      if (operation) operation.discarded = true;
    }
    keys.forEach(notify);
  }

  function ask(approve: () => void) {
    if (!host || pending) return;
    const decision = {
      accept() {
        if (pending !== decision) return;
        pending = null;
        approve();
      },
      cancel() {
        if (pending === decision) pending = null;
      },
    };
    pending = decision;
    host(decision);
  }

  return {
    // A session host takes precedence over a transient drawer host.
    bindConfirmation(request: RequestConfirmation) {
      if (host) return;
      host = request;
      return () => {
        pending = null;
        host = undefined;
      };
    },
    subscribe(key: string, listener: () => void) {
      const group = listeners.get(key) ?? new Set<() => void>();
      listeners.set(key, group);
      group.add(listener);
      return () => {
        group.delete(listener);
        if (!group.size) listeners.delete(key);
      };
    },
    getSnapshot: (key: string) => drafts.get(key) ?? null,
    begin(key: string, initial: string) {
      if (!drafts.has(key)) write(key, initial, initial);
    },
    update(key: string, text: string) {
      const draft = drafts.get(key);
      if (draft && text !== draft.text) write(key, draft.initial, text);
    },
    async save(key: string, submitted: Draft, persist: (text: string) => Promise<unknown>) {
      if (saving.has(key) || drafts.get(key) !== submitted) return false;
      const text = submitted.text.trim();
      const operation = { discarded: false };
      saving.set(key, operation);
      try {
        await persist(text);
        // Discard/recreate must not let an earlier completion rebase the new draft.
        if (operation.discarded) return false;
        const current = drafts.get(key);
        if (current === submitted) discard([key]);
        else if (current) write(key, text, current.text);
        return true;
      } catch (error) {
        if (operation.discarded) return false;
        throw error;
      } finally {
        saving.delete(key);
      }
    },
    requestClose(proceed: () => void, valid: () => boolean = () => true): void {
      if (pending || !valid()) return;
      if (!dirty.size) {
        proceed();
        return;
      }
      const approved = new Map(Array.from(dirty, (key) => [key, drafts.get(key)!.revision]));
      ask(() => {
        if (!valid() || dirty.size !== approved.size) return;
        for (const [key, version] of approved) {
          if (!dirty.has(key) || drafts.get(key)?.revision !== version) return;
        }
        discard([...approved.keys()]);
        proceed();
      });
    },
    requestDiscardOne(key: string, proceed: () => void): void {
      if (pending) return;
      const draft = drafts.get(key);
      const done = () => {
        if (drafts.get(key) !== draft) return;
        if (draft) discard([key]);
        proceed();
      };
      if (dirty.has(key)) ask(done);
      else done();
    },
    clear() {
      pending = null;
      discard([...drafts.keys()]);
    },
  };
}

export type NoteEditsStore = ReturnType<typeof createNoteEdits>;
export const NoteEditsContext = createContext<NoteEditsStore | undefined>(undefined);
