import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PullRequest } from "./types.js";

export interface PrState {
  provider: string;
  repository: string;
  prId: number;
  lastReviewed?: {
    iterationId: string;
    headCommit: string;
    key: string;
    threadId: string;
    postedAt: string;
    costUsd: number;
    model: string;
    promptVersion: string;
  };
  /**
   * A review that was generated but not yet posted (e.g. the post failed).
   * The next run posts it without paying for a second model call.
   */
  pending?: {
    iterationId: string;
    headCommit: string;
    key: string;
    body: string;
    createdAt: string;
    costUsd: number;
    model: string;
    promptVersion: string;
  };
  /** Failed review attempts per push, so a broken push is not retried forever. */
  failedAttempts: Record<string, number>;
  mentions: { handled: string[] };
  updatedAt?: string;
}

/** One small JSON file per pull request: easy to inspect, delete or back up. */
export class StateStore {
  constructor(private readonly dir: string) {}

  pathFor(pr: Pick<PullRequest, "provider" | "repository" | "id">): string {
    const repo = pr.repository.replace(/[^A-Za-z0-9._-]/g, "_");
    return join(this.dir, pr.provider, repo, `${pr.id}.json`);
  }

  async load(pr: PullRequest): Promise<PrState> {
    try {
      const parsed = JSON.parse(await readFile(this.pathFor(pr), "utf8")) as PrState;
      parsed.failedAttempts ??= {};
      parsed.mentions ??= { handled: [] };
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return { provider: pr.provider, repository: pr.repository, prId: pr.id, failedAttempts: {}, mentions: { handled: [] } };
    }
  }

  /** Atomic write: a crash mid-save leaves the previous state intact. */
  async save(state: PrState): Promise<void> {
    const path = this.pathFor({ provider: state.provider, repository: state.repository, id: state.prId });
    await mkdir(dirname(path), { recursive: true });
    state.updatedAt = new Date().toISOString();
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    await rename(tmp, path);
  }
}
