import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GitWorkspaces, StalePushError } from "../src/workspace.js";
import { makePr, tempDir } from "./fakes.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

/** Builds an "origin" repo with main + a feature branch, and a clone of it. */
function setupRepos() {
  const origin = tempDir();
  git(origin, "init", "-q", "-b", "main");
  writeFileSync(join(origin, "app.ts"), "export const a = 1;\n");
  git(origin, "add", ".");
  git(origin, "commit", "-q", "-m", "init");
  git(origin, "checkout", "-q", "-b", "feature/x");
  writeFileSync(join(origin, "app.ts"), "export const a = 2;\n");
  git(origin, "commit", "-q", "-am", "change");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-q", "main");

  const clone = join(tempDir(), "clone");
  execFileSync("git", ["clone", "-q", origin, clone]);
  return { origin, clone, head };
}

describe("GitWorkspaces", () => {
  it("fetches the PR, diffs against the merge base and checks out the head commit", async () => {
    const { clone, head } = setupRepos();
    const pr = makePr({ sourceRef: "refs/heads/feature/x", targetRef: "refs/heads/main", headCommit: head });
    const ws = await new GitWorkspaces().prepare(pr, clone, 100_000);
    try {
      expect(ws.diff).toContain("-export const a = 1;");
      expect(ws.diff).toContain("+export const a = 2;");
      expect(ws.truncated).toBe(false);
      // trimEnd: git may check out CRLF on Windows (core.autocrlf).
      expect(readFileSync(join(ws.dir, "app.ts"), "utf8").trimEnd()).toBe("export const a = 2;");
    } finally {
      await ws.cleanup();
    }
    expect(existsSync(ws.dir)).toBe(false);
  });

  it("flags truncation instead of silently cutting the diff", async () => {
    const { clone, head } = setupRepos();
    const pr = makePr({ sourceRef: "refs/heads/feature/x", targetRef: "refs/heads/main", headCommit: head });
    const ws = await new GitWorkspaces().prepare(pr, clone, 20);
    await ws.cleanup();
    expect(ws.truncated).toBe(true);
    expect(ws.diff).toHaveLength(20);
  });

  it("reports a stale push when the branch moved since the host reported it", async () => {
    const { clone } = setupRepos();
    const pr = makePr({ sourceRef: "refs/heads/feature/x", targetRef: "refs/heads/main", headCommit: "0".repeat(40) });
    await expect(new GitWorkspaces().prepare(pr, clone, 1000)).rejects.toBeInstanceOf(StalePushError);
  });
});
