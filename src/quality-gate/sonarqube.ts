import { HttpError, getJson, type FetchLike } from "../providers/http.js";
import type { QualityGateResult } from "../types.js";

export interface QualityGate {
  check(projectKey: string, pullRequestId: number): Promise<QualityGateResult>;
}

export interface SonarQubeOptions {
  url: string;
  /** User token with "Browse" permission on the project. */
  token: string;
  fetch?: FetchLike;
}

/** Reads the quality gate of a pull-request analysis from SonarQube's web API. */
export class SonarQubeGate implements QualityGate {
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: SonarQubeOptions) {
    this.fetchFn = options.fetch ?? ((url, init) => fetch(url, init));
  }

  async check(projectKey: string, pullRequestId: number): Promise<QualityGateResult> {
    const url =
      `${this.options.url.replace(/\/+$/, "")}/api/qualitygates/project_status` +
      `?projectKey=${encodeURIComponent(projectKey)}&pullRequest=${pullRequestId}`;
    try {
      const body = await getJson<{ projectStatus: { status: string } }>(this.fetchFn, url, {
        Authorization: `Bearer ${this.options.token}`,
      });
      return mapGateStatus(body.projectStatus.status);
    } catch (err) {
      // No analysis for this PR yet: the scanner runs after the build, so keep waiting.
      if (err instanceof HttpError && err.status === 404) return { state: "pending", detail: "no analysis yet" };
      throw err;
    }
  }
}

export function mapGateStatus(status: string): QualityGateResult {
  switch (status) {
    case "OK":
    case "WARN":
      return { state: "passed", detail: `quality gate ${status}` };
    case "ERROR":
      return { state: "failed", detail: "quality gate ERROR" };
    default:
      return { state: "pending", detail: `quality gate ${status}` };
  }
}
