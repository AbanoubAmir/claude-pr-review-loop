import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DEFAULT_RULES, type DecisionRules } from "./decide.js";

export interface RepositoryConfig {
  name: string;
  /** Path to an existing local clone of the repository. */
  localClone: string;
  /** Project key in the quality-gate tool, if different from the repository name. */
  qualityGateProjectKey?: string;
}

export interface AppConfig {
  provider: "azure-devops";
  azureDevOps: {
    organizationUrl: string;
    project: string;
    /** Name of the environment variable holding the PAT. The PAT itself never goes in config. */
    patEnv: string;
    checkPolicyTypes: string[];
  };
  repositories: RepositoryConfig[];
  review: {
    model: string;
    promptFile: string;
    maxCostUsdPerRun: number;
    maxCostUsdPerReview: number;
    maxDiffChars: number;
    timeoutSeconds: number;
    rules: DecisionRules;
  };
  qualityGate?: { type: "sonarqube"; url: string; tokenEnv: string };
  mentions?: { handle: string; promptFile: string; ignoreAuthors: string[] };
  pollIntervalSeconds: number;
  stateDir: string;
  logDir: string;
  draftsDir: string;
  claudePath: string;
}

export class ConfigError extends Error {}

/** Loads and validates the JSON config. Relative paths resolve against the config file. */
export async function loadConfig(path: string): Promise<AppConfig> {
  let raw: any;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`cannot read config ${path}: ${(err as Error).message}`);
  }
  return normalizeConfig(raw, dirname(resolve(path)));
}

export function normalizeConfig(raw: any, baseDir: string): AppConfig {
  const at = (p: string) => resolve(baseDir, p);
  const need = (value: unknown, name: string): string => {
    if (typeof value !== "string" || value.trim() === "") throw new ConfigError(`config: ${name} is required`);
    return value;
  };
  const positive = (value: unknown, name: string, fallback?: number): number => {
    const n = value === undefined ? fallback : Number(value);
    if (n === undefined || !Number.isFinite(n) || n <= 0) throw new ConfigError(`config: ${name} must be a positive number`);
    return n;
  };

  if (raw?.provider !== "azure-devops") throw new ConfigError('config: provider must be "azure-devops"');
  const ado = raw.azureDevOps ?? {};
  const repos = raw.repositories;
  if (!Array.isArray(repos) || repos.length === 0) throw new ConfigError("config: repositories must be a non-empty list");

  const review = raw.review ?? {};
  const model = need(review.model, "review.model");
  if (["opus", "sonnet", "haiku", "default"].includes(model.toLowerCase())) {
    throw new ConfigError("config: review.model must be a full model id (e.g. claude-opus-5-5), not an alias");
  }

  const perRun = positive(review.maxCostUsdPerRun, "review.maxCostUsdPerRun");
  const perReview = positive(review.maxCostUsdPerReview, "review.maxCostUsdPerReview", Math.min(1, perRun));

  const config: AppConfig = {
    provider: "azure-devops",
    azureDevOps: {
      organizationUrl: need(ado.organizationUrl, "azureDevOps.organizationUrl"),
      project: need(ado.project, "azureDevOps.project"),
      patEnv: ado.patEnv ?? "AZURE_DEVOPS_PAT",
      checkPolicyTypes: ado.checkPolicyTypes ?? ["Build", "Status"],
    },
    repositories: repos.map((r: any, i: number) => ({
      name: need(r?.name, `repositories[${i}].name`),
      localClone: at(need(r?.localClone, `repositories[${i}].localClone`)),
      qualityGateProjectKey: r?.qualityGateProjectKey,
    })),
    review: {
      model,
      promptFile: at(review.promptFile ?? "prompts/review.md"),
      maxCostUsdPerRun: perRun,
      maxCostUsdPerReview: perReview,
      maxDiffChars: positive(review.maxDiffChars, "review.maxDiffChars", 150_000),
      timeoutSeconds: positive(review.timeoutSeconds, "review.timeoutSeconds", 900),
      rules: { ...DEFAULT_RULES, ...(review.rules ?? {}) },
    },
    pollIntervalSeconds: positive(raw.pollIntervalSeconds, "pollIntervalSeconds", 300),
    stateDir: at(raw.stateDir ?? ".pr-review/state"),
    logDir: at(raw.logDir ?? ".pr-review/logs"),
    draftsDir: at(raw.draftsDir ?? ".pr-review/drafts"),
    claudePath: raw.claudePath ?? "claude",
  };

  if (raw.qualityGate) {
    if (raw.qualityGate.type !== "sonarqube") throw new ConfigError('config: qualityGate.type must be "sonarqube"');
    config.qualityGate = {
      type: "sonarqube",
      url: need(raw.qualityGate.url, "qualityGate.url"),
      tokenEnv: raw.qualityGate.tokenEnv ?? "SONAR_TOKEN",
    };
  }
  if (config.review.rules.requireQualityGate && !config.qualityGate) {
    throw new ConfigError("config: review.rules.requireQualityGate needs a qualityGate section");
  }
  if (raw.mentions) {
    config.mentions = {
      handle: need(raw.mentions.handle, "mentions.handle"),
      promptFile: at(raw.mentions.promptFile ?? "prompts/mention-reply.md"),
      ignoreAuthors: raw.mentions.ignoreAuthors ?? [],
    };
  }
  return config;
}

/** Reads a secret from the environment by name, with an error that names the variable but never a value. */
export function requireSecret(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new ConfigError(`environment variable ${name} is not set (see .env.example)`);
  return value;
}
