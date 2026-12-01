import { describe, expect, it } from "vitest";
import { ExportResultCode } from "@opentelemetry/core";
import { SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace";
import { Redactor } from "../server/telemetry/redact.ts";
import { Telemetry } from "../server/telemetry/tracing.ts";
import { ask, harness, reply, report, toolCall } from "./helpers.ts";

const byName = (spans: ReadableSpan[], prefix: string) => spans.filter((span) => span.name.startsWith(prefix));

describe("Lens telemetry", () => {
  it("records one coherent trace per question with model and tool spans under the agent span", async () => {
    const h = harness({
      script: (_request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "src/auth.ts" }), toolCall("list_directory", { path: "src" })], { inputTokens: 1200, outputTokens: 40, costUsd: 0.0021, callId: "call-a" })
          : reply([report()], { inputTokens: 1500, outputTokens: 300, costUsd: undefined }),
    });
    const { investigation, turn } = await ask(h, "acme/widget", "Where is auth?");
    const spans = h.spans();

    const [root] = byName(spans, "invoke_agent");
    const chats = byName(spans, "chat ");
    const tools = byName(spans, "execute_tool ");
    expect(spans).toHaveLength(1 + 2 + 2);
    expect(chats).toHaveLength(2);
    expect(tools.map((span) => span.attributes["gen_ai.tool.name"])).toEqual(["read_file", "list_directory"]);

    const traceId = root.spanContext().traceId;
    expect(turn.traceId).toBe(traceId);
    for (const span of [...chats, ...tools]) {
      expect(span.spanContext().traceId).toBe(traceId);
      expect(span.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    }
    for (const span of spans) {
      expect(span.attributes["session.id"]).toBe(investigation.id);
      expect(span.attributes["gen_ai.agent.name"]).toBe("gitpeek");
    }
    expect(root.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
    expect(root.attributes.git_commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(root.attributes["gitpeek.model_calls"]).toBe(2);
    expect(root.attributes["gitpeek.tool_calls"]).toBe(2);
    expect(JSON.parse(String(root.attributes["gen_ai.input.messages"]))[0].parts[0].content).toBe("Where is auth?");

    expect(chats[0].attributes["gen_ai.usage.input_tokens"]).toBe(1200);
    expect(chats[0].attributes["gitpeek.litellm.response_cost_usd"]).toBe(0.0021);
    expect(chats[0].attributes["litellm.call_id"]).toBe("call-a");
    expect(chats[1].attributes["gitpeek.litellm.response_cost_usd"]).toBeUndefined();
    expect(turn.usage).toMatchObject({ modelCalls: 2, toolCalls: 2, inputTokens: 2700, outputTokens: 340, costUsd: 0.0021 });

    const toolCallIds = JSON.parse(String(chats[0].attributes["gen_ai.output.messages"]))[0].parts.map((part: { id: string }) => part.id);
    expect(tools.map((span) => span.attributes["gen_ai.tool.call.id"])).toEqual(toolCallIds);
    expect(tools[0].attributes["gitpeek.sources"]).toEqual(["S1"]);
    expect(String(tools[0].attributes["gen_ai.tool.call.result"])).toContain("export function login");
  });

  it("leaves token usage absent when the gateway does not report it instead of recording zero", async () => {
    const h = harness({ script: () => reply([report({ evidence_claims: [] })], { inputTokens: undefined, outputTokens: undefined, costUsd: undefined }) });
    const { turn } = await ask(h, "acme/widget", "q?");
    const [chat] = byName(h.spans(), "chat ");

    expect(chat.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
    expect(chat.attributes["gen_ai.usage.output_tokens"]).toBeUndefined();
    expect(chat.attributes["gitpeek.usage.reported"]).toBe(false);
    expect(turn.usage.inputTokens).toBeNull();
    expect(turn.usage.costUsd).toBeNull();
  });

  it("gives follow-up questions their own trace in the same Lens session", async () => {
    const h = harness({ script: () => reply([report({ evidence_claims: [] })]) });
    const first = await ask(h, "acme/widget", "one?");
    const second = await ask(h, "acme/widget", "two?", first.investigation.id);
    const roots = byName(h.spans(), "invoke_agent");

    expect(roots).toHaveLength(2);
    expect(new Set(roots.map((span) => span.spanContext().traceId)).size).toBe(2);
    expect(roots.map((span) => span.attributes["session.id"])).toEqual([first.investigation.id, first.investigation.id]);
    expect(roots.map((span) => span.attributes["gitpeek.turn.seq"])).toEqual([1, 2]);
    expect(second.turn.traceId).toBe(roots[1].spanContext().traceId);
  });

  it("marks failed questions and failed tools as errors", async () => {
    const h = harness({
      script: (_request, index) => {
        if (index === 0) return reply([toolCall("read_file", { path: "missing.ts" })]);
        throw new Error("gateway exploded with Bearer abcdefghijklmnopqrstuvwxyz");
      },
    });
    await ask(h, "acme/widget", "q?");
    const spans = h.spans();
    const [tool] = byName(spans, "execute_tool");
    const [root] = byName(spans, "invoke_agent");
    const failedChat = byName(spans, "chat ").at(-1)!;

    expect(tool.status.code).toBe(2);
    expect(tool.status.message).toContain("No file at");
    expect(failedChat.status.code).toBe(2);
    expect(failedChat.status.message).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(root.attributes["gitpeek.status"]).toBe("failed");
    expect(root.status.code).toBe(2);
    expect(root.status.message).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });

  it("keeps working and reports the failure when Lens rejects or is unreachable (simulated exporter failure)", async () => {
    const failing: SpanExporter = {
      export: (_spans, callback) => callback({ code: ExportResultCode.FAILED, error: new Error("connect ECONNREFUSED 127.0.0.1:4318") }),
      shutdown: async () => undefined,
    };
    const telemetry = new Telemetry({
      enabled: true,
      endpoint: "http://lens.invalid/v1/traces",
      serviceVersion: "test",
      redactor: new Redactor([]),
      exporter: failing,
      processorFactory: (exporter) => new SimpleSpanProcessor({ exporter }),
    });
    const trace = telemetry.startTurn({ investigationId: "i", turnId: "t", seq: 1, repoUrl: "https://github.com/a/b", question: "q" });
    trace.end({ status: "completed", sourceCount: 0, modelCalls: 0, toolCalls: 0 });
    await telemetry.flush(500);

    expect(telemetry.status.state).toBe("error");
    expect(telemetry.status.lastError).toContain("ECONNREFUSED");
    expect(telemetry.status.failedSpans).toBe(1);
  });

  it("does not export anything without a tracing key", () => {
    const exporterless = new Telemetry({ enabled: true, endpoint: "http://x/v1/traces", serviceVersion: "t", redactor: new Redactor([]) });
    expect(exporterless.enabled).toBe(false);
    expect(exporterless.status).toMatchObject({ state: "disabled", reason: "LENS_TRACING_KEY is not set" });
  });

  it("bounds large span payloads", async () => {
    const big = `${"x".repeat(100)}\n`.repeat(3000);
    const h = harness({
      repos: { "acme/widget": { files: { "big.txt": big } } },
      script: (_request, index) => (index === 0 ? reply([toolCall("read_file", { path: "big.txt" })]) : reply([report({ evidence_claims: [] })])),
    });
    await ask(h, "acme/widget", "q?");
    for (const span of h.spans()) {
      for (const value of Object.values(span.attributes)) {
        if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(61_000);
      }
    }
  });
});
