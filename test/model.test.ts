import { describe, expect, it } from "vitest";
import { LiteLLMGateway, ModelError } from "../server/llm/litellm.ts";
import { splitCitationGroups } from "../server/agent/report.ts";
import { ask, harness, reply, report, toolCall } from "./helpers.ts";

const okBody = JSON.stringify({ id: "x", model: "m", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });

describe("model gateway client", () => {
  it("turns a provider quota error into a short, actionable message (simulated 429 shaped like a real Gemini response)", async () => {
    const providerBody = JSON.stringify({
      error: {
        message:
          'litellm.RateLimitError: litellm.RateLimitError: geminiException - {\n "error": {\n "code": 429,\n "message": "You exceeded your current quota. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, model: gemini-3.5-flash-lite, description: Generate content requests per minute limit exceeded on Free Tier."',
      },
    });
    const gateway = new LiteLLMGateway({ baseUrl: "http://gw", apiKey: "k", timeoutMs: 1000, fetch: (async () => new Response(providerBody, { status: 429 })) as typeof fetch });
    const error = await gateway.chat({ model: "m", messages: [], maxTokens: 10, signal: new AbortController().signal }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).kind).toBe("rate_limited");
    expect((error as ModelError).message).toBe(
      "The model provider is rate limiting requests (limit 15 requests per minute for gemini-3.5-flash-lite). Wait a minute and ask again, or set GITPEEK_MIN_MODEL_INTERVAL_MS to pace requests.",
    );
  });

  it("paces requests when a minimum interval is configured, and cancelling stops the wait", async () => {
    const started: number[] = [];
    const gateway = new LiteLLMGateway({
      baseUrl: "http://gw",
      apiKey: "k",
      timeoutMs: 1000,
      minIntervalMs: 80,
      fetch: (async () => {
        started.push(Date.now());
        return new Response(okBody);
      }) as typeof fetch,
    });
    const request = { model: "m", messages: [], maxTokens: 10, signal: new AbortController().signal };
    await gateway.chat(request);
    await gateway.chat(request);
    expect(started[1] - started[0]).toBeGreaterThanOrEqual(75);

    const controller = new AbortController();
    const waiting = gateway.chat({ ...request, signal: controller.signal });
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ kind: "cancelled" });
    expect(started).toHaveLength(2);
  });
});

describe("model identity", () => {
  it("reports the concrete deployment model from LiteLLM's x-litellm-model-name header, not just the alias", async () => {
    const gateway = new LiteLLMGateway({
      baseUrl: "http://gw",
      apiKey: "k",
      timeoutMs: 1000,
      fetch: (async () =>
        new Response(okBody.replace('"model":"m"', '"model":"gitpeek-default"'), {
          headers: { "x-litellm-model-name": "gemini/gemini-3.5-flash-lite", "x-litellm-response-cost": "0.00245203", "x-litellm-call-id": "c1" },
        })) as typeof fetch,
    });
    const result = await gateway.chat({ model: "gitpeek-default", messages: [], maxTokens: 10, signal: new AbortController().signal });
    expect(result).toMatchObject({ responseModel: "gitpeek-default", deploymentModel: "gemini/gemini-3.5-flash-lite", costUsd: 0.00245203, callId: "c1" });
  });

  it("records the deployment model on the chat span and in usage", async () => {
    const h = harness({ script: () => reply([report({ evidence_claims: [] })], { responseModel: "gitpeek-default", deploymentModel: "gemini/gemini-3.5-flash-lite" }) });
    const { turn } = await ask(h, "acme/widget", "q?");
    const chat = h.spans().find((span) => span.name.startsWith("chat "))!;
    expect(chat.attributes["gen_ai.response.model"]).toBe("gemini/gemini-3.5-flash-lite");
    expect(chat.attributes["gitpeek.litellm.model_alias"]).toBe("gitpeek-default");
    expect(turn.usage.model).toBe("gemini/gemini-3.5-flash-lite");
  });
});

describe("grouped citations", () => {
  it("closes a code fence that the model followed with a citation on the same line (seen in a real run)", () => {
    const answer = "```rust\nlet x = 1;\n``` [S14]\n\nIts handler [S18].";
    expect(splitCitationGroups(answer)).toBe("```rust\nlet x = 1;\n```\n\n[S14]\n\nIts handler [S18].");
  });

  it("splits [S1, S3] into individual citations", () => {
    expect(splitCitationGroups("see [S1, S3] and [S2;S4] but not [S5]")).toBe("see [S1][S3] and [S2][S4] but not [S5]");
  });

  it("checks every ID in a grouped citation, removing the ones never retrieved (as written by a real model run)", async () => {
    const h = harness({
      script: (_request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "src/auth.ts" }), toolCall("read_file", { path: "README.md" })])
          : reply([report({ answer: "Login and docs [S1, S2, S9].", evidence_claims: [{ text: "login returns true [S1, S7]", sources: [], quote: "return true;" }] })]),
    });
    const { turn } = await ask(h, "acme/widget", "q?");

    expect(turn.report?.answer).toBe("Login and docs [S1][S2].");
    expect(turn.report?.removedCitations).toEqual(["S7", "S9"]);
    expect(turn.report?.quotedClaims).toEqual([{ text: "login returns true [S1]", sources: ["S1"], quote: "return true;" }]);
  });
});
