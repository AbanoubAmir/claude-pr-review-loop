import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RunBudget } from "../src/budget.js";
import { findNewMentions, parseDraft, postDraft, runMentionPass, type MentionDeps } from "../src/mentions.js";
import { StateStore } from "../src/state.js";
import { UsageLog } from "../src/usage-log.js";
import type { CommentThread } from "../src/types.js";
import { FakeProvider, FakeWorkspaces, fakeClaude, makePr, okResult, tempDir } from "./fakes.js";

const thread: CommentThread = {
  id: "8",
  filePath: "/src/payments/client.ts",
  line: 42,
  comments: [
    { id: 1, author: "Dana Developer", content: "@Review-Bot is this retry safe for POST?", publishedAt: "", isSystem: false },
    { id: 2, author: "Review Bot", content: "@review-bot echo from the bot itself", publishedAt: "", isSystem: false },
    { id: 3, author: "Build Service", content: "@review-bot build done", publishedAt: "", isSystem: true },
    { id: 4, author: "Sam Engineer", content: "agreed", publishedAt: "", isSystem: false },
  ],
};

function setup() {
  const dir = tempDir();
  const provider = new FakeProvider();
  provider.prs = [makePr()];
  provider.threads.set(101, [structuredClone(thread)]);
  const claude = fakeClaude([], okResult(0.1, "Not safe: POST is not idempotent. See `client.ts:42`."));
  const deps: MentionDeps = {
    provider,
    claude: claude.runner,
    workspaces: new FakeWorkspaces(),
    state: new StateStore(join(dir, "state")),
    usage: new UsageLog(join(dir, "logs")),
    budget: new RunBudget(5, 1),
    prompt: { name: "mention-reply", version: "1.0.0", body: "{{repository}} {{title}} {{location}} {{thread}} {{question}} {{diff}}" },
    repositories: [{ name: "web-api", localClone: dir }],
    model: "claude-opus-5-5",
    handle: "@review-bot",
    ignoreAuthors: ["Review Bot"],
    draftsDir: join(dir, "drafts"),
    maxDiffChars: 10_000,
    timeoutMs: 1000,
    runId: "r",
    log: () => {},
    print: () => {},
  };
  return { dir, provider, claude, deps };
}

describe("findNewMentions", () => {
  it("matches the handle case-insensitively and ignores the bot, system comments and handled ones", () => {
    expect(findNewMentions(thread, "@review-bot", ["review bot"], new Set()).map((c) => c.id)).toEqual([1]);
    expect(findNewMentions(thread, "@review-bot", ["review bot"], new Set(["8:1"]))).toEqual([]);
  });
});

describe("mention drafts (human approval)", () => {
  it("writes a draft file and posts nothing", async () => {
    const { deps, provider, dir } = setup();
    const summary = await runMentionPass(deps, { dryRun: false });
    expect(summary.reviewed).toBe(1);
    expect(provider.replies).toHaveLength(0);
    expect(provider.created).toHaveLength(0);
    const files = readdirSync(join(dir, "drafts", "web-api"));
    expect(files).toEqual(["pr-101-thread-8-comment-1.md"]);
  });

  it("does not draft the same mention twice", async () => {
    const { deps, claude } = setup();
    await runMentionPass(deps, { dryRun: false });
    await runMentionPass({ ...deps, budget: new RunBudget(5, 1) }, { dryRun: false });
    expect(claude.calls).toHaveLength(1);
  });

  it("post-draft posts the human-approved text once, then refuses to post it again", async () => {
    const { deps, provider, dir } = setup();
    await runMentionPass(deps, { dryRun: false });
    const file = join(dir, "drafts", "web-api", "pr-101-thread-8-comment-1.md");

    // The human edits the draft before approving it.
    writeFileSync(file, readFileSync(file, "utf8").replace("Not safe", "Not safe as written"));
    expect(await postDraft(provider, file, { dryRun: false, print: () => {} })).toBe("posted");
    expect(provider.replies).toHaveLength(1);
    expect(provider.replies[0]).toMatchObject({ threadId: "8", parent: 1 });
    expect(provider.replies[0]!.content).toMatch(/^Not safe as written/);
    expect(existsSync(file)).toBe(false);

    // Someone restores the file and runs post-draft again: the marker in the thread stops a double post.
    writeFileSync(file, readFileSync(file.replace(/\.md$/, ".posted.md"), "utf8"));
    expect(await postDraft(provider, file, { dryRun: false, print: () => {} })).toBe("already-posted");
    expect(provider.replies).toHaveLength(1);
  });

  it("parseDraft keeps only the reply text", () => {
    const { header, body } = parseDraft(
      '<!-- draft-header\n{"provider":"fake","repository":"r","prId":1,"prUrl":"u","threadId":"8","commentId":1,"key":"k","model":"m","promptVersion":"p"}\n-->\n' +
        "<!-- Question from A:\n> hi\n-->\n\nThe reply.\n",
    );
    expect(header.threadId).toBe("8");
    expect(body).toBe("The reply.");
  });
});
