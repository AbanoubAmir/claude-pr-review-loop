import type { CheckSummary, CommentThread, PullRequest } from "../types.js";

/**
 * Everything the loop needs from a code host. Azure DevOps is implemented in
 * azure-devops.ts; a GitHub provider would map pull requests, check runs and
 * review comments onto the same shapes.
 */
export interface ReviewProvider {
  readonly name: string;
  listOpenPullRequests(repository: string): Promise<PullRequest[]>;
  /** State of the CI checks the review should wait for. */
  getChecks(pr: PullRequest): Promise<CheckSummary>;
  listThreads(pr: PullRequest): Promise<CommentThread[]>;
  /** Starts a new top-level comment thread. Returns the new thread id. */
  createThread(pr: PullRequest, content: string): Promise<string>;
  /** Adds a reply to an existing thread. */
  replyToThread(pr: PullRequest, threadId: string, parentCommentId: number, content: string): Promise<void>;
}
