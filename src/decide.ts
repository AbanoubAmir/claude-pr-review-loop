import type { PrState } from "./state.js";
import type { CheckSummary, Decision, PullRequest, QualityGateResult } from "./types.js";

export interface DecisionRules {
  reviewDrafts: boolean;
  /** If false (default), a push whose checks failed is skipped until the next push. */
  reviewWhenChecksFail: boolean;
  /** Case-insensitive regex; matching titles are never reviewed, e.g. "\\[(wip|skip review)\\]". */
  skipTitlePattern?: string;
  /** Stop retrying a push after this many failed review attempts. */
  maxAttemptsPerIteration: number;
  /** Wait for the quality gate (e.g. SonarQube) and skip if it fails. */
  requireQualityGate: boolean;
}

export const DEFAULT_RULES: DecisionRules = {
  reviewDrafts: false,
  reviewWhenChecksFail: false,
  skipTitlePattern: "\\[(wip|skip[ -]review|no[ -]review)\\]",
  maxAttemptsPerIteration: 2,
  requireQualityGate: false,
};

/**
 * Pure decision: should this pull request be reviewed right now?
 * Order matters: cheap, final reasons first; then "already done"; then the
 * gates that make us wait for a stable, green build before spending tokens.
 */
export function decideReview(
  pr: PullRequest,
  checks: CheckSummary,
  qualityGate: QualityGateResult | null,
  state: PrState | undefined,
  rules: DecisionRules,
): Decision {
  if (pr.isDraft && !rules.reviewDrafts) return { action: "skip", reason: "draft pull request" };

  if (rules.skipTitlePattern && new RegExp(rules.skipTitlePattern, "i").test(pr.title)) {
    return { action: "skip", reason: "title opts out of review" };
  }

  if (!pr.headCommit) return { action: "wait", reason: "no commit information yet" };

  const last = state?.lastReviewed;
  if (last && last.iterationId === pr.iterationId && last.headCommit === pr.headCommit) {
    return { action: "skip", reason: `already reviewed push ${pr.iterationId}` };
  }

  const attempts = state?.failedAttempts[pr.iterationId] ?? 0;
  if (attempts >= rules.maxAttemptsPerIteration) {
    return { action: "skip", reason: `gave up on push ${pr.iterationId} after ${attempts} failed attempts` };
  }

  if (checks.state === "pending") return { action: "wait", reason: `checks still running (${checks.details.join(", ")})` };
  if (checks.state === "failed" && !rules.reviewWhenChecksFail) {
    return { action: "skip", reason: "checks failed; will review the next push" };
  }

  if (rules.requireQualityGate) {
    if (!qualityGate || qualityGate.state === "pending") {
      return { action: "wait", reason: `quality gate not ready (${qualityGate?.detail ?? "not checked"})` };
    }
    if (qualityGate.state === "failed") return { action: "skip", reason: "quality gate failed; will review the next push" };
  }

  const why = last ? `new push ${pr.iterationId} since last review (${last.iterationId})` : "not reviewed yet";
  return { action: "review", reason: why };
}
