import {
  type Attributes,
  type AttributeValue,
  type Context,
  type Span,
  SpanKind,
  SpanStatusCode,
  context as otelContext,
  trace,
} from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { bound, type Redactor } from "./redact.ts";

export const AGENT_NAME = "gitpeek";
const MAX_ATTRIBUTE_CHARS = 16_000;
const MAX_MESSAGES_CHARS = 60_000;
const MAX_PART_CHARS = 4_000;

export type ExportState = "disabled" | "idle" | "ok" | "error";

export interface TelemetryStatus {
  state: ExportState;
  reason?: string;
  lastExportAt?: string;
  lastError?: string;
  exportedSpans: number;
  failedSpans: number;
}

export class TrackingExporter implements SpanExporter {
  readonly status: TelemetryStatus;
  private readonly inner: SpanExporter;
  private readonly redactor: Redactor;

  constructor(inner: SpanExporter, redactor: Redactor) {
    this.inner = inner;
    this.redactor = redactor;
    this.status = { state: "idle", exportedSpans: 0, failedSpans: 0 };
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const safe = spans.map((span) => redactSpan(span, this.redactor));
    this.inner.export(safe, (result) => {
      if (result.code === ExportResultCode.SUCCESS) {
        this.status.state = "ok";
        this.status.lastExportAt = new Date().toISOString();
        this.status.exportedSpans += spans.length;
        this.status.lastError = undefined;
      } else {
        this.status.state = "error";
        this.status.failedSpans += spans.length;
        this.status.lastError = this.redactor.redact(result.error?.message ?? "Lens did not accept the spans");
      }
      resultCallback(result);
    });
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}

export function redactSpan(span: ReadableSpan, redactor: Redactor): ReadableSpan {
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status.message
      ? { ...span.status, message: redactor.redact(span.status.message) }
      : span.status,
    attributes: redactAttributes(span.attributes, redactor),
    links: span.links,
    events: span.events.map((event) => ({
      ...event,
      attributes: event.attributes ? redactAttributes(event.attributes, redactor) : event.attributes,
    })),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

function redactAttributes(attributes: Attributes, redactor: Redactor): Attributes {
  const result: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    result[key] = redactValue(value, redactor);
  }
  return result;
}

function redactValue(value: AttributeValue | undefined, redactor: Redactor): AttributeValue | undefined {
  if (typeof value === "string") return redactor.redact(value);
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? redactor.redact(item) : item)) as AttributeValue;
  }
  return value;
}

export interface TelemetryOptions {
  enabled: boolean;
  endpoint: string;
  tracingKey?: string;
  serviceVersion: string;
  redactor: Redactor;
  exporter?: SpanExporter;
  processorFactory?: (exporter: SpanExporter) => SpanProcessor;
}

export interface MessagePart {
  type: "text" | "tool_call" | "tool_call_response";
  content?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
  response?: string;
}

export interface TraceMessage {
  role: "system" | "user" | "assistant" | "tool";
  parts: MessagePart[];
}

export class Telemetry {
  readonly enabled: boolean;
  readonly status: TelemetryStatus;
  private readonly provider: TracerProvider;
  private readonly redactor: Redactor;

  constructor(options: TelemetryOptions) {
    this.redactor = options.redactor;
    const processors: SpanProcessor[] = [];
    const reason = !options.enabled
      ? "Telemetry is turned off (GITPEEK_TELEMETRY=off)"
      : !options.tracingKey && !options.exporter
        ? "LENS_TRACING_KEY is not set"
        : undefined;
    this.enabled = reason === undefined;
    if (this.enabled) {
      const inner =
        options.exporter ??
        new OTLPTraceExporter({
          url: options.endpoint,
          headers: { Authorization: `Bearer ${options.tracingKey}` },
          timeoutMillis: 10_000,
        });
      const tracking = new TrackingExporter(inner, options.redactor);
      this.status = tracking.status;
      processors.push(
        options.processorFactory?.(tracking) ??
          new BatchSpanProcessor({ exporter: tracking, maxQueueSize: 2048, maxExportBatchSize: 256, scheduledDelayMillis: 2000 }),
      );
    } else {
      this.status = { state: "disabled", reason, exportedSpans: 0, failedSpans: 0 };
    }
    this.provider = new TracerProvider({
      resource: resourceFromAttributes({
        "service.name": AGENT_NAME,
        "service.version": options.serviceVersion,
      }),
      spanProcessors: processors,
    });
  }

  startTurn(input: {
    investigationId: string;
    turnId: string;
    seq: number;
    repoUrl: string;
    question: string;
    commitSha?: string | null;
  }): TurnTrace {
    const tracer = this.provider.getTracer(AGENT_NAME, "1");
    const common: Attributes = {
      "session.id": input.investigationId,
      "gen_ai.conversation.id": input.investigationId,
      "gen_ai.agent.name": AGENT_NAME,
      "gitpeek.turn.id": input.turnId,
      "gitpeek.turn.seq": input.seq,
    };
    const root = tracer.startSpan(`invoke_agent ${AGENT_NAME}`, {
      kind: SpanKind.INTERNAL,
      attributes: {
        ...common,
        "gen_ai.operation.name": "invoke_agent",
        git_repo_url: input.repoUrl,
      },
    });
    const turn = new TurnTrace(tracer, root, common, this.redactor);
    turn.setText(root, "gen_ai.input.messages", messagesJson([{ role: "user", parts: [{ type: "text", content: input.question }] }]));
    if (input.commitSha) root.setAttribute("git_commit_sha", input.commitSha);
    return turn;
  }

  async flush(timeoutMs = 5000): Promise<void> {
    if (!this.enabled) return;
    await Promise.race([
      this.provider.forceFlush().catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async shutdown(): Promise<void> {
    await this.provider.shutdown().catch(() => undefined);
  }
}

export class TurnTrace {
  readonly traceId: string;
  private readonly tracer: ReturnType<TracerProvider["getTracer"]>;
  private readonly root: Span;
  private readonly rootContext: Context;
  private readonly common: Attributes;
  private readonly redactor: Redactor;
  private ended = false;

  constructor(tracer: ReturnType<TracerProvider["getTracer"]>, root: Span, common: Attributes, redactor: Redactor) {
    this.tracer = tracer;
    this.root = root;
    this.common = common;
    this.redactor = redactor;
    this.rootContext = trace.setSpan(otelContext.active(), root);
    this.traceId = root.spanContext().traceId;
  }

  traceparent(span?: Span): string {
    const ctx = (span ?? this.root).spanContext();
    return `00-${ctx.traceId}-${ctx.spanId}-01`;
  }

  setRepository(commitSha: string): void {
    this.root.setAttribute("git_commit_sha", commitSha);
  }

  startChat(model: string, messages: TraceMessage[], step: number): Span {
    const span = this.tracer.startSpan(
      `chat ${model}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          ...this.common,
          "gen_ai.operation.name": "chat",
          "gen_ai.request.model": model,
          "gen_ai.provider.name": "litellm",
          "gitpeek.step": step,
        },
      },
      this.rootContext,
    );
    this.setText(span, "gen_ai.input.messages", messagesJson(messages), MAX_MESSAGES_CHARS);
    return span;
  }

  endChat(
    span: Span,
    result: {
      output?: TraceMessage;
      responseModel?: string;
      deploymentModel?: string;
      responseId?: string;
      inputTokens?: number;
      outputTokens?: number;
      costUsd?: number;
      callId?: string;
      finishReason?: string;
      error?: Error;
    },
  ): void {
    if (result.output) this.setText(span, "gen_ai.output.messages", messagesJson([result.output]), MAX_MESSAGES_CHARS);
    const actualModel = result.deploymentModel ?? result.responseModel;
    if (actualModel) span.setAttribute("gen_ai.response.model", actualModel);
    if (result.responseModel) span.setAttribute("gitpeek.litellm.model_alias", result.responseModel);
    if (result.responseId) span.setAttribute("gen_ai.response.id", result.responseId);
    if (result.inputTokens !== undefined) span.setAttribute("gen_ai.usage.input_tokens", result.inputTokens);
    if (result.outputTokens !== undefined) span.setAttribute("gen_ai.usage.output_tokens", result.outputTokens);
    if (result.costUsd !== undefined) span.setAttribute("gitpeek.litellm.response_cost_usd", result.costUsd);
    span.setAttribute("gitpeek.usage.reported", result.inputTokens !== undefined || result.outputTokens !== undefined);
    if (result.callId) span.setAttribute("litellm.call_id", result.callId);
    if (result.finishReason) span.setAttribute("gen_ai.response.finish_reasons", [result.finishReason]);
    this.finish(span, result.error);
  }

  startTool(name: string, callId: string, args: unknown): Span {
    const span = this.tracer.startSpan(
      `execute_tool ${name}`,
      {
        kind: SpanKind.INTERNAL,
        attributes: {
          ...this.common,
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": name,
          "gen_ai.tool.call.id": callId,
          "gen_ai.tool.type": "function",
        },
      },
      this.rootContext,
    );
    this.setText(span, "gen_ai.tool.call.arguments", JSON.stringify(args ?? {}));
    return span;
  }

  endTool(span: Span, result: { output: string; sources: string[]; cached: boolean; error?: Error }): void {
    this.setText(span, "gen_ai.tool.call.result", result.output);
    if (result.sources.length > 0) span.setAttribute("gitpeek.sources", result.sources);
    span.setAttribute("gitpeek.cached", result.cached);
    this.finish(span, result.error);
  }

  end(result: {
    status: string;
    answer?: string;
    error?: string;
    sourceCount: number;
    modelCalls: number;
    toolCalls: number;
    quotedClaims?: number;
    unconfirmedClaims?: number;
  }): void {
    if (this.ended) return;
    this.ended = true;
    if (result.quotedClaims !== undefined) this.root.setAttribute("gitpeek.claims.quote_checked", result.quotedClaims);
    if (result.unconfirmedClaims !== undefined) this.root.setAttribute("gitpeek.claims.inferred_or_unconfirmed", result.unconfirmedClaims);
    this.root.setAttribute("gitpeek.status", result.status);
    this.root.setAttribute("gitpeek.source_count", result.sourceCount);
    this.root.setAttribute("gitpeek.model_calls", result.modelCalls);
    this.root.setAttribute("gitpeek.tool_calls", result.toolCalls);
    if (result.answer) {
      this.setText(
        this.root,
        "gen_ai.output.messages",
        messagesJson([{ role: "assistant", parts: [{ type: "text", content: result.answer }] }]),
      );
    }
    if (result.status === "failed") {
      this.root.setStatus({ code: SpanStatusCode.ERROR, message: this.redactor.redact(result.error ?? "failed") });
      this.root.setAttribute("error.type", "gitpeek_turn_failed");
    } else if (result.status === "cancelled") {
      this.root.setAttribute("gitpeek.cancelled", true);
    }
    this.root.end();
  }

  setText(span: Span, key: string, value: string, max = MAX_ATTRIBUTE_CHARS): void {
    span.setAttribute(key, bound(this.redactor.redact(value), max));
  }

  private finish(span: Span, error?: Error): void {
    if (error) {
      const message = this.redactor.redact(error.message);
      span.setStatus({ code: SpanStatusCode.ERROR, message });
      span.setAttribute("error.type", error.name || "Error");
      span.addEvent("exception", { "exception.type": error.name || "Error", "exception.message": message });
    }
    span.end();
  }
}

export function messagesJson(messages: TraceMessage[]): string {
  const bounded = messages.map((message) => ({
    role: message.role,
    parts: message.parts.map((part) => ({
      ...part,
      content: part.content === undefined ? undefined : bound(part.content, MAX_PART_CHARS),
      response: part.response === undefined ? undefined : bound(part.response, MAX_PART_CHARS),
    })),
  }));
  return JSON.stringify(bounded);
}
