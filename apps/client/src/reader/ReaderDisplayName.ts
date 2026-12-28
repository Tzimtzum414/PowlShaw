import { createContext } from "react";
import { excerptDisplayName } from "@powlshaw/reader-core";
import type { UserSession } from "../ports/types";

export const ReaderDisplayName = createContext("");

export function publicReaderName(session?: UserSession | null) {
  if (!session?.authenticated) return "";
  const name = excerptDisplayName(session.displayName);
  // Native sessions may fall back to a login name when no nickname exists.
  return [session.username, session.userId, session.accountScope].some(
    (value) => value?.trim().toLowerCase() === name.toLowerCase(),
  )
    ? ""
    : name;
}
