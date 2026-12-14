#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { RunBudget } from "./budget.js";
import { runClaude } from "./claude.js";
import { ConfigError, loadConfig, requireSecret, type AppConfig } from "./config.js";
import { postDraft, runMentionPass } from "./mentions.js";
import { loadPrompt } from "./prompts.js";
import { AzureDevOpsProvider } from "./providers/azure-devops.js";
import { SonarQubeGate } from "./quality-gate/sonarqube.js";
import { runReviewPass } from "./review-loop.js";
import { StateStore } from "./state.js";
import { UsageLog } from "./usage-log.js";
import { GitWorkspaces } from "./workspace.js";

const USAGE = `Usage:
  pr-review-loop review   [--config <file>] [--once] [--dry-run]
  pr-review-loop mentions [--config <file>] [--dry-run]
  pr-review-loop post-draft <draft-file> [--config <file>] [--dry-run]

  review      Poll open pull requests and post one review per new push
              (after checks pass). Runs forever unless --once is given.
  mentions    Draft replies to comments that mention the configured handle.
              Drafts are written to files; nothing is posted.
  post-draft  Post a draft reply you have read and approved.

  --config    Config file (default: pr-review.config.json)
  --dry-run   Print what would be posted; post nothing and change no state.
              Model calls still happen and still cost money.`;

const log = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
const print = (text: string) => process.stdout.write(text + "\n");

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const flag = (name: string) => rest.includes(name);
  const configIdx = rest.indexOf("--config");
  const configPath = configIdx === -1 ? "pr-review.config.json" : rest[configIdx + 1];
  if (!command || command === "--help" || command === "-h" || !configPath) {
    process.stderr.write(USAGE + "\n");
    return command ? 0 : 2;
  }

  if (existsSync(".env") && typeof process.loadEnvFile === "function") process.loadEnvFile(".env");
  const config = await loadConfig(configPath);
  const provider = new AzureDevOpsProvider({
    organizationUrl: config.azureDevOps.organizationUrl,
    project: config.azureDevOps.project,
    pat: requireSecret(process.env, config.azureDevOps.patEnv),
    checkPolicyTypes: config.azureDevOps.checkPolicyTypes,
  });
  const dryRun = flag("--dry-run");

  switch (command) {
    case "review": {
      const once = flag("--once");
      for (;;) {
        await reviewPass(config, provider, dryRun);
        if (once) return 0;
        await new Promise((r) => setTimeout(r, config.pollIntervalSeconds * 1000));
      }
    }
    case "mentions": {
      if (!config.mentions) throw new ConfigError("config has no mentions section");
      const summary = await runMentionPass(
        {
          provider,
          claude: runClaude,
          workspaces: new GitWorkspaces(),
          state: new StateStore(config.stateDir),
          usage: new UsageLog(config.logDir),
          budget: new RunBudget(config.review.maxCostUsdPerRun, config.review.maxCostUsdPerReview),
          prompt: await loadPrompt(config.mentions.promptFile),
          repositories: config.repositories,
          model: config.review.model,
          handle: config.mentions.handle,
          ignoreAuthors: config.mentions.ignoreAuthors,
          draftsDir: config.draftsDir,
          maxDiffChars: config.review.maxDiffChars,
          timeoutMs: config.review.timeoutSeconds * 1000,
          claudePath: config.claudePath,
          runId: randomUUID(),
          log,
          print,
        },
        { dryRun },
      );
      log(`mention run done: ${summary.reviewed} drafts, ${summary.failed} failed, $${summary.spentUsd.toFixed(2)} spent`);
      return 0;
    }
    case "post-draft": {
      const file = rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--config");
      if (!file) throw new ConfigError("post-draft needs a draft file");
      const outcome = await postDraft(provider, file, { dryRun, print });
      log(`post-draft: ${outcome}`);
      return 0;
    }
    default:
      process.stderr.write(`unknown command ${command}\n\n${USAGE}\n`);
      return 2;
  }
}

async function reviewPass(config: AppConfig, provider: AzureDevOpsProvider, dryRun: boolean): Promise<void> {
  const qualityGate = config.qualityGate
    ? new SonarQubeGate({ url: config.qualityGate.url, token: requireSecret(process.env, config.qualityGate.tokenEnv) })
    : null;
  const summary = await runReviewPass(
    {
      provider,
      qualityGate,
      claude: runClaude,
      workspaces: new GitWorkspaces(),
      state: new StateStore(config.stateDir),
      usage: new UsageLog(config.logDir),
      budget: new RunBudget(config.review.maxCostUsdPerRun, config.review.maxCostUsdPerReview),
      prompt: await loadPrompt(config.review.promptFile),
      repositories: config.repositories,
      model: config.review.model,
      rules: config.review.rules,
      maxDiffChars: config.review.maxDiffChars,
      timeoutMs: config.review.timeoutSeconds * 1000,
      claudePath: config.claudePath,
      runId: randomUUID(),
      log,
      print,
    },
    { dryRun },
  );
  log(
    `run done: ${summary.reviewed} reviewed, ${summary.posted} posted, ${summary.waited} waiting, ` +
      `${summary.skipped} skipped, ${summary.failed} failed, $${summary.spentUsd.toFixed(2)} of ` +
      `$${summary.capUsd.toFixed(2)} spent${summary.stoppedByBudget ? " (stopped at cost cap)" : ""}`,
  );
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    // Config problems are ours to explain; anything else is logged without a stack trace.
    log(err instanceof ConfigError ? err.message : `failed: ${(err as Error).message}`);
    process.exit(1);
  },
);
