/** Provider-neutral view of a pull request at its latest push. */
export interface PullRequest {
  provider: string;
  repository: string;
  id: number;
  title: string;
  description: string;
  author: string;
  isDraft: boolean;
  sourceRef: string;
  targetRef: string;
  /** Head commit of the source branch for the latest push. */
  headCommit: string;
  /** Provider's id for the latest push (Azure DevOps "iteration"). Changes on every push. */
  iterationId: string;
  url: string;
  /** Provider-specific ids the provider needs later (never used by the loop). */
  providerData: Record<string, string>;
}

/** Combined state of the checks we wait for (build validation, status checks). */
export type CheckState = "pending" | "passed" | "failed" | "none";

export interface CheckSummary {
  state: CheckState;
  /** Human-readable detail for logs, e.g. "Build: running". */
  details: string[];
}

export type QualityGateState = "pending" | "passed" | "failed";

export interface QualityGateResult {
  state: QualityGateState;
  detail: string;
}

export interface ThreadComment {
  id: number;
  author: string;
  content: string;
  publishedAt: string;
  isSystem: boolean;
}

export interface CommentThread {
  id: string;
  comments: ThreadComment[];
  filePath?: string;
  line?: number;
}

export type Decision =
  | { action: "review"; reason: string }
  /** Not ready yet; look again on the next poll. */
  | { action: "wait"; reason: string }
  /** Nothing to do for this push. */
  | { action: "skip"; reason: string };

export interface ClaudeUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number;
  durationMs: number;
  numTurns: number;
}

export interface ClaudeResult {
  ok: boolean;
  text: string;
  /** Why the run failed, for the log only; never shown on the PR. */
  errorDetail?: string;
  usage: ClaudeUsage;
}
