import { spawn } from "node:child_process";
import type { ClaudeResult } from "./types.js";

export interface ClaudeRunOptions {
  prompt: string;
  /** Always explicit. Never rely on the CLI's default model, which can change under you. */
  model: string;
  cwd: string;
  maxBudgetUsd: number;
  timeoutMs: number;
  claudePath?: string;
  /** Read-only tools so the model can look around the checked-out code. */
  allowedTools?: string[];
}

export type ClaudeRunner = (options: ClaudeRunOptions) => Promise<ClaudeResult>;

const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];
const DENIED_TOOLS = ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch"];

export function buildClaudeArgs(options: ClaudeRunOptions): string[] {
  return [
    "-p",
    "--model",
    options.model,
    "--output-format",
    "json",
    "--max-budget-usd",
    options.maxBudgetUsd.toFixed(2),
    // No MCP servers, no saved session, and only read-only tools: PR content is
    // untrusted input, so the model gets no way to act on the outside world.
    "--strict-mcp-config",
    "--no-session-persistence",
    "--permission-mode",
    "default",
    "--allowedTools",
    ...(options.allowedTools ?? READ_ONLY_TOOLS),
    "--disallowedTools",
    ...DENIED_TOOLS,
  ];
}

/**
 * Parses `claude -p --output-format json` output into text plus usage.
 * Tolerates noise before the JSON object (some environments print warnings).
 */
export function parseClaudeOutput(stdout: string, requestedModel: string, exitCode: number | null): ClaudeResult {
  const emptyUsage = {
    model: requestedModel,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    durationMs: 0,
    numTurns: 0,
  };
  const start = stdout.indexOf("{");
  let json: any;
  try {
    json = JSON.parse(stdout.slice(start));
  } catch {
    return { ok: false, text: "", errorDetail: `unparseable output (exit ${exitCode})`, usage: emptyUsage };
  }

  const usage = json.usage ?? {};
  const modelsUsed = Object.keys(json.modelUsage ?? {});
  const result: ClaudeResult = {
    ok: json.type === "result" && json.subtype === "success" && json.is_error === false,
    text: typeof json.result === "string" ? json.result.trim() : "",
    usage: {
      model: modelsUsed.length > 0 ? modelsUsed.join(",") : requestedModel,
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
      costUsd: Number(json.total_cost_usd ?? 0),
      durationMs: json.duration_ms ?? 0,
      numTurns: json.num_turns ?? 0,
    },
  };
  if (!result.ok) result.errorDetail = `claude run ended with subtype=${json.subtype}, is_error=${json.is_error}`;
  else if (!result.text) {
    result.ok = false;
    result.errorDetail = "claude returned an empty result";
  }
  return result;
}

/** Runs the Claude Code CLI headless with the prompt on stdin. */
export const runClaude: ClaudeRunner = (options) =>
  new Promise((resolve) => {
    const child = spawn(options.claudePath ?? "claude", buildClaudeArgs(options), {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => child.kill(), options.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(parseClaudeOutput("", options.model, null));
      process.stderr.write(`claude could not be started: ${err.message}\n`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const result = parseClaudeOutput(stdout, options.model, code);
      if (!result.ok && stderr) result.errorDetail = `${result.errorDetail}; stderr: ${stderr.slice(0, 500)}`;
      resolve(result);
    });
    child.stdin.end(options.prompt);
  });
