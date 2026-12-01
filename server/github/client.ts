import type { RepoRef } from "./repoUrl.ts";

export type GitHubErrorKind =
  | "not_found"
  | "rate_limited"
  | "auth_required"
  | "forbidden"
  | "unavailable"
  | "invalid_request"
  | "timeout"
  | "cancelled";

export class GitHubError extends Error {
  readonly kind: GitHubErrorKind;
  readonly status?: number;
  readonly resetAt?: string;

  constructor(kind: GitHubErrorKind, message: string, details: { status?: number; resetAt?: string } = {}) {
    super(message);
    this.kind = kind;
    this.status = details.status;
    this.resetAt = details.resetAt;
  }
}

export interface GitHubClientOptions {
  apiUrl: string;
  rawUrl: string;
  token?: string;
  timeoutMs: number;
  fetch?: typeof fetch;
}

export interface RateLimitSnapshot {
  remaining?: number;
  limit?: number;
  resetAt?: string;
  resource?: string;
}

export interface RepoInfo {
  fullName: string;
  description: string | null;
  defaultBranch: string;
  htmlUrl: string;
  isPrivate: boolean;
  archived: boolean;
  stars: number;
  language: string | null;
  license: string | null;
  topics: string[];
  openIssues: number;
  pushedAt: string | null;
  hasDiscussions: boolean;
}

export interface TreeEntry {
  path: string;
  type: "blob" | "tree" | "commit";
  size?: number;
}

export interface Tree {
  entries: TreeEntry[];
  truncated: boolean;
}

export interface RawFile {
  text: string;
  bytes: number;
  truncated: boolean;
  binary: boolean;
}

type Json = Record<string, unknown>;

const MAX_CACHE_ENTRIES = 300;

export class GitHubClient {
  readonly authenticated: boolean;
  private readonly options: GitHubClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly cache = new Map<string, Promise<unknown>>();
  rateLimit: RateLimitSnapshot = {};
  requestCount = 0;

  constructor(options: GitHubClientOptions) {
    this.options = options;
    this.authenticated = Boolean(options.token);
    this.fetchImpl = options.fetch ?? fetch;
  }

  async getRepo(ref: RepoRef, signal: AbortSignal): Promise<RepoInfo> {
    const data = (await this.api(`/repos/${enc(ref.owner)}/${enc(ref.repo)}`, signal)) as Json;
    if (data.private === true) {
      throw new GitHubError("forbidden", "GitPeek only investigates public repositories");
    }
    const license = data.license as Json | null;
    return {
      fullName: String(data.full_name),
      description: (data.description as string | null) ?? null,
      defaultBranch: String(data.default_branch),
      htmlUrl: String(data.html_url),
      isPrivate: Boolean(data.private),
      archived: Boolean(data.archived),
      stars: Number(data.stargazers_count ?? 0),
      language: (data.language as string | null) ?? null,
      license: license ? String(license.spdx_id ?? license.name ?? "") || null : null,
      topics: Array.isArray(data.topics) ? data.topics.map(String) : [],
      openIssues: Number(data.open_issues_count ?? 0),
      pushedAt: (data.pushed_at as string | null) ?? null,
      hasDiscussions: Boolean(data.has_discussions),
    };
  }

  async resolveCommit(ref: RepoRef, branch: string, signal: AbortSignal): Promise<string> {
    const data = (await this.api(`/repos/${enc(ref.owner)}/${enc(ref.repo)}/commits/${enc(branch)}`, signal, {
      cache: false,
    })) as Json;
    const sha = String(data.sha ?? "");
    if (!/^[0-9a-f]{40}$/.test(sha)) {
      throw new GitHubError("unavailable", "GitHub did not return a commit SHA for the default branch");
    }
    return sha;
  }

  async getTree(ref: RepoRef, sha: string, signal: AbortSignal): Promise<Tree> {
    const data = (await this.api(
      `/repos/${enc(ref.owner)}/${enc(ref.repo)}/git/trees/${enc(sha)}?recursive=1`,
      signal,
    )) as Json;
    const entries = Array.isArray(data.tree)
      ? (data.tree as Json[]).map((entry) => ({
          path: String(entry.path),
          type: entry.type as TreeEntry["type"],
          size: typeof entry.size === "number" ? entry.size : undefined,
        }))
      : [];
    return { entries, truncated: Boolean(data.truncated) };
  }

  async getRawFile(ref: RepoRef, sha: string, path: string, maxBytes: number, signal: AbortSignal): Promise<RawFile> {
    const url = `${this.options.rawUrl.replace(/\/+$/, "")}/${enc(ref.owner)}/${enc(ref.repo)}/${sha}/${path
      .split("/")
      .map(enc)
      .join("/")}`;
    const response = await this.send(url, signal, {}, false);
    if (response.status === 404) {
      throw new GitHubError("not_found", `File not found at this commit: ${path}`, { status: 404 });
    }
    if (!response.ok) {
      throw new GitHubError("unavailable", `Could not download ${path} (HTTP ${response.status})`, {
        status: response.status,
      });
    }
    const { bytes, data, truncated } = await readCapped(response, maxBytes);
    const binary = data.subarray(0, Math.min(data.length, 8000)).includes(0);
    return {
      text: binary ? "" : new TextDecoder("utf-8", { fatal: false }).decode(data),
      bytes,
      truncated,
      binary,
    };
  }

  async searchCode(ref: RepoRef, query: string, signal: AbortSignal): Promise<{ total: number; items: Json[] }> {
    if (!this.authenticated) {
      throw new GitHubError(
        "auth_required",
        "GitHub code search requires a GITHUB_TOKEN. Use find_files and read_file instead, or configure a token",
      );
    }
    const q = `${query} repo:${ref.owner}/${ref.repo}`;
    const data = (await this.api(`/search/code?q=${encodeURIComponent(q)}&per_page=20`, signal, {
      accept: "application/vnd.github.text-match+json",
    })) as Json;
    return { total: Number(data.total_count ?? 0), items: (data.items as Json[]) ?? [] };
  }

  async searchIssues(
    ref: RepoRef,
    query: string,
    kind: "issue" | "pr" | "any",
    state: "open" | "closed" | "any",
    signal: AbortSignal,
  ): Promise<{ total: number; incomplete: boolean; items: Json[] }> {
    const qualifiers = [`repo:${ref.owner}/${ref.repo}`];
    if (kind === "issue") qualifiers.push("is:issue");
    if (kind === "pr") qualifiers.push("is:pr");
    if (state !== "any") qualifiers.push(`state:${state}`);
    const q = `${query} ${qualifiers.join(" ")}`.trim();
    const data = (await this.api(`/search/issues?q=${encodeURIComponent(q)}&per_page=15`, signal)) as Json;
    return {
      total: Number(data.total_count ?? 0),
      incomplete: Boolean(data.incomplete_results),
      items: (data.items as Json[]) ?? [],
    };
  }

  async getIssue(ref: RepoRef, number: number, signal: AbortSignal): Promise<Json> {
    return (await this.api(`/repos/${enc(ref.owner)}/${enc(ref.repo)}/issues/${number}`, signal)) as Json;
  }

  async getIssueComments(
    ref: RepoRef,
    number: number,
    maxComments: number,
    signal: AbortSignal,
  ): Promise<{ comments: Json[]; complete: boolean }> {
    const comments: Json[] = [];
    const perPage = 50;
    for (let page = 1; comments.length < maxComments; page += 1) {
      const batch = (await this.api(
        `/repos/${enc(ref.owner)}/${enc(ref.repo)}/issues/${number}/comments?per_page=${perPage}&page=${page}`,
        signal,
      )) as Json[];
      comments.push(...batch);
      if (batch.length < perPage) {
        return { comments: comments.slice(0, maxComments), complete: comments.length <= maxComments };
      }
    }
    return { comments: comments.slice(0, maxComments), complete: false };
  }

  async getPull(ref: RepoRef, number: number, signal: AbortSignal): Promise<Json> {
    return (await this.api(`/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${number}`, signal)) as Json;
  }

  async getPullFiles(ref: RepoRef, number: number, signal: AbortSignal): Promise<Json[]> {
    return (await this.api(
      `/repos/${enc(ref.owner)}/${enc(ref.repo)}/pulls/${number}/files?per_page=100`,
      signal,
    )) as Json[];
  }

  async listReleases(ref: RepoRef, signal: AbortSignal): Promise<Json[]> {
    return (await this.api(`/repos/${enc(ref.owner)}/${enc(ref.repo)}/releases?per_page=15`, signal)) as Json[];
  }

  async compare(ref: RepoRef, base: string, head: string, signal: AbortSignal): Promise<Json> {
    return (await this.api(
      `/repos/${enc(ref.owner)}/${enc(ref.repo)}/compare/${enc(base)}...${enc(head)}?per_page=1`,
      signal,
    )) as Json;
  }

  async searchDiscussions(ref: RepoRef, query: string, signal: AbortSignal): Promise<Json[]> {
    if (!this.authenticated) {
      throw new GitHubError(
        "auth_required",
        "GitHub Discussions search uses the GraphQL API, which requires a GITHUB_TOKEN",
      );
    }
    const body = JSON.stringify({
      query: `query($q: String!) { search(query: $q, type: DISCUSSION, first: 10) { discussionCount nodes { ... on Discussion { number title url createdAt answerChosenAt bodyText comments { totalCount } category { name } } } } }`,
      variables: { q: `${query} repo:${ref.owner}/${ref.repo}` },
    });
    const data = (await this.api("/graphql", signal, { method: "POST", body, cache: false })) as Json;
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      const first = data.errors[0] as Json;
      throw new GitHubError("unavailable", `GitHub GraphQL error: ${String(first.message ?? "unknown")}`);
    }
    const search = ((data.data as Json | undefined)?.search ?? {}) as Json;
    return (search.nodes as Json[]) ?? [];
  }

  private async api(
    path: string,
    signal: AbortSignal,
    options: { accept?: string; method?: string; body?: string; cache?: boolean } = {},
  ): Promise<unknown> {
    const url = `${this.options.apiUrl.replace(/\/+$/, "")}${path}`;
    const cacheable = options.cache !== false && (options.method ?? "GET") === "GET";
    if (!cacheable) return this.fetchJson(url, signal, options);
    let shared = this.cache.get(url);
    if (!shared) {
      shared = this.fetchJson(url, null, options);
      this.cache.set(url, shared);
      shared.catch(() => this.cache.delete(url));
      if (this.cache.size > MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    }
    return untilCancelled(shared, signal);
  }

  private async fetchJson(
    url: string,
    signal: AbortSignal | null,
    options: { accept?: string; method?: string; body?: string },
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Accept: options.accept ?? "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (options.body) headers["Content-Type"] = "application/json";
    const response = await this.send(url, signal, { headers, method: options.method, body: options.body }, true);
    this.captureRateLimit(response);
    if (response.ok) {
      return response.json();
    }
    throw await this.errorFor(response);
  }

  private async send(
    url: string,
    signal: AbortSignal | null,
    init: { headers?: Record<string, string>; method?: string; body?: string },
    withAuth: boolean,
  ): Promise<Response> {
    if (signal?.aborted) {
      throw new GitHubError("cancelled", "The investigation was cancelled");
    }
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const headers: Record<string, string> = { "User-Agent": "GitPeek", ...(init.headers ?? {}) };
    if (withAuth && this.options.token) headers.Authorization = `Bearer ${this.options.token}`;
    this.requestCount += 1;
    try {
      return await this.fetchImpl(url, {
        method: init.method ?? "GET",
        headers,
        body: init.body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: "follow",
      });
    } catch (error) {
      if (signal?.aborted) throw new GitHubError("cancelled", "The investigation was cancelled");
      if (timeout.aborted) {
        throw new GitHubError("timeout", `GitHub did not respond within ${this.options.timeoutMs} ms`);
      }
      throw new GitHubError("unavailable", `Could not reach GitHub: ${(error as Error).message}`);
    }
  }

  private captureRateLimit(response: Response): void {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const limit = response.headers.get("x-ratelimit-limit");
    const reset = response.headers.get("x-ratelimit-reset");
    if (remaining === null) return;
    this.rateLimit = {
      remaining: Number(remaining),
      limit: limit === null ? undefined : Number(limit),
      resetAt: reset === null ? undefined : new Date(Number(reset) * 1000).toISOString(),
      resource: response.headers.get("x-ratelimit-resource") ?? undefined,
    };
  }

  private async errorFor(response: Response): Promise<GitHubError> {
    let message = "";
    try {
      const body = (await response.json()) as Json;
      message = String(body.message ?? "");
    } catch {
      message = "";
    }
    const status = response.status;
    const remaining = response.headers.get("x-ratelimit-remaining");
    const reset = response.headers.get("x-ratelimit-reset");
    const resetAt = reset ? new Date(Number(reset) * 1000).toISOString() : undefined;
    if (status === 429 || ((status === 403 || status === 429) && (remaining === "0" || /rate limit/i.test(message)))) {
      const hint = this.authenticated ? "" : " Adding a GITHUB_TOKEN raises the limit";
      return new GitHubError(
        "rate_limited",
        `GitHub rate limit reached${resetAt ? ` until ${resetAt}` : ""}.${hint}`,
        { status, resetAt },
      );
    }
    if (status === 401) {
      return new GitHubError("auth_required", "GitHub rejected the configured token (HTTP 401)", { status });
    }
    if (status === 404) {
      return new GitHubError("not_found", "Not found on GitHub (it may be private, renamed, or deleted)", { status });
    }
    if (status === 403) {
      return new GitHubError("forbidden", `GitHub refused the request: ${message || "forbidden"}`, { status });
    }
    if (status === 422) {
      return new GitHubError("invalid_request", `GitHub could not process the request: ${message}`, { status });
    }
    return new GitHubError("unavailable", `GitHub returned HTTP ${status}${message ? `: ${message}` : ""}`, {
      status,
    });
  }
}

function untilCancelled<T>(shared: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new GitHubError("cancelled", "The investigation was cancelled"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new GitHubError("cancelled", "The investigation was cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

async function readCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: number; data: Uint8Array; truncated: boolean }> {
  const declared = Number(response.headers.get("content-length") ?? "NaN");
  if (!response.body) {
    return { bytes: 0, data: new Uint8Array(), truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - received;
    if (value.length > room) {
      chunks.push(value.subarray(0, Math.max(room, 0)));
      received += Math.max(room, 0);
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    received += value.length;
  }
  const data = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  if (truncated) {
    const end = data.lastIndexOf(10);
    const trimmed = end > 0 ? data.subarray(0, end + 1) : data;
    return { bytes: Number.isFinite(declared) ? declared : received, data: trimmed, truncated };
  }
  return { bytes: received, data, truncated };
}
