import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunBudget } from "../src/budget.js";
import { marker, reviewKey } from "../src/idempotency.js";
import { runReviewPass } from "../src/review-loop.js";
import { StateStore } from "../src/state.js";
import { FakeProvider, fakeClaude, makeDeps, makePr, okResult } from "./fakes.js";

describe("runReviewPass", () => {
  it("reviews a push once, no matter how many times the loop runs", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    const { deps, claude } = makeDeps({ provider });

    const first = await runReviewPass(deps, { dryRun: false });
    const second = await runReviewPass({ ...deps, budget: new RunBudget(5, 1) }, { dryRun: false });

    expect(first).toMatchObject({ reviewed: 1, posted: 1 });
    expect(second).toMatchObject({ reviewed: 0, posted: 0, skipped: 1 });
    expect(claude.calls).toHaveLength(1);
    expect(provider.created).toHaveLength(1);
    expect(provider.created[0]!.content).toContain(marker(reviewKey(makePr())));
    expect(provider.created[0]!.content).toContain("prompt `review@9.9.9`");
  });

  it("is resumable: a fresh process reads the state file and does not repeat work", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    const { deps, dir } = makeDeps({ provider });
    await runReviewPass(deps, { dryRun: false });

    const restarted = fakeClaude();
    await runReviewPass(
      { ...deps, claude: restarted.runner, state: new StateStore(join(dir, "state")), budget: new RunBudget(5, 1) },
      { dryRun: false },
    );
    expect(restarted.calls).toHaveLength(0);
  });

  it("re-reviews only when a new push arrives", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    const { deps, claude } = makeDeps({ provider });
    await runReviewPass(deps, { dryRun: false });

    provider.prs = [makePr({ iterationId: "4", headCommit: "dddddddd44444444" })];
    await runReviewPass({ ...deps, budget: new RunBudget(5, 1) }, { dryRun: false });

    expect(claude.calls).toHaveLength(2);
    expect(provider.created).toHaveLength(2);
    expect(provider.created[1]!.content).toContain("push 4 (`dddddddd`)");
  });

  it("waits for running checks, then reviews once they pass", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    provider.checks.set(101, { state: "pending", details: ["Build: running"] });
    const { deps, claude } = makeDeps({ provider });

    expect(await runReviewPass(deps, { dryRun: false })).toMatchObject({ waited: 1, reviewed: 0 });
    expect(claude.calls).toHaveLength(0);

    provider.checks.set(101, { state: "passed", details: ["Build: approved"] });
    expect(await runReviewPass({ ...deps, budget: new RunBudget(5, 1) }, { dryRun: false })).toMatchObject({ reviewed: 1 });
  });

  it("stops the run at the cost cap and leaves the rest for the next run", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr({ id: 1 }), makePr({ id: 2 }), makePr({ id: 3 })];
    const claude = fakeClaude([], okResult(0.6));
    const { deps } = makeDeps({ provider, claude: claude.runner, budget: new RunBudget(1, 0.5) });

    const summary = await runReviewPass(deps, { dryRun: false });
    expect(summary).toMatchObject({ reviewed: 1, stoppedByBudget: true, capUsd: 1 });
    expect(summary.spentUsd).toBeCloseTo(0.6);
    expect(claude.calls).toHaveLength(1);
    expect(claude.calls[0]!.maxBudgetUsd).toBe(0.5);

    const next = await runReviewPass({ ...deps, budget: new RunBudget(1, 0.5) }, { dryRun: false });
    expect(next.reviewed).toBe(1);
    expect(provider.created.map((c) => c.prId)).toEqual([1, 2]);
  });

  it("does not double-post if a previous run posted but crashed before saving state", async () => {
    const provider = new FakeProvider();
    const pr = makePr();
    provider.prs = [pr];
    const key = reviewKey(pr);
    provider.threads.set(pr.id, [
      { id: "55", comments: [{ id: 1, author: "Review Bot", content: `old review\n${marker(key)}`, publishedAt: "", isSystem: false }] },
    ]);
    const { deps, dir } = makeDeps({ provider });
    const store = new StateStore(join(dir, "state"));
    const state = await store.load(pr);
    state.pending = { iterationId: "3", headCommit: pr.headCommit, key, body: "review body", createdAt: "", costUsd: 0.3, model: "m", promptVersion: "1" };
    await store.save(state);

    await runReviewPass(deps, { dryRun: false });
    expect(provider.created).toHaveLength(0);
    const saved = await store.load(pr);
    expect(saved.lastReviewed?.threadId).toBe("55");
    expect(saved.pending).toBeUndefined();
  });

  it("posts a stored review after a failed post without paying for a second model call", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    provider.failNextCreate = true;
    const { deps, claude } = makeDeps({ provider });

    const first = await runReviewPass(deps, { dryRun: false });
    expect(first.failed).toBe(1);
    expect(provider.created).toHaveLength(0);

    await runReviewPass({ ...deps, budget: new RunBudget(5, 1) }, { dryRun: false });
    expect(claude.calls).toHaveLength(1);
    expect(provider.created).toHaveLength(1);
  });

  it("counts failed model runs and gives up on that push after the limit", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    const failing = okResult(0.1);
    failing.ok = false;
    failing.errorDetail = "boom";
    const claude = fakeClaude([], failing);
    const { deps } = makeDeps({ provider, claude: claude.runner });

    for (let i = 0; i < 3; i++) await runReviewPass({ ...deps, budget: new RunBudget(5, 1) }, { dryRun: false });
    expect(claude.calls).toHaveLength(2);
    expect(provider.created).toHaveLength(0);
  });

  it("dry run prints the comment, posts nothing and writes no state", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    const { deps, printed, dir } = makeDeps({ provider });

    await runReviewPass(deps, { dryRun: true });
    expect(provider.created).toHaveLength(0);
    expect(printed.join("\n")).toContain("dry run: would post");
    expect(existsSync(new StateStore(join(dir, "state")).pathFor(makePr()))).toBe(false);

    const usage = readFileSync(join(dir, "logs", "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ dryRun: true, kind: "review", model: "claude-opus-5-5", costUsd: 0.25, outputTokens: 500 });
  });

  it("writes one usage line per model call and one summary line per run", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr({ id: 1 }), makePr({ id: 2, isDraft: true })];
    const { deps, dir } = makeDeps({ provider });
    await runReviewPass(deps, { dryRun: false });

    const usage = readFileSync(join(dir, "logs", "usage.jsonl"), "utf8").trim().split("\n");
    const runs = readFileSync(join(dir, "logs", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(usage).toHaveLength(1);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ reviewed: 1, skipped: 1, spentUsd: 0.25, stoppedByBudget: false });
  });

  it("cleans up the workspace even when the model fails", async () => {
    const provider = new FakeProvider();
    provider.prs = [makePr()];
    const { deps } = makeDeps({
      provider,
      claude: async () => {
        throw new Error("spawn failed");
      },
    });
    const summary = await runReviewPass(deps, { dryRun: false });
    expect(summary.failed).toBe(1);
    const ws = deps.workspaces as unknown as { prepared: number; cleaned: number };
    expect(ws.cleaned).toBe(ws.prepared);
  });
});
