export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolSchema {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  toolChoice?: "auto" | "required" | { type: "function"; function: { name: string } };
  maxTokens: number;
  signal: AbortSignal;
  traceparent?: string;
}

export interface ChatResult {
  message: { content: string | null; toolCalls: ToolCall[] };
  finishReason?: string;
  responseId?: string;
  responseModel?: string;
  deploymentModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  callId?: string;
}

export type ModelErrorKind = "not_configured" | "unauthorized" | "rate_limited" | "budget" | "bad_request" | "unavailable" | "timeout" | "cancelled";

export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  readonly status?: number;

  constructor(kind: ModelErrorKind, message: string, status?: number) {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
    this.status = status;
  }
}

export interface ModelGateway {
  chat(request: ChatRequest): Promise<ChatResult>;
  listModels(signal: AbortSignal): Promise<string[]>;
}

export class LiteLLMGateway implements ModelGateway {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly minIntervalMs: number;
  private nextSlot = 0;

  constructor(options: { baseUrl: string; apiKey?: string; timeoutMs: number; fetch?: typeof fetch; minIntervalMs?: number }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetch ?? fetch;
    this.minIntervalMs = options.minIntervalMs ?? 0;
  }

  /** Spaces model requests from this process at least minIntervalMs apart, to stay under per-minute provider quotas. */
  private async pace(signal: AbortSignal): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const now = Date.now();
    const slot = Math.max(now, this.nextSlot);
    this.nextSlot = slot + this.minIntervalMs;
    const wait = slot - now;
    if (wait <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, wait);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new ModelError("cancelled", "The investigation was cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async listModels(signal: AbortSignal): Promise<string[]> {
    const response = await this.send("/v1/models", { method: "GET" }, signal);
    const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
    return (body.data ?? []).map((model) => String(model.id)).filter(Boolean).sort();
  }

  async chat(request: ChatRequest): Promise<ChatResult> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      max_tokens: request.maxTokens,
    };
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools;
      body.tool_choice = request.toolChoice ?? "auto";
      body.parallel_tool_calls = true;
    }
    const headers: Record<string, string> = {};
    if (request.traceparent) headers.traceparent = request.traceparent;
    await this.pace(request.signal);
    const response = await this.send(
      "/v1/chat/completions",
      { method: "POST", body: JSON.stringify(body), headers },
      request.signal,
    );
    const data = (await response.json()) as {
      id?: string;
      model?: string;
      choices?: Array<{ finish_reason?: string; message?: { content?: string | null; tool_calls?: ToolCall[] } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = data.choices?.[0];
    if (!choice?.message) {
      throw new ModelError("unavailable", "The gateway returned a response without a message");
    }
    return {
      message: {
        content: choice.message.content ?? null,
        toolCalls: (choice.message.tool_calls ?? []).filter((call) => call?.function?.name),
      },
      finishReason: choice.finish_reason,
      responseId: data.id,
      responseModel: data.model,
      deploymentModel: response.headers.get("x-litellm-model-name") || undefined,
      inputTokens: finiteInt(data.usage?.prompt_tokens),
      outputTokens: finiteInt(data.usage?.completion_tokens),
      costUsd: parseCost(response.headers.get("x-litellm-response-cost")),
      callId: response.headers.get("x-litellm-call-id") ?? undefined,
    };
  }

  private async send(
    path: string,
    init: { method: string; body?: string; headers?: Record<string, string> },
    signal: AbortSignal,
  ): Promise<Response> {
    if (!this.apiKey) {
      throw new ModelError("not_configured", "LITELLM_API_KEY is not set, so GitPeek cannot call the LiteLLM gateway");
    }
    if (signal.aborted) throw new ModelError("cancelled", "The investigation was cancelled");
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: init.method,
        body: init.body,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch (error) {
      if (signal.aborted) throw new ModelError("cancelled", "The investigation was cancelled");
      if (timeout.aborted) throw new ModelError("timeout", `The model gateway did not respond within ${this.timeoutMs} ms`);
      throw new ModelError("unavailable", `Could not reach the LiteLLM gateway at ${this.baseUrl}: ${(error as Error).message}`);
    }
    if (response.ok) return response;
    const detail = await errorDetail(response);
    const status = response.status;
    if (status === 401 || status === 403) {
      throw new ModelError("unauthorized", `The LiteLLM gateway rejected GitPeek's key (HTTP ${status}). ${detail}`, status);
    }
    if (status === 429) throw new ModelError("rate_limited", rateLimitMessage(detail), status);
    if (/budget/i.test(detail)) throw new ModelError("budget", `LiteLLM budget exceeded. ${detail}`, status);
    if (status === 400 || status === 404 || status === 422) {
      throw new ModelError("bad_request", `The gateway rejected the request (HTTP ${status}). ${detail}`, status);
    }
    throw new ModelError("unavailable", `The gateway returned HTTP ${status}. ${detail}`, status);
  }
}

export function rateLimitMessage(detail: string): string {
  const quota = /limit:\s*(\d+),\s*model:\s*([\w.:/-]+)/i.exec(detail);
  const perMinute = /per\s*minute/i.test(detail);
  const scope = quota ? ` (limit ${quota[1]} requests${perMinute ? " per minute" : ""} for ${quota[2]})` : "";
  return `The model provider is rate limiting requests${scope}. Wait a minute and ask again, or set GITPEEK_MIN_MODEL_INTERVAL_MS to pace requests.`;
}

async function errorDetail(response: Response): Promise<string> {
  try {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; detail?: unknown };
      const error = parsed.error;
      const message = typeof error === "string" ? error : error?.message ?? parsed.detail ?? text;
      return tidy(String(message));
    } catch {
      return tidy(text);
    }
  } catch {
    return "";
  }
}

function tidy(text: string): string {
  return text
    .replace(/(litellm\.\w+Error:\s*)+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
}

function finiteInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

export function parseCost(header: string | null): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const value = Number(header);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}
