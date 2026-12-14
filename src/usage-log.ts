import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ClaudeUsage } from "./types.js";

export interface UsageEntry extends ClaudeUsage {
  ts: string;
  runId: string;
  kind: "review" | "mention";
  repository: string;
  prId: number;
  iterationId?: string;
  ok: boolean;
  dryRun: boolean;
}

export interface RunSummary {
  runId: string;
  kind: "review" | "mention";
  startedAt: string;
  finishedAt: string;
  dryRun: boolean;
  reviewed: number;
  posted: number;
  waited: number;
  skipped: number;
  failed: number;
  spentUsd: number;
  capUsd: number;
  stoppedByBudget: boolean;
}

/** Append-only JSONL logs: one line per model call, one line per run. */
export class UsageLog {
  constructor(private readonly dir: string) {}

  async append(entry: UsageEntry): Promise<void> {
    await this.write("usage.jsonl", entry);
  }

  async appendRun(summary: RunSummary): Promise<void> {
    await this.write("runs.jsonl", summary);
  }

  private async write(file: string, record: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await appendFile(join(this.dir, file), JSON.stringify(record) + "\n", "utf8");
  }
}
