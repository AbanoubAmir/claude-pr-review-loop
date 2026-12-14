import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunBudget } from "./budget.js";
import type { ClaudeRunner } from "./claude.js";
import type { RepositoryConfig } from "./config.js";
import { findPostedThread, marker, mentionKey } from "./idempotency.js";
import { renderPrompt, type PromptTemplate } from "./prompts.js";
import type { ReviewProvider } from "./providers/provider.js";
import type { StateStore } from "./state.js";
import type { CommentThread, PullRequest, ThreadComment } from "./types.js";
import type { RunSummary, UsageLog } from "./usage-log.js";
import type { WorkspacePreparer } from "./workspace.js";

/**
 * Human-approval mode for @mentions: the model drafts a reply into a file,
 * a person reads it, and only `post-draft` (run by that person) posts it.
 */
export interface MentionDeps {
  provider: ReviewProvider;
  claude: ClaudeRunner;
  workspaces: WorkspacePreparer;
  state: StateStore;
  usage: UsageLog;
  budget: RunBudget;
  prompt: PromptTemplate;
  repositories: RepositoryConfig[];
  model: string;
  handle: string;
  ignoreAuthors: string[];
  draftsDir: string;
  maxDiffChars: number;
  timeoutMs: number;
  claudePath?: string;
  runId: string;
  log: (line: string) => void;
  print: (text: string) => void;
}

export interface DraftHeader {
  provider: string;
  repository: string;
  prId: number;
  prUrl: string;
  threadId: string;
  commentId: number;
  key: string;
  model: string;
  promptVersion: string;
}

const HEADER_START = "<!-- draft-header\n";
const HEADER_END = "\n-->\n";

/** Comments in a thread that mention the handle and have not been handled yet. */
export function findNewMentions(
  thread: CommentThread,
  handle: string,
  ignoreAuthors: string[],
  handled: Set<string>,
): ThreadComment[] {
  const needle = handle.toLowerCase();
  const ignored = new Set(ignoreAuthors.map((a) => a.toLowerCase()));
  return thread.comments.filter(
    (c) =>
      !c.isSystem &&
      !ignored.has(c.author.toLowerCase()) &&
      c.content.toLowerCase().includes(needle) &&
      !handled.has(`${thread.id}:${c.id}`),
  );
}

export async function runMentionPass(deps: MentionDeps, opts: { dryRun: boolean }): Promise<RunSummary> {
  const summary: RunSummary = {
    runId: deps.runId,
    kind: "mention",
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
    const prs = await deps.provider.listOpenPullRequests(repo.name);
    for (const pr of prs) {
      const state = await deps.state.load(pr);
      const handled = new Set(state.mentions.handled);
      for (const thread of await deps.provider.listThreads(pr)) {
        for (const comment of findNewMentions(thread, deps.handle, deps.ignoreAuthors, handled)) {
          if (!deps.budget.canStartReview()) {
            summary.stoppedByBudget = true;
            deps.log(`cost cap reached ($${deps.budget.spentUsd.toFixed(2)}); stopping mention run`);
            break outer;
          }
          const ok = await draftReply(deps, repo, pr, thread, comment, opts.dryRun);
          if (ok) {
            summary.reviewed++;
            if (!opts.dryRun) {
              state.mentions.handled.push(`${thread.id}:${comment.id}`);
              await deps.state.save(state);
            }
          } else {
            summary.failed++;
          }
        }
      }
    }
  }

  summary.spentUsd = Number(deps.budget.spentUsd.toFixed(6));
  summary.finishedAt = new Date().toISOString();
  await deps.usage.appendRun(summary);
  return summary;
}

async function draftReply(
  deps: MentionDeps,
  repo: RepositoryConfig,
  pr: PullRequest,
  thread: CommentThread,
  comment: ThreadComment,
  dryRun: boolean,
): Promise<boolean> {
  const tag = `[${pr.repository} #${pr.id} thread ${thread.id}]`;
  const workspace = await deps.workspaces.prepare(pr, repo.localClone, deps.maxDiffChars);
  try {
    const transcript = thread.comments
      .filter((c) => !c.isSystem && c.id <= comment.id)
      .map((c) => `${c.author}: ${c.content}`)
      .join("\n\n");
    const prompt = renderPrompt(deps.prompt, {
      repository: pr.repository,
      title: pr.title,
      location: thread.filePath ? `${thread.filePath}${thread.line ? `:${thread.line}` : ""}` : "general discussion",
      thread: transcript,
      question: comment.content,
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
      kind: "mention",
      repository: pr.repository,
      prId: pr.id,
      ok: result.ok,
      dryRun,
      ...result.usage,
    });
    if (!result.ok) {
      deps.log(`${tag} draft failed: ${result.errorDetail}`);
      return false;
    }

    const header: DraftHeader = {
      provider: pr.provider,
      repository: pr.repository,
      prId: pr.id,
      prUrl: pr.url,
      threadId: thread.id,
      commentId: comment.id,
      key: mentionKey(pr, thread.id, comment.id),
      model: result.usage.model,
      promptVersion: `${deps.prompt.name}@${deps.prompt.version}`,
    };
    const draft = formatDraft(header, comment, result.text);
    if (dryRun) {
      deps.print(`\n----- dry run: draft reply for ${pr.url} thread ${thread.id} -----\n${draft}\n----- end -----\n`);
      return true;
    }
    const file = draftPath(deps.draftsDir, header);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, draft, "utf8");
    deps.log(`${tag} draft written to ${file}; review it, edit if needed, then run: pr-review-loop post-draft "${file}"`);
    return true;
  } finally {
    await workspace.cleanup();
  }
}

export function draftPath(draftsDir: string, h: DraftHeader): string {
  const repo = h.repository.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(draftsDir, repo, `pr-${h.prId}-thread-${h.threadId}-comment-${h.commentId}.md`);
}

export function formatDraft(header: DraftHeader, comment: ThreadComment, reply: string): string {
  const quoted = comment.content
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
  return (
    `${HEADER_START}${JSON.stringify(header, null, 2)}${HEADER_END}` +
    `<!-- Question from ${comment.author}:\n${quoted.replace(/-->/g, "--&gt;")}\n-->\n\n` +
    `${reply.trim()}\n`
  );
}

export function parseDraft(text: string): { header: DraftHeader; body: string } {
  if (!text.startsWith(HEADER_START)) throw new Error("not a draft file (missing draft header)");
  const end = text.indexOf(HEADER_END);
  const header = JSON.parse(text.slice(HEADER_START.length, end)) as DraftHeader;
  // Drop the header and the quoted question; what is left is the reply the human approved.
  const body = text
    .slice(end + HEADER_END.length)
    .replace(/^<!-- Question from[\s\S]*?\n-->\n/, "")
    .trim();
  if (!body) throw new Error("draft reply is empty");
  return { header, body };
}

/**
 * Posts an approved draft. Run by a person, never by the loop. Idempotent: if
 * the reply is already in the thread, it is not posted again.
 */
export async function postDraft(
  provider: ReviewProvider,
  file: string,
  opts: { dryRun: boolean; print: (t: string) => void },
): Promise<"posted" | "already-posted" | "dry-run"> {
  const { header, body } = parseDraft(await readFile(file, "utf8"));
  const content = `${body}\n\n${marker(header.key)}`;
  if (opts.dryRun) {
    opts.print(`----- dry run: would reply in thread ${header.threadId} on ${header.prUrl} -----\n${content}\n`);
    return "dry-run";
  }
  const pr = await findPullRequest(provider, header);
  const threads = await provider.listThreads(pr);
  if (findPostedThread(threads, header.key)) {
    await rename(file, file.replace(/\.md$/, ".posted.md"));
    return "already-posted";
  }
  await provider.replyToThread(pr, header.threadId, header.commentId, content);
  await rename(file, file.replace(/\.md$/, ".posted.md"));
  return "posted";
}

async function findPullRequest(provider: ReviewProvider, header: DraftHeader): Promise<PullRequest> {
  const prs = await provider.listOpenPullRequests(header.repository);
  const pr = prs.find((p) => p.id === header.prId);
  if (!pr) throw new Error(`pull request ${header.prId} is no longer open`);
  return pr;
}
