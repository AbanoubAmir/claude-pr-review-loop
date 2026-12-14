import type { CheckState, CheckSummary, CommentThread, PullRequest } from "../types.js";
import { getJson, postJson, type FetchLike } from "./http.js";
import type { ReviewProvider } from "./provider.js";

export interface AzureDevOpsOptions {
  /** e.g. https://dev.azure.com/your-org */
  organizationUrl: string;
  project: string;
  /** Personal access token. Needs Code (Read) and Pull Request Threads (Read & write). */
  pat: string;
  /**
   * Which branch policies count as "checks" to wait for, matched against the
   * policy type's display name. Reviewer and work-item policies are ignored by
   * default: they depend on humans, not on CI.
   */
  checkPolicyTypes?: string[];
  fetch?: FetchLike;
}

const API = "api-version=7.1";
const POLICY_API = "api-version=7.1-preview.1";

/** Subset of the Azure DevOps REST shapes we read. */
interface AdoPullRequest {
  pullRequestId: number;
  title: string;
  description?: string;
  isDraft?: boolean;
  sourceRefName: string;
  targetRefName: string;
  createdBy?: { displayName?: string };
  lastMergeSourceCommit?: { commitId: string };
  repository: { id: string; name: string; project: { id: string; name: string } };
}

interface AdoPolicyEvaluation {
  status: "queued" | "running" | "approved" | "rejected" | "notApplicable" | "broken";
  configuration: { isEnabled: boolean; isBlocking: boolean; type: { displayName: string } };
  context?: { buildDefinitionName?: string; statusName?: string };
}

interface AdoThread {
  id: number;
  isDeleted?: boolean;
  threadContext?: { filePath?: string; rightFileStart?: { line: number } } | null;
  comments: {
    id: number;
    content?: string;
    commentType?: string;
    isDeleted?: boolean;
    publishedDate: string;
    author?: { displayName?: string; uniqueName?: string };
  }[];
}

export class AzureDevOpsProvider implements ReviewProvider {
  readonly name = "azure-devops";
  private readonly fetchFn: FetchLike;
  private readonly auth: Record<string, string>;
  private readonly base: string;
  private readonly checkTypes: string[];

  constructor(private readonly options: AzureDevOpsOptions) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
    this.auth = { Authorization: `Basic ${Buffer.from(`:${options.pat}`).toString("base64")}` };
    this.base = `${options.organizationUrl.replace(/\/+$/, "")}/${encodeURIComponent(options.project)}`;
    this.checkTypes = (options.checkPolicyTypes ?? ["Build", "Status"]).map((t) => t.toLowerCase());
  }

  async listOpenPullRequests(repository: string): Promise<PullRequest[]> {
    const url = `${this.repoUrl(repository)}/pullrequests?searchCriteria.status=active&${API}`;
    const { value } = await getJson<{ value: AdoPullRequest[] }>(this.fetchFn, url, this.auth);
    const prs: PullRequest[] = [];
    for (const pr of value) {
      prs.push(await this.toPullRequest(repository, pr));
    }
    return prs;
  }

  async getChecks(pr: PullRequest): Promise<CheckSummary> {
    const artifactId = `vstfs:///CodeReview/CodeReviewId/${pr.providerData.projectId}/${pr.id}`;
    const url = `${this.base}/_apis/policy/evaluations?artifactId=${encodeURIComponent(artifactId)}&${POLICY_API}`;
    const { value } = await getJson<{ value: AdoPolicyEvaluation[] }>(this.fetchFn, url, this.auth);
    return summarizePolicies(value, this.checkTypes);
  }

  async listThreads(pr: PullRequest): Promise<CommentThread[]> {
    const url = `${this.prUrl(pr)}/threads?${API}`;
    const { value } = await getJson<{ value: AdoThread[] }>(this.fetchFn, url, this.auth);
    return value
      .filter((t) => !t.isDeleted)
      .map((t) => ({
        id: String(t.id),
        filePath: t.threadContext?.filePath,
        line: t.threadContext?.rightFileStart?.line,
        comments: t.comments
          .filter((c) => !c.isDeleted)
          .map((c) => ({
            id: c.id,
            author: c.author?.displayName ?? c.author?.uniqueName ?? "unknown",
            content: c.content ?? "",
            publishedAt: c.publishedDate,
            isSystem: c.commentType === "system",
          })),
      }));
  }

  async createThread(pr: PullRequest, content: string): Promise<string> {
    const url = `${this.prUrl(pr)}/threads?${API}`;
    const body = { comments: [{ parentCommentId: 0, content, commentType: 1 }], status: "active" };
    const thread = await postJson<{ id: number }>(this.fetchFn, url, this.auth, body);
    return String(thread.id);
  }

  async replyToThread(pr: PullRequest, threadId: string, parentCommentId: number, content: string): Promise<void> {
    const url = `${this.prUrl(pr)}/threads/${encodeURIComponent(threadId)}/comments?${API}`;
    await postJson(this.fetchFn, url, this.auth, { parentCommentId, content, commentType: 1 });
  }

  private async toPullRequest(repository: string, pr: AdoPullRequest): Promise<PullRequest> {
    // The latest iteration id identifies the latest push; it is what we key reviews on.
    const iterUrl = `${this.repoUrl(repository)}/pullRequests/${pr.pullRequestId}/iterations?${API}`;
    const { value: iterations } = await getJson<{ value: { id: number; sourceRefCommit?: { commitId: string } }[] }>(
      this.fetchFn,
      iterUrl,
      this.auth,
    );
    const latest = iterations.reduce((a, b) => (b.id > a.id ? b : a), iterations[0] ?? { id: 0 });
    return {
      provider: this.name,
      repository,
      id: pr.pullRequestId,
      title: pr.title,
      description: pr.description ?? "",
      author: pr.createdBy?.displayName ?? "unknown",
      isDraft: pr.isDraft ?? false,
      sourceRef: pr.sourceRefName,
      targetRef: pr.targetRefName,
      headCommit: latest.sourceRefCommit?.commitId ?? pr.lastMergeSourceCommit?.commitId ?? "",
      iterationId: String(latest.id),
      url: `${this.base}/_git/${encodeURIComponent(repository)}/pullrequest/${pr.pullRequestId}`,
      providerData: { projectId: pr.repository.project.id, repositoryId: pr.repository.id },
    };
  }

  private repoUrl(repository: string): string {
    return `${this.base}/_apis/git/repositories/${encodeURIComponent(repository)}`;
  }

  private prUrl(pr: PullRequest): string {
    return `${this.repoUrl(pr.repository)}/pullRequests/${pr.id}`;
  }
}

/** Reduces branch-policy evaluations to one check state. Exported for tests. */
export function summarizePolicies(evaluations: AdoPolicyEvaluation[], checkTypes: string[]): CheckSummary {
  const relevant = evaluations.filter(
    (e) => e.configuration.isEnabled && checkTypes.includes(e.configuration.type.displayName.toLowerCase()),
  );
  const details = relevant.map((e) => {
    const name = e.context?.buildDefinitionName ?? e.context?.statusName ?? e.configuration.type.displayName;
    return `${name}: ${e.status}`;
  });
  let state: CheckState = "none";
  if (relevant.length > 0) {
    if (relevant.some((e) => e.status === "queued" || e.status === "running")) state = "pending";
    else if (relevant.some((e) => e.configuration.isBlocking && (e.status === "rejected" || e.status === "broken")))
      state = "failed";
    else state = "passed";
  }
  return { state, details };
}
