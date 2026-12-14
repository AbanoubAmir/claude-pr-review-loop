import { createHash } from "node:crypto";
import type { CommentThread, PullRequest } from "./types.js";

const MARKER_PREFIX = "pr-review-loop:";

/** One key per pull request push. Retrying the same push produces the same key. */
export function reviewKey(pr: PullRequest): string {
  return hash([pr.provider, pr.repository, pr.id, pr.iterationId, pr.headCommit]);
}

/** One key per @mention comment we reply to. */
export function mentionKey(pr: PullRequest, threadId: string, commentId: number): string {
  return hash([pr.provider, pr.repository, pr.id, "mention", threadId, commentId]);
}

/** Invisible marker appended to every comment we post (markdown renderers hide HTML comments). */
export function marker(key: string): string {
  return `<!-- ${MARKER_PREFIX}${key} -->`;
}

/** Returns the id of a thread that already contains our marker for this key, if any. */
export function findPostedThread(threads: CommentThread[], key: string): string | undefined {
  const needle = marker(key);
  return threads.find((t) => t.comments.some((c) => c.content.includes(needle)))?.id;
}

function hash(parts: (string | number)[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 20);
}
