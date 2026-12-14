import type { RunBudget } from "./budget.js";
import type { ClaudeRunner } from "./claude.js";
import type { RepositoryConfig } from "./config.js";
import { decideReview, type DecisionRules } from "./decide.js";
import { findPostedThread, marker, reviewKey } from "./idempotency.js";
import { renderPrompt, type PromptTemplate } from "./prompts.js";
import type { ReviewProvider } from "./providers/provider.js";
import type { QualityGate } from "./quality-gate/sonarqube.js";
import type { PrState, StateStore } from "./state.js";
import type { PullRequest, QualityGateResult } from "./types.js";
import type { RunSummary, UsageLog } from "./usage-log.js";
import { StalePushError, type WorkspacePreparer } from "./workspace.js";

export interface ReviewLoopDeps {
  provider: ReviewProvider;
  qualityGate: QualityGate | null;
  claude: ClaudeRunner;
  workspaces: WorkspacePreparer;
  state: StateStore;
  usage: UsageLog;
  budget: RunBudget;
  prompt: PromptTemplate;
  repositories: RepositoryConfig[];
  model: string;
  rules: DecisionRules;
  maxDiffChars: number;
  timeoutMs: number;
  claudePath?: string;
  runId: string;
  log: (line: string) => void;
  /** Where dry-run output goes (stdout by default). */
  print: (text: string) => void;
}

/**
 * One pass over all configured repositories. Safe to run repeatedly: every
 * decision is re-derived from the code host plus the per-PR state files.
 */
export async function runReviewPass(deps: ReviewLoopDeps, opts: { dryRun: boolean }): Promise<RunSummary> {
  const summary: RunSummary = {
    runId: deps.runId,
    kind: "review",
    startedAt: new Date().toISOString(),
    finishedAt: "",
    dryRun: opts.dryRun,
    reviewed: 0,
    posted: 0,
    waited: 0,
    skipped: 0,
    failed: 0,
    spentUsd: 0,
    capUsd: deps.budget.capUsd,
    stoppedByBudget: false,
  };

  outer: for (const repo of deps.repositories) {
    let prs: PullRequest[];
    try {
      prs = await deps.provider.listOpenPullRequests(repo.name);
    } catch (err) {
      deps.log(`[${repo.name}] could not list pull requests: ${(err as Error).message}`);
      summary.failed++;
      continue;
    }

    for (const pr of prs) {
      const tag = `[${repo.name} #${pr.id} push ${pr.iterationId}]`;
      try {
        const outcome = await reviewOne(deps, repo, pr, tag, opts.dryRun, summary);
        if (outcome === "budget") {
          summary.stoppedByBudget = true;
          deps.log(
            `cost cap reached: spent $${deps.budget.spentUsd.toFixed(2)} of $${deps.budget.capUsd.toFixed(2)}; ` +
              `stopping this run (remaining PRs are picked up next run)`,
          );
          break outer;
        }
        summary[outcome]++;
      } catch (err) {
        summary.failed++;
        deps.log(`${tag} error: ${(err as Error).message}`);
      }
    }
  }

  summary.spentUsd = Number(deps.budget.spentUsd.toFixed(6));
  summary.finishedAt = new Date().toISOString();
  await deps.usage.appendRun(summary);
  return summary;
}

type Outcome = "posted" | "waited" | "skipped" | "failed" | "budget";

async function reviewOne(
  deps: ReviewLoopDeps,
  repo: RepositoryConfig,
  pr: PullRequest,
  tag: string,
  dryRun: boolean,
  summary: RunSummary,
): Promise<Outcome> {
  const key = reviewKey(pr);
  const state = await deps.state.load(pr);
  // Dry runs never change state, so a later real run behaves as if they never happened.
  const save = (s: PrState) => (dryRun ? Promise.resolve() : deps.state.save(s));

  // A review we already paid for but failed to post: post it, don't regenerate.
  if (state.pending?.key === key) {
    deps.log(`${tag} posting review generated earlier`);
    await post(deps, pr, state, key, state.pending.body, dryRun, save, tag);
    return "posted";
  }

  const checks = await deps.provider.getChecks(pr);
  let gate: QualityGateResult | null = null;
  if (deps.rules.requireQualityGate && deps.qualityGate && checks.state !== "pending") {
    gate = await deps.qualityGate.check(repo.qualityGateProjectKey ?? repo.name, pr.id);
  }
  const decision = decideReview(pr, checks, gate, state, deps.rules);
  if (decision.action !== "review") {
    deps.log(`${tag} ${decision.action}: ${decision.reason}`);
    return decision.action === "wait" ? "waited" : "skipped";
  }

  if (!deps.budget.canStartReview()) return "budget";
  deps.log(`${tag} review: ${decision.reason}`);

  let workspace;
  try {
    workspace = await deps.workspaces.prepare(pr, repo.localClone, deps.maxDiffChars);
  } catch (err) {
    if (err instanceof StalePushError) {
      deps.log(`${tag} wait: ${err.message}`);
      return "waited";
    }
    throw err;
  }

  try {
    const prompt = renderPrompt(deps.prompt, {
      repository: pr.repository,
      title: pr.title,
      author: pr.author,
      description: pr.description || "(no description)",
      sourceBranch: pr.sourceRef.replace(/^refs\/heads\//, ""),
      targetBranch: pr.targetRef.replace(/^refs\/heads\//, ""),
      diffNote: workspace.truncated
        ? `The diff was cut to its first ${deps.maxDiffChars} characters. Say so in the review and only judge what you can see.`
        : "The diff is complete.",
      diff: workspace.diff,
    });
    const result = await deps.claude({
      prompt,
      model: deps.model,
      cwd: workspace.dir,
      maxBudgetUsd: deps.budget.nextReviewCapUsd(),
      timeoutMs: deps.timeoutMs,
      claudePath: deps.claudePath,
    });
    deps.budget.record(result.usage.costUsd);
    await deps.usage.append({
      ts: new Date().toISOString(),
      runId: deps.runId,
      kind: "review",
      repository: pr.repository,
      prId: pr.id,
      iterationId: pr.iterationId,
      ok: result.ok,
      dryRun,
      ...result.usage,
    });
    deps.log(
      `${tag} model ${result.usage.model}: ${result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheCreationTokens} in / ` +
        `${result.usage.outputTokens} out tokens, $${result.usage.costUsd.toFixed(4)}`,
    );

    if (result.ok) summary.reviewed++;
    if (!result.ok) {
      state.failedAttempts[pr.iterationId] = (state.failedAttempts[pr.iterationId] ?? 0) + 1;
      await save(state);
      deps.log(`${tag} review failed (attempt ${state.failedAttempts[pr.iterationId]}): ${result.errorDetail}`);
      return "failed";
    }

    const body = formatReviewComment(result.text, {
      model: result.usage.model,
      promptVersion: `${deps.prompt.name}@${deps.prompt.version}`,
      iterationId: pr.iterationId,
      headCommit: pr.headCommit,
      key,
    });
    state.pending = {
      iterationId: pr.iterationId,
      headCommit: pr.headCommit,
      key,
      body,
      createdAt: new Date().toISOString(),
      costUsd: result.usage.costUsd,
      model: result.usage.model,
      promptVersion: deps.prompt.version,
    };
    await save(state);
    await post(deps, pr, state, key, body, dryRun, save, tag);
    return "posted";
  } finally {
    await workspace.cleanup();
  }
}

async function post(
  deps: ReviewLoopDeps,
  pr: PullRequest,
  state: PrState,
  key: string,
  body: string,
  dryRun: boolean,
  save: (s: PrState) => Promise<void>,
  tag: string,
): Promise<void> {
  const pending = state.pending!;
  if (dryRun) {
    deps.print(`\n----- dry run: would post on ${pr.url} -----\n${body}\n----- end -----\n`);
    return;
  }
  // The marker check makes retries safe even if we crashed after posting but before saving state.
  const existing = findPostedThread(await deps.provider.listThreads(pr), key);
  const threadId = existing ?? (await deps.provider.createThread(pr, body));
  deps.log(existing ? `${tag} already posted (thread ${existing}); not posting again` : `${tag} posted thread ${threadId}`);
  state.lastReviewed = {
    iterationId: pending.iterationId,
    headCommit: pending.headCommit,
    key,
    threadId,
    postedAt: new Date().toISOString(),
    costUsd: pending.costUsd,
    model: pending.model,
    promptVersion: pending.promptVersion,
  };
  delete state.pending;
  await save(state);
}

export function formatReviewComment(
  review: string,
  meta: { model: string; promptVersion: string; iterationId: string; headCommit: string; key: string },
): string {
  return [
    review.trim(),
    "",
    "---",
    `<sub>Automated review by claude-pr-review-loop. Model \`${meta.model}\`, prompt \`${meta.promptVersion}\`, ` +
      `push ${meta.iterationId} (\`${meta.headCommit.slice(0, 8)}\`). A human reviewer still decides.</sub>`,
    "",
    marker(meta.key),
  ].join("\n");
}
