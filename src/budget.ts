/**
 * Hard spending cap for one run of the loop.
 *
 * A review only starts if the remaining budget covers that review's own
 * worst case (`perReviewCapUsd`), and Claude is started with
 * `--max-budget-usd` set to that amount. So a run cannot go past its cap by
 * more than the model's own overshoot of a single budget check.
 */
export class RunBudget {
  private spent = 0;

  constructor(
    readonly capUsd: number,
    readonly perReviewCapUsd: number,
  ) {
    if (!(capUsd > 0) || !(perReviewCapUsd > 0)) throw new Error("budget caps must be positive numbers");
  }

  get spentUsd(): number {
    return this.spent;
  }

  get remainingUsd(): number {
    return Math.max(0, this.capUsd - this.spent);
  }

  canStartReview(): boolean {
    return this.remainingUsd >= Math.min(this.perReviewCapUsd, this.capUsd);
  }

  /** The --max-budget-usd value for the next Claude run. */
  nextReviewCapUsd(): number {
    return Math.min(this.perReviewCapUsd, this.remainingUsd);
  }

  record(costUsd: number): void {
    if (Number.isFinite(costUsd) && costUsd > 0) this.spent += costUsd;
  }
}
