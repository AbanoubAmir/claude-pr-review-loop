import { describe, expect, it } from "vitest";
import { RunBudget } from "../src/budget.js";

describe("RunBudget", () => {
  it("only starts a review the remaining budget can fully cover", () => {
    const b = new RunBudget(2, 0.75);
    expect(b.canStartReview()).toBe(true);
    b.record(0.9);
    expect(b.canStartReview()).toBe(true); // 1.10 left
    b.record(0.5);
    expect(b.remainingUsd).toBeCloseTo(0.6);
    expect(b.canStartReview()).toBe(false); // 0.60 < 0.75 worst case
  });

  it("never hands Claude more than the per-review cap or what is left", () => {
    const b = new RunBudget(1, 0.75);
    expect(b.nextReviewCapUsd()).toBe(0.75);
    b.record(0.1);
    expect(b.nextReviewCapUsd()).toBe(0.75);
    b.record(0.3);
    expect(b.nextReviewCapUsd()).toBeCloseTo(0.6);
  });

  it("a per-review cap above the run cap is clamped to the run cap", () => {
    const b = new RunBudget(0.5, 2);
    expect(b.canStartReview()).toBe(true);
    expect(b.nextReviewCapUsd()).toBe(0.5);
  });

  it("ignores bogus costs and rejects bad caps", () => {
    const b = new RunBudget(1, 1);
    b.record(Number.NaN);
    b.record(-3);
    expect(b.spentUsd).toBe(0);
    expect(() => new RunBudget(0, 1)).toThrow();
  });
});
