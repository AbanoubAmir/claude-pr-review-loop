export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Error carrying the HTTP status; the body is kept for logs only. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`HTTP ${status} from ${redactUrl(url)}`);
  }
}

export function redactUrl(url: string): string {
  return url.replace(/\/\/[^@/]+@/, "//***@");
}

export async function getJson<T>(fetchFn: FetchLike, url: string, headers: Record<string, string>): Promise<T> {
  const res = await fetchFn(url, { headers: { Accept: "application/json", ...headers } });
  if (!res.ok) throw new HttpError(res.status, url, await res.text());
  return (await res.json()) as T;
}

export async function postJson<T>(
  fetchFn: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<T> {
  const res = await fetchFn(url, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new HttpError(res.status, url, await res.text());
  return (await res.json()) as T;
}
