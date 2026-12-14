import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PullRequest } from "./types.js";

const exec = promisify(execFile);

export interface Workspace {
  /** Directory with the PR's head commit checked out (read-only use). */
  dir: string;
  diff: string;
  truncated: boolean;
  cleanup(): Promise<void>;
}

export interface WorkspacePreparer {
  prepare(pr: PullRequest, localClone: string, maxDiffChars: number): Promise<Workspace>;
}

/** The PR moved on while we were preparing; try again next poll. */
export class StalePushError extends Error {}

/**
 * Uses an existing local clone: fetches the PR's branches, computes the diff
 * against the merge base, and adds a temporary detached worktree at the head
 * commit so the model can read surrounding code. Code never leaves the machine
 * except inside the prompt sent to the model provider.
 */
export class GitWorkspaces implements WorkspacePreparer {
  async prepare(pr: PullRequest, localClone: string, maxDiffChars: number): Promise<Workspace> {
    const git = (...args: string[]) => exec("git", ["-C", localClone, ...args], { maxBuffer: 64 * 1024 * 1024 });
    const ns = `refs/pr-review/${pr.id}`;
    await git("fetch", "--no-tags", "--quiet", "origin", `+${pr.sourceRef}:${ns}/source`, `+${pr.targetRef}:${ns}/target`);

    const { stdout: head } = await git("rev-parse", `${ns}/source`);
    if (head.trim() !== pr.headCommit) throw new StalePushError(`branch moved to ${head.trim().slice(0, 8)}`);

    const { stdout: fullDiff } = await git("diff", "--no-color", "--find-renames", `${ns}/target...${pr.headCommit}`);
    const truncated = fullDiff.length > maxDiffChars;
    const diff = truncated ? fullDiff.slice(0, maxDiffChars) : fullDiff;

    const dir = await mkdtemp(join(tmpdir(), "pr-review-"));
    await git("worktree", "add", "--detach", "--force", dir, pr.headCommit);
    return {
      dir,
      diff,
      truncated,
      cleanup: async () => {
        await git("worktree", "remove", "--force", dir).catch(() => undefined);
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}
