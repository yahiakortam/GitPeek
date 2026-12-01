import { describe, expect, it } from "vitest";
import { GitHubClient, GitHubError } from "../server/github/client.ts";
import { ask, harness, reply, report, toolCall } from "./helpers.ts";

const signal = new AbortController().signal;

function client(response: () => Response) {
  return new GitHubClient({ apiUrl: "https://api.example", rawUrl: "https://raw.example", timeoutMs: 1000, fetch: (async () => response()) as typeof fetch });
}

describe("GitHub access", () => {
  it("reads large files in windows and tells the model where to continue", async () => {
    const big = Array.from({ length: 1000 }, (_, index) => `line ${index + 1}`).join("\n");
    const h = harness({
      repos: { "acme/widget": { files: { "big.ts": big } } },
      script: (_request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "big.ts" }), toolCall("read_file", { path: "big.ts", start_line: 990, end_line: 2000 })])
          : reply([report({ evidence_claims: [] })]),
    });
    const { investigation } = await ask(h, "acme/widget", "q?");
    const tools = h.gateway.requests[1].messages.filter((message) => message.role === "tool").map((message) => message.content);

    expect(tools[0]).toContain("lines 1-300 of 1000");
    expect(tools[0]).toContain("Call read_file with start_line=301");
    expect(tools[0]).not.toContain("301: line 301");
    expect(tools[1]).toContain("lines 990-1000 of 1000");
    expect(h.store.listSources(investigation.id).map((source) => [source.startLine, source.endLine])).toEqual([[1, 300], [990, 1000]]);
  });

  it("stops downloading files beyond the size cap and marks them truncated", async () => {
    const github = client(() => new Response("a\n".repeat(5000)));
    const file = await github.getRawFile({ owner: "a", repo: "b" }, "sha", "x.txt", 1000, signal);
    expect(file.truncated).toBe(true);
    expect(file.text.length).toBeLessThanOrEqual(1000);
    expect(file.text.endsWith("\n")).toBe(true);
  });

  it("detects binary files instead of passing bytes to the model", async () => {
    const github = client(() => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])));
    const file = await github.getRawFile({ owner: "a", repo: "b" }, "sha", "logo.png", 1000, signal);
    expect(file).toMatchObject({ binary: true, text: "" });
  });

  it.each([
    [new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" } }), "rate_limited"],
    [new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 }), "auth_required"],
    [new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }), "not_found"],
    [new Response("oops", { status: 502 }), "unavailable"],
  ])("classifies GitHub failures (%#)", async (response, kind) => {
    const github = client(() => response.clone());
    await expect(github.getRepo({ owner: "a", repo: "b" }, signal)).rejects.toMatchObject({ kind });
  });

  it("lets a second caller finish a shared cached request after the first caller cancels", async () => {
    const calls: string[] = [];
    const github = new GitHubClient({
      apiUrl: "https://api.example",
      rawUrl: "https://raw.example",
      timeoutMs: 1000,
      fetch: ((url: string, init: RequestInit) => {
        calls.push(url);
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response(JSON.stringify({ full_name: "a/b", default_branch: "main" }))), 30);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }) as unknown as typeof fetch,
    });
    const first = new AbortController();
    const second = new AbortController();
    const cancelled = github.getRepo({ owner: "a", repo: "b" }, first.signal);
    const kept = github.getRepo({ owner: "a", repo: "b" }, second.signal);
    first.abort();

    await expect(cancelled).rejects.toMatchObject({ kind: "cancelled" });
    await expect(kept).resolves.toMatchObject({ fullName: "a/b", defaultBranch: "main" });
    expect(calls).toHaveLength(1);
    await expect(github.getRepo({ owner: "a", repo: "b" }, new AbortController().signal)).resolves.toMatchObject({ fullName: "a/b" });
    expect(calls).toHaveLength(1);
  });

  it("refuses private repositories", async () => {
    const github = client(() => new Response(JSON.stringify({ private: true, full_name: "a/b", default_branch: "main" })));
    await expect(github.getRepo({ owner: "a", repo: "b" }, signal)).rejects.toBeInstanceOf(GitHubError);
  });

  it("explains that code search needs a token instead of failing silently", async () => {
    const github = client(() => new Response("{}"));
    await expect(github.searchCode({ owner: "a", repo: "b" }, "auth", signal)).rejects.toMatchObject({ kind: "auth_required" });
  });

  it("keeps GitHub credentials out of raw file downloads", async () => {
    const seen: Array<Record<string, string>> = [];
    const github = new GitHubClient({
      apiUrl: "https://api.example",
      rawUrl: "https://raw.example",
      timeoutMs: 1000,
      token: "ghp_secretsecretsecretsecretsecret1234",
      fetch: (async (_url: string, init: RequestInit) => {
        seen.push(init.headers as Record<string, string>);
        return new Response("ok");
      }) as unknown as typeof fetch,
    });
    await github.getRawFile({ owner: "a", repo: "b" }, "sha", "x", 100, signal);
    expect(seen[0].Authorization).toBeUndefined();
  });
});
