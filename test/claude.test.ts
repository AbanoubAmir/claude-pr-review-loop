import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildClaudeArgs, parseClaudeOutput } from "../src/claude.js";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", "claude", name), "utf8");

describe("parseClaudeOutput", () => {
  it("extracts the review text, model and usage from a successful run", () => {
    const r = parseClaudeOutput(fixture("success.json"), "claude-opus-5-5", 0);
    expect(r.ok).toBe(true);
    expect(r.text).toMatch(/^\*\*Summary\*\*/);
    expect(r.usage).toMatchObject({
      model: "claude-opus-5-5",
      inputTokens: 12,
      outputTokens: 1630,
      cacheReadTokens: 61200,
      cacheCreationTokens: 20510,
      costUsd: 0.4182,
      numTurns: 4,
    });
  });

  it("reports a budget stop as a failure but keeps the cost so it is counted", () => {
    const r = parseClaudeOutput(fixture("budget-exceeded.json"), "claude-opus-5-5", 1);
    expect(r.ok).toBe(false);
    expect(r.errorDetail).toMatch(/error_max_budget_usd/);
    expect(r.usage.costUsd).toBeCloseTo(1.0312);
  });

  it("tolerates warnings printed before the JSON", () => {
    const r = parseClaudeOutput("warning: something\n" + fixture("success.json"), "claude-opus-5-5", 0);
    expect(r.ok).toBe(true);
  });

  it("fails safely on unparseable output", () => {
    const r = parseClaudeOutput("Segmentation fault", "claude-opus-5-5", 139);
    expect(r.ok).toBe(false);
    expect(r.usage.costUsd).toBe(0);
  });
});

describe("buildClaudeArgs", () => {
  const args = buildClaudeArgs({ prompt: "x", model: "claude-opus-5-5", cwd: ".", maxBudgetUsd: 0.756, timeoutMs: 1 });

  it("pins the model and the per-review budget", () => {
    expect(args.slice(0, 3)).toEqual(["-p", "--model", "claude-opus-5-5"]);
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.76");
    expect(args[args.indexOf("--output-format") + 1]).toBe("json");
  });

  it("runs with read-only tools and no MCP servers", () => {
    expect(args).toContain("--strict-mcp-config");
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"));
    expect(allowed).toEqual(["Read", "Grep", "Glob"]);
    for (const tool of ["Bash", "Edit", "Write", "WebFetch"]) expect(args).toContain(tool);
  });
});
