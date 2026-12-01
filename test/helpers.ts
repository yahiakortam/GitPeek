import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { GitHubClient } from "../server/github/client.ts";
import type { ChatRequest, ChatResult, ModelGateway, ToolCall } from "../server/llm/litellm.ts";
import { type Config, testConfig } from "../server/config.ts";
import { RunManager } from "../server/runs.ts";
import { Store } from "../server/store.ts";
import { Redactor } from "../server/telemetry/redact.ts";
import { Telemetry } from "../server/telemetry/tracing.ts";

export const SHA = "0123456789abcdef0123456789abcdef01234567";

export interface FakeRepo {
  files: Record<string, string>;
  issues?: Array<Record<string, unknown>>;
  apiOverrides?: (url: URL) => Response | undefined;
}

export function fakeGitHubFetch(latencyMs: number, repos: Record<string, FakeRepo>): typeof fetch & { calls: string[] } {
  const calls: string[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(url.href);
    if (latencyMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, latencyMs);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", "x-ratelimit-remaining": "55", "x-ratelimit-limit": "60", ...headers },
      });
    if (url.hostname === "raw.example") {
      const [, owner, repo, , ...rest] = url.pathname.split("/");
      const data = repos[`${owner}/${repo}`];
      const path = rest.map(decodeURIComponent).join("/");
      const text = data?.files[path];
      return text === undefined ? new Response("404", { status: 404 }) : new Response(text, { status: 200 });
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "repos") {
      const slug = `${parts[1]}/${parts[2]}`;
      const data = repos[slug];
      const override = data?.apiOverrides?.(url);
      if (override) return override;
      if (!data) return json({ message: "Not Found" }, 404);
      const rest = parts.slice(3);
      if (rest.length === 0) {
        return json({ full_name: slug, description: "fixture", default_branch: "main", html_url: `https://github.com/${slug}`, private: false, stargazers_count: 1, topics: [] });
      }
      if (rest[0] === "commits") return json({ sha: SHA });
      if (rest[0] === "git" && rest[1] === "trees") {
        const dirs = new Set<string>();
        for (const path of Object.keys(data.files)) {
          const segments = path.split("/");
          for (let index = 1; index < segments.length; index += 1) dirs.add(segments.slice(0, index).join("/"));
        }
        return json({
          tree: [
            ...[...dirs].map((path) => ({ path, type: "tree" })),
            ...Object.entries(data.files).map(([path, text]) => ({ path, type: "blob", size: text.length })),
          ],
          truncated: false,
        });
      }
      if (rest[0] === "issues" && rest.length === 2) {
        const issue = data.issues?.find((item) => String(item.number) === rest[1]);
        return issue ? json(issue) : json({ message: "Not Found" }, 404);
      }
      if (rest[0] === "issues" && rest[2] === "comments") return json([]);
    }
    if (parts[0] === "search" && parts[1] === "issues") {
      const q = url.searchParams.get("q") ?? "";
      const slug = /repo:(\S+)/.exec(q)?.[1] ?? "";
      const items = repos[slug]?.issues ?? [];
      return json({ total_count: items.length, incomplete_results: false, items });
    }
    return json({ message: `unhandled ${url.pathname}` }, 500);
  };
  return Object.assign(impl as typeof fetch, { calls });
}

export type Script = (request: ChatRequest, index: number) => ChatResult | Promise<ChatResult>;

export class ScriptedGateway implements ModelGateway {
  readonly requests: ChatRequest[] = [];
  private readonly script: Script;

  constructor(script: Script) {
    this.script = script;
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    return this.script(request, this.requests.length - 1);
  }

  async listModels(): Promise<string[]> {
    return ["gitpeek-default"];
  }
}

let callCounter = 0;
export function toolCall(name: string, args: Record<string, unknown>): ToolCall {
  callCounter += 1;
  return { id: `call_${callCounter}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

export function reply(calls: ToolCall[], extra: Partial<ChatResult> = {}): ChatResult {
  return {
    message: { content: null, toolCalls: calls },
    finishReason: calls.length ? "tool_calls" : "stop",
    responseId: `chatcmpl-${callCounter}`,
    responseModel: "fixture-model",
    inputTokens: 100,
    outputTokens: 20,
    costUsd: 0.0001,
    ...extra,
  };
}

export function report(overrides: Record<string, unknown> = {}): ToolCall {
  return toolCall("submit_report", {
    summary: "Summary",
    answer: "Answer citing [S1].",
    evidence_claims: [{ text: "login returns true", sources: ["S1"], quote: "return true;" }],
    inferences: [],
    unresolved: [],
    reproduction_steps: [],
    coverage_notes: [],
    ...overrides,
  });
}

export interface Harness {
  config: Config;
  store: Store;
  runs: RunManager;
  gateway: ScriptedGateway;
  github: GitHubClient;
  telemetry: Telemetry;
  exporter: InMemorySpanExporter;
  fetch: ReturnType<typeof fakeGitHubFetch>;
  spans: () => ReadableSpan[];
}

export function harness(options: {
  repos?: Record<string, FakeRepo>;
  script: Script;
  config?: Partial<Config>;
  storePath?: string;
  secrets?: string[];
  githubToken?: string;
  githubLatencyMs?: number;
}): Harness {
  const config = testConfig({
    GITHUB_API_URL: "https://api.example",
    GITHUB_RAW_URL: "https://raw.example",
    LITELLM_API_KEY: "sk-test-gateway-key-123456",
    GITPEEK_TELEMETRY: "on",
    ...options.config,
  });
  const fetchImpl = fakeGitHubFetch(options.githubLatencyMs ?? 0, options.repos ?? { "acme/widget": { files: { "README.md": "# Widget\nHello\n", "src/auth.ts": "export function login() {\n  return true;\n}\n" } } });
  const github = new GitHubClient({ apiUrl: config.GITHUB_API_URL, rawUrl: config.GITHUB_RAW_URL, timeoutMs: 2000, fetch: fetchImpl, token: options.githubToken });
  const exporter = new InMemorySpanExporter();
  const telemetry = new Telemetry({
    enabled: true,
    endpoint: "http://lens.invalid/v1/traces",
    serviceVersion: "test",
    redactor: new Redactor([config.LITELLM_API_KEY, ...(options.secrets ?? [])]),
    exporter,
    processorFactory: (tracking) => new SimpleSpanProcessor({ exporter: tracking }),
  });
  const store = new Store(options.storePath ?? ":memory:");
  const gateway = new ScriptedGateway(options.script);
  const runs = new RunManager({ config, store, github, gateway, telemetry });
  return { config, store, runs, gateway, github, telemetry, exporter, fetch: fetchImpl, spans: () => exporter.getFinishedSpans() };
}

export async function ask(h: Harness, repo: string, question: string, investigationId?: string) {
  const [owner, name] = repo.split("/");
  const investigation = investigationId
    ? h.store.getInvestigation(investigationId)!
    : h.store.createInvestigation({ owner, repo: name, title: question });
  const turn = h.store.createTurn(investigation.id, question);
  h.runs.start(turn, "gitpeek-default");
  await h.runs.wait(turn.id);
  return { investigation, turn: h.store.getTurn(turn.id)! };
}
