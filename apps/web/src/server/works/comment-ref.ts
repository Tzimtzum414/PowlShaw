import { createHash } from "node:crypto";

/** Stable public fragment shared by the home feed and work threads (D48). */
export function publicCommentRef(commentId: string): string {
  const digest = createHash("sha256").update(`comment:${commentId}`).digest("hex");
  return `c-${digest.slice(0, 16)}`;
}
