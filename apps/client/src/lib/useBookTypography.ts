import { useEffect, useCallback, useMemo, useRef, useState, type RefObject } from "react";
import { mergeTypographyOverrides } from "@powlshaw/contracts";
import type { ClientPort } from "@/ports/client-port";
import type {
  BookTypographyOverride,
  BookTypographyPatch,
  ReaderTypographyPrefs,
} from "@/ports/types";
import { applyBookTypographyPatch } from "./bookTypography";
import { delayedSave, resolveTypography } from "./typography";

type Override = BookTypographyOverride | null;
type Session = {
  bookId: string;
  generation: number;
  confirmed: Override;
  pending: (BookTypographyPatch | null)[];
};

export const mergeTypography = resolveTypography;

function preview(session: Session) {
  return session.pending.reduce<Override>(applyBookTypographyPatch, session.confirmed);
}

export function useBookTypography(
  port: ClientPort,
  global: ReaderTypographyPrefs,
  generation: RefObject<number>,
  denied: RefObject<ReadonlySet<string>>,
  notify: (message: string, tone: "error") => void,
) {
  const current = useRef<Session | null>(null);
  const readSequence = useRef(0);
  const writes = useRef(new Map<string, Promise<void>>());
  const [state, setState] = useState<{
    session: Session;
    value: Override;
    error: string | null;
  } | null>(null);

  const [saver] = useState(delayedSave);
  useEffect(() => saver.listen(), [saver]);
  const batch = useRef<{ session: Session; patch: BookTypographyPatch } | null>(null);
  const clearBookTypography = useCallback(() => {
    saver.flush();
    ++readSequence.current;
    current.current = null;
    setState(null);
  }, [saver]);

  // Read alongside the chapters. Only the winning open request commits either result.
  const loadBookTypography = useCallback(
    async (bookId: string) => {
      saver.flush();
      const request = ++readSequence.current;
      const owner = generation.current;
      const pending = writes.current.get(bookId);
      if (pending) await pending;
      let value: Override = null;
      let error: string | null = null;
      const valid = () =>
        request === readSequence.current &&
        owner === generation.current &&
        !denied.current.has(bookId);
      if (valid()) {
        try {
          value = await port.getBookTypography(bookId);
        } catch {
          error = "未能读取本书排版";
        }
      }
      return () => {
        if (!valid()) return;
        const session: Session = { bookId, generation: owner, confirmed: value, pending: [] };
        current.current = session;
        setState({ session, value, error });
        if (error) notify(error, "error");
      };
    },
    [denied, generation, notify, port, saver],
  );

  const bookTypographyOverride = state?.value ?? null;
  const prefs = useMemo(
    () => mergeTypography(global, bookTypographyOverride),
    [global, bookTypographyOverride],
  );

  const session = state?.session;
  const patchBookTypography = useCallback(
    async (patch: BookTypographyPatch | null, onSaved?: () => void) => {
      if (!session || session !== current.current) return;
      const { bookId } = session;
      const valid = () => session.generation === generation.current && !denied.current.has(bookId);
      if (!valid()) return;
      const canBatch = !onSaved && !!patch?.typographyV2 && !patch.resetField && !patch.resetFields;
      const last = batch.current;
      if (canBatch && last?.session === session) {
        patch = {
          ...last.patch,
          ...patch,
          typographyV2: mergeTypographyOverrides(last.patch.typographyV2!, patch!.typographyV2!),
        };
        session.pending.pop();
      } else saver.flush();
      session.pending.push(patch);
      setState({ session, value: preview(session), error: null });

      // Rebase later edits on the last successful save, including after a failed reset.
      const write = async () => {
        if (!valid()) return;
        let error: string | null = null;
        try {
          session.confirmed = await port.patchBookTypography(bookId, patch);
        } catch {
          error = "未能保存本书排版，请重试";
        }
        session.pending.shift();
        if (current.current !== session || !valid()) return;
        setState({ session, value: preview(session), error });
        if (error) notify(error, "error");
        else if (!session.pending.length) onSaved?.();
      };
      const commit = async () => {
        batch.current = null;
        const previous = writes.current.get(bookId);
        const pending = previous ? previous.then(write, write) : write();
        writes.current.set(bookId, pending);
        try {
          await pending;
        } finally {
          if (writes.current.get(bookId) === pending) writes.current.delete(bookId);
        }
      };
      if (canBatch && patch) {
        batch.current = { session, patch };
        saver.schedule(() => void commit());
      } else await commit();
    },
    [denied, generation, saver, notify, port, session],
  );

  return {
    prefs,
    bookTypographyOverride,
    bookTypographyError: state?.error ?? null,
    patchBookTypography,
    loadBookTypography,
    clearBookTypography,
  };
}
