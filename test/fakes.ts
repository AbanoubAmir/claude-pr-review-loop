import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunBudget } from "../src/budget.js";
import type { ClaudeRunOptions, ClaudeRunner } from "../src/claude.js";
import { DEFAULT_RULES } from "../src/decide.js";
import type { PromptTemplate } from "../src/prompts.js";
import type { ReviewProvider } from "../src/providers/provider.js";
import type { ReviewLoopDeps } from "../src/review-loop.js";
import { StateStore } from "../src/state.js";
import type { CheckSummary, ClaudeResult, CommentThread, PullRequest } from "../src/types.js";
import { UsageLog } from "../src/usage-log.js";
import type { WorkspacePreparer } from "../src/workspace.js";

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pr-review-test-"));
}

export function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    provider: "fake",
    repository: "web-api",
    id: 101,
    title: "Add retry to payment client",
    description: "Retries transient failures.",
    author: "Dana Developer",
    isDraft: false,
    sourceRef: "refs/heads/feature/retry",
    targetRef: "refs/heads/main",
    headCommit: "aaaaaaaa11111111",
    iterationId: "3",
    url: "https://example.invalid/pr/101",
    providerData: {},
    ...overrides,
  };
}

/** In-memory code host. Records every comment posted. */
export class FakeProvider implements ReviewProvider {
  readonly name = "fake";
  prs: PullRequest[] = [];
  checks = new Map<number, CheckSummary>();
  threads = new Map<number, CommentThread[]>();
  created: { prId: number; content: string }[] = [];
  replies: { prId: number; threadId: string; parent: number; content: string }[] = [];
  failNextCreate = false;
  private nextThreadId = 1000;

  async listOpenPullRequests(repository: string) {
    return this.prs.filter((p) => p.repository === repository).map((p) => ({ ...p }));
  }
  async getChecks(pr: PullRequest) {
    return this.checks.get(pr.id) ?? { state: "passed" as const, details: ["Build: approved"] };
  }
  async listThreads(pr: PullRequest) {
    return this.threads.get(pr.id) ?? [];
  }
  async createThread(pr: PullRequest, content: string) {
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new Error("HTTP 503 from code host");
    }
    const id = String(this.nextThreadId++);
    this.created.push({ prId: pr.id, content });
    const list = this.threads.get(pr.id) ?? [];
    list.push({ id, comments: [{ id: 1, author: "Review Bot", content, publishedAt: "", isSystem: false }] });
    this.threads.set(pr.id, list);
    return id;
  }
  async replyToThread(pr: PullRequest, threadId: string, parent: number, content: string) {
    this.replies.push({ prId: pr.id, threadId, parent, content });
    const thread = (this.threads.get(pr.id) ?? []).find((t) => t.id === threadId);
    thread?.comments.push({ id: 99, author: "Review Bot", content, publishedAt: "", isSystem: false });
  }
}

export class FakeWorkspaces implements WorkspacePreparer {
  prepared = 0;
  cleaned = 0;
  async prepare() {
    this.prepared++;
    return {
      dir: tmpdir(),
      diff: "diff --git a/src/a.ts b/src/a.ts\n+const x = 1;\n",
      truncated: false,
      cleanup: async () => {
        this.cleaned++;
      },
    };
  }
}

export function okResult(costUsd = 0.25, text = "**Summary**: looks fine."): ClaudeResult {
  return {
    ok: true,
    text,
    usage: {
      model: "claude-opus-5-5",
      inputTokens: 10,
      outputTokens: 500,
      cacheReadTokens: 1000,
      cacheCreationTokens: 2000,
      costUsd,
      durationMs: 1000,
      numTurns: 2,
    },
  };
}

/** Scripted Claude: returns queued results (or a default) and records every call. */
export function fakeClaude(results: ClaudeResult[] = [], fallback: ClaudeResult = okResult()) {
  const calls: ClaudeRunOptions[] = [];
  const runner: ClaudeRunner = async (opts) => {
    calls.push(opts);
    return results.shift() ?? fallback;
  };
  return { runner, calls };
}

export const TEST_PROMPT: PromptTemplate = {
  name: "review",
  version: "9.9.9",
  body: "Review {{repository}} {{title}} {{author}} {{description}} {{sourceBranch}} {{targetBranch}} {{diffNote}} {{diff}}",
};

export function makeDeps(overrides: Partial<ReviewLoopDeps> & { dir?: string } = {}) {
  const dir = overrides.dir ?? tempDir();
  const provider = (overrides.provider as FakeProvider) ?? new FakeProvider();
  const claude = fakeClaude();
  const printed: string[] = [];
  const logs: string[] = [];
  const deps: ReviewLoopDeps = {
    provider,
    qualityGate: null,
    claude: claude.runner,
    workspaces: new FakeWorkspaces(),
    state: new StateStore(join(dir, "state")),
    usage: new UsageLog(join(dir, "logs")),
    budget: new RunBudget(5, 1),
    prompt: TEST_PROMPT,
    repositories: [{ name: "web-api", localClone: dir }],
    model: "claude-opus-5-5",
    rules: { ...DEFAULT_RULES },
    maxDiffChars: 100_000,
    timeoutMs: 60_000,
    runId: "run-1",
    log: (l) => logs.push(l),
    print: (t) => printed.push(t),
    ...overrides,
  };
  return { deps, provider, claude, printed, logs, dir };
}
