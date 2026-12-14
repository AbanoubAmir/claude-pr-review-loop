import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AzureDevOpsProvider, summarizePolicies } from "../src/providers/azure-devops.js";
import { HttpError } from "../src/providers/http.js";

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, "fixtures", "ado", name), "utf8"));
const PAT = "test-pat-value";

function fakeFetch(routes: Record<string, unknown>) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    const route = Object.keys(routes).find((r) => url.includes(r));
    if (!route) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(routes[route]), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { fn, requests };
}

const provider = (fetchFn: ReturnType<typeof fakeFetch>["fn"]) =>
  new AzureDevOpsProvider({ organizationUrl: "https://dev.azure.com/example-org/", project: "YourProject", pat: PAT, fetch: fetchFn });

describe("AzureDevOpsProvider", () => {
  it("maps active pull requests and uses the latest iteration as the push id", async () => {
    const f = fakeFetch({
      "/pullRequests/101/iterations": fixture("iterations-101.json"),
      "/pullRequests/102/iterations": fixture("iterations-102.json"),
      "/pullrequests?searchCriteria.status=active": fixture("pull-requests.json"),
    });
    const prs = await provider(f.fn).listOpenPullRequests("web-api");
    expect(prs).toHaveLength(2);
    expect(prs[0]).toMatchObject({
      id: 101,
      iterationId: "3",
      headCommit: "aaaaaaaa11111111",
      isDraft: false,
      author: "Dana Developer",
      providerData: { projectId: "project-guid-1" },
    });
    expect(prs[1]!.isDraft).toBe(true);
    expect(f.requests[0]!.url).toBe(
      "https://dev.azure.com/example-org/YourProject/_apis/git/repositories/web-api/pullrequests?searchCriteria.status=active&api-version=7.1",
    );
    const auth = (f.requests[0]!.init!.headers as Record<string, string>).Authorization;
    expect(auth).toBe(`Basic ${Buffer.from(`:${PAT}`).toString("base64")}`);
  });

  it("reads threads, dropping deleted comments", async () => {
    const f = fakeFetch({ "/threads": fixture("threads.json") });
    const threads = await provider(f.fn).listThreads({ repository: "web-api", id: 101 } as any);
    expect(threads[0]!.comments[0]!.isSystem).toBe(true);
    expect(threads[1]).toMatchObject({ id: "8", filePath: "/src/payments/client.ts", line: 42 });
    expect(threads[1]!.comments).toHaveLength(1);
  });

  it("creates a thread with one active text comment", async () => {
    const f = fakeFetch({ "/threads": { id: 77 } });
    const id = await provider(f.fn).createThread({ repository: "web-api", id: 101 } as any, "hello");
    expect(id).toBe("77");
    expect(f.requests[0]!.init!.method).toBe("POST");
    expect(JSON.parse(f.requests[0]!.init!.body as string)).toEqual({
      comments: [{ parentCommentId: 0, content: "hello", commentType: 1 }],
      status: "active",
    });
  });

  it("raises an HttpError that never contains the token", async () => {
    const f = fakeFetch({});
    const err = await provider(f.fn).listThreads({ repository: "web-api", id: 1 } as any).catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(404);
    expect(String(err.message)).not.toContain(PAT);
  });
});

describe("summarizePolicies", () => {
  const evals = fixture("policy-evaluations.json").value;

  it("only waits on CI policies, not on human ones like reviewers or work items", () => {
    const s = summarizePolicies(evals, ["build", "status"]);
    expect(s.state).toBe("pending"); // the coverage status check is still running
    expect(s.details).toEqual(["web-api-ci: approved", "code-coverage: running"]);
  });

  it("passes when the relevant policies are done, even if non-blocking ones were rejected", () => {
    const done = evals.map((e: any) => (e.status === "running" ? { ...e, status: "rejected" } : e));
    expect(summarizePolicies(done, ["build", "status"]).state).toBe("passed");
  });

  it("fails on a rejected blocking build, and reports none when nothing applies", () => {
    const failed = evals.map((e: any) => (e.context?.buildDefinitionName ? { ...e, status: "rejected" } : e));
    expect(summarizePolicies(failed, ["build"]).state).toBe("failed");
    expect(summarizePolicies(evals, ["comment requirements"]).state).toBe("none");
  });
});
