import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, decideReview, type DecisionRules } from "../src/decide.js";
import type { PrState } from "../src/state.js";
import type { CheckSummary, QualityGateResult } from "../src/types.js";
import { makePr } from "./fakes.js";

const passed: CheckSummary = { state: "passed", details: ["Build: approved"] };
const rules = (o: Partial<DecisionRules> = {}): DecisionRules => ({ ...DEFAULT_RULES, ...o });
const stateWith = (o: Partial<PrState> = {}): PrState => ({
  provider: "fake",
  repository: "web-api",
  prId: 101,
  failedAttempts: {},
  mentions: { handled: [] },
  ...o,
});
const reviewed = (iterationId: string, headCommit: string) =>
  stateWith({
    lastReviewed: { iterationId, headCommit, key: "k", threadId: "1", postedAt: "", costUsd: 0, model: "m", promptVersion: "1" },
  });

describe("decideReview", () => {
  it("reviews a new PR whose checks passed", () => {
    expect(decideReview(makePr(), passed, null, undefined, rules())).toEqual({ action: "review", reason: "not reviewed yet" });
  });

  it("skips drafts unless configured otherwise", () => {
    expect(decideReview(makePr({ isDraft: true }), passed, null, undefined, rules()).action).toBe("skip");
    expect(decideReview(makePr({ isDraft: true }), passed, null, undefined, rules({ reviewDrafts: true })).action).toBe("review");
  });

  it("skips titles that opt out", () => {
    for (const title of ["[WIP] thing", "Fix bug [skip review]", "[no-review] bump"]) {
      expect(decideReview(makePr({ title }), passed, null, undefined, rules()).action).toBe("skip");
    }
  });

  it("does not re-review the same push", () => {
    const d = decideReview(makePr(), passed, null, reviewed("3", "aaaaaaaa11111111"), rules());
    expect(d).toEqual({ action: "skip", reason: "already reviewed push 3" });
  });

  it("re-reviews when a new push arrives (iteration or commit changed)", () => {
    expect(decideReview(makePr({ iterationId: "4" }), passed, null, reviewed("3", "aaaaaaaa11111111"), rules()).action).toBe("review");
    expect(decideReview(makePr({ headCommit: "cccc" }), passed, null, reviewed("3", "aaaaaaaa11111111"), rules()).action).toBe("review");
  });

  it("waits while checks run, and skips a push whose checks failed", () => {
    expect(decideReview(makePr(), { state: "pending", details: ["Build: running"] }, null, undefined, rules()).action).toBe("wait");
    expect(decideReview(makePr(), { state: "failed", details: [] }, null, undefined, rules()).action).toBe("skip");
    expect(decideReview(makePr(), { state: "failed", details: [] }, null, undefined, rules({ reviewWhenChecksFail: true })).action).toBe("review");
  });

  it("treats a repository with no check policies as ready", () => {
    expect(decideReview(makePr(), { state: "none", details: [] }, null, undefined, rules()).action).toBe("review");
  });

  it("waits for and respects the quality gate when required", () => {
    const r = rules({ requireQualityGate: true });
    const gate = (state: QualityGateResult["state"]): QualityGateResult => ({ state, detail: state });
    expect(decideReview(makePr(), passed, null, undefined, r).action).toBe("wait");
    expect(decideReview(makePr(), passed, gate("pending"), undefined, r).action).toBe("wait");
    expect(decideReview(makePr(), passed, gate("failed"), undefined, r).action).toBe("skip");
    expect(decideReview(makePr(), passed, gate("passed"), undefined, r).action).toBe("review");
  });

  it("checks CI before the quality gate", () => {
    const d = decideReview(makePr(), { state: "pending", details: [] }, { state: "passed", detail: "" }, undefined, rules({ requireQualityGate: true }));
    expect(d.reason).toMatch(/checks still running/);
  });

  it("gives up on a push after too many failed attempts", () => {
    const d = decideReview(makePr(), passed, null, stateWith({ failedAttempts: { "3": 2 } }), rules());
    expect(d.action).toBe("skip");
    expect(decideReview(makePr({ iterationId: "4" }), passed, null, stateWith({ failedAttempts: { "3": 2 } }), rules()).action).toBe("review");
  });

  it("waits when the host has not reported a head commit yet", () => {
    expect(decideReview(makePr({ headCommit: "" }), passed, null, undefined, rules()).action).toBe("wait");
  });
});
