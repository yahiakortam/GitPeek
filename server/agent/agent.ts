import type { Config } from "../config.ts";
import { GitHubError, type GitHubClient } from "../github/client.ts";
import { type ChatMessage, type ChatResult, type ModelGateway, ModelError, type ToolCall } from "../llm/litellm.ts";
import type { Report, Source, Store, Turn, TurnStatus, Usage } from "../store.ts";
import type { Telemetry, TraceMessage, TurnTrace } from "../telemetry/tracing.ts";
import { fallbackReport, validateReport } from "./report.ts";
import { priorContext, systemPrompt } from "./prompt.ts";
import {
  SUBMIT_REPORT,
  ToolInputError,
  isToolName,
  parseToolArgs,
  reportInput,
  reportSchema,
  runTool,
  toolSchemas,
  type ToolContext,
} from "./tools.ts";

export interface AgentDeps {
  config: Config;
  store: Store;
  github: GitHubClient;
  gateway: ModelGateway;
  telemetry: Telemetry;
  emit: (turnId: string, kind: string, summary: string, detail?: Record<string, unknown>) => void;
}

export interface RunOptions {
  model: string;
  signal: AbortSignal;
}

const FINAL_RESERVE_MS = 25_000;

class Stop extends Error {
  readonly status: TurnStatus;
  constructor(status: TurnStatus, message: string) {
    super(message);
    this.status = status;
  }
}

export async function runTurn(deps: AgentDeps, turn: Turn, options: RunOptions): Promise<void> {
  const { config, store, github, gateway, telemetry, emit } = deps;
  const investigation = store.getInvestigation(turn.investigationId);
  if (!investigation) throw new Error(`Investigation ${turn.investigationId} not found`);
  const ref = { owner: investigation.owner, repo: investigation.repo };
  const repoUrl = `https://github.com/${ref.owner}/${ref.repo}`;
  const deadline = Date.now() + config.GITPEEK_TURN_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(config.GITPEEK_TURN_TIMEOUT_MS);
  const signal = AbortSignal.any([options.signal, timeout]);
  const usage: Usage = { modelCalls: 0, toolCalls: 0, inputTokens: null, outputTokens: null, costUsd: null, model: options.model };
  const coverage = new Set<string>();
  const trace = telemetry.startTurn({
    investigationId: investigation.id,
    turnId: turn.id,
    seq: turn.seq,
    repoUrl,
    question: turn.question,
    commitSha: investigation.commitSha,
  });
  store.updateTurn(turn.id, { status: "running", traceId: telemetry.enabled ? trace.traceId : null });
  emit(turn.id, "started", `Investigating ${ref.owner}/${ref.repo}`, { traceId: telemetry.enabled ? trace.traceId : null });

  let report: Report | null = null;
  let status: TurnStatus = "completed";
  let error: string | null = null;
  let draft: string | null = null;

  const turnSources = (): Source[] => store.listSources(investigation.id).filter((source) => source.turnId === turn.id);
  const stopReason = (): Stop | null => {
    if (options.signal.aborted) return new Stop("cancelled", "You cancelled this question.");
    if (timeout.aborted) return new Stop("partial", `The ${Math.round(config.GITPEEK_TURN_TIMEOUT_MS / 1000)} second time limit was reached.`);
    return null;
  };

  try {
    let commitSha = investigation.commitSha;
    let defaultBranch = investigation.defaultBranch;
    if (!commitSha || !defaultBranch) {
      emit(turn.id, "github", "Resolving the default branch and pinning a commit");
      const info = await github.getRepo(ref, signal);
      defaultBranch = info.defaultBranch;
      commitSha = await github.resolveCommit(ref, info.defaultBranch, signal);
      store.pinCommit(investigation.id, commitSha, defaultBranch);
      trace.setRepository(commitSha);
    }
    emit(turn.id, "pinned", `Pinned to ${defaultBranch}@${commitSha.slice(0, 7)}`, { commitSha, defaultBranch });

    const ctx: ToolContext = {
      github,
      store,
      investigationId: investigation.id,
      turnId: turn.id,
      ref,
      commitSha,
      defaultBranch,
      signal,
      maxResultChars: config.GITPEEK_MAX_TOOL_RESULT_CHARS,
      coverage,
    };
    const tools = toolSchemas({ githubToken: github.authenticated });
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt({ owner: ref.owner, repo: ref.repo, commitSha, defaultBranch, githubToken: github.authenticated }) },
    ];
    const previousTurns = store.listTurns(investigation.id).filter((item) => item.seq < turn.seq);
    const prior = priorContext(previousTurns, store.listSources(investigation.id));
    if (prior) messages.push({ role: "user", content: prior });
    messages.push({ role: "user", content: `Question: ${turn.question}` });

    const seen = new Map<string, string>();
    let retrievedChars = 0;
    let nudged = false;

    for (let step = 1; ; step += 1) {
      const halted = stopReason();
      if (halted) throw halted;
      const lastCall =
        usage.modelCalls >= config.GITPEEK_MAX_MODEL_CALLS - 1 ||
        usage.toolCalls >= config.GITPEEK_MAX_TOOL_CALLS ||
        retrievedChars >= config.GITPEEK_MAX_RETRIEVED_CHARS ||
        deadline - Date.now() < FINAL_RESERVE_MS;
      if (usage.modelCalls >= config.GITPEEK_MAX_MODEL_CALLS) {
        throw new Stop("partial", `The limit of ${config.GITPEEK_MAX_MODEL_CALLS} model calls was reached.`);
      }
      if (lastCall) {
        const why =
          usage.toolCalls >= config.GITPEEK_MAX_TOOL_CALLS
            ? `the ${config.GITPEEK_MAX_TOOL_CALLS} tool call limit`
            : retrievedChars >= config.GITPEEK_MAX_RETRIEVED_CHARS
              ? "the retrieved content limit"
              : deadline - Date.now() < FINAL_RESERVE_MS
                ? "the time limit"
                : "the model call limit";
        coverage.add(`The investigation stopped gathering evidence at ${why}`);
        emit(turn.id, "limit", `Reached ${why}; asking for a report from the evidence so far`);
        messages.push({
          role: "user",
          content: `GitPeek limit reached (${why}). Do not request more tools. Call submit_report now using only the evidence already retrieved, and list what remains unchecked in coverage_notes and unresolved.`,
        });
      }

      const result = await callModel(deps, trace, messages, {
        model: options.model,
        signal,
        step,
        tools: lastCall ? [reportSchema] : tools,
        toolChoice: lastCall ? { type: "function", function: { name: SUBMIT_REPORT } } : "auto",
        usage,
        turnId: turn.id,
        final: lastCall,
      });
      store.updateTurn(turn.id, { usage });

      const calls = result.message.toolCalls;
      if (result.message.content) draft = result.message.content;
      if (calls.length === 0) {
        if (!nudged && !lastCall) {
          nudged = true;
          messages.push({ role: "assistant", content: result.message.content ?? "" });
          messages.push({ role: "user", content: "Call submit_report with your findings and citations. Do not answer in plain text." });
          continue;
        }
        throw new Stop("partial", "The model stopped without submitting a structured report.");
      }

      const submit = calls.find((call) => call.function.name === SUBMIT_REPORT);
      if (submit) {
        const parsed = reportInput.safeParse(safeJson(submit.function.arguments));
        if (parsed.success) {
          const known = new Set(store.listSources(investigation.id).map((source) => source.ref));
          report = validateReport(
            parsed.data,
            (ref) => (known.has(ref) ? (store.sourceExcerpt(investigation.id, ref) ?? "") : null),
            coverage,
          );
          if (report.removedCitations.length > 0) {
            emit(turn.id, "citations", `Removed citations to sources that were never retrieved: ${report.removedCitations.join(", ")}`);
          }
          const unconfirmed = parsed.data.evidence_claims.length - report.quotedClaims.length;
          emit(
            turn.id,
            unconfirmed > 0 ? "citations" : "checked",
            `Quote check: ${report.quotedClaims.length} of ${parsed.data.evidence_claims.length} evidence claims quote their cited source${unconfirmed > 0 ? `; ${unconfirmed} moved to unconfirmed` : ""}`,
          );
          status = lastCall ? "partial" : "completed";
          break;
        }
        if (lastCall) throw new Stop("partial", "The model's final report did not match the required format.");
        messages.push({ role: "assistant", content: result.message.content, tool_calls: calls });
        for (const call of calls) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content:
              call === submit
                ? `Report rejected: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}. Fix it and call submit_report again.`
                : "Not executed because submit_report was called in the same step.",
          });
        }
        continue;
      }

      messages.push({ role: "assistant", content: result.message.content, tool_calls: calls });
      for (const call of calls) {
        const halted = stopReason();
        if (halted) throw halted;
        if (usage.toolCalls >= config.GITPEEK_MAX_TOOL_CALLS) {
          messages.push({ role: "tool", tool_call_id: call.id, content: "Not executed: the tool call limit was reached." });
          continue;
        }
        usage.toolCalls += 1;
        const content = await executeTool(deps, trace, ctx, call, seen);
        retrievedChars += content.length;
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
      store.updateTurn(turn.id, { usage });
    }
  } catch (caught) {
    const halted = caught instanceof Stop ? caught : stopReason();
    if (halted) {
      status = halted.status;
      error = halted.status === "cancelled" ? null : halted.message;
      report = fallbackReport({ reason: halted.message, turnSources: turnSources(), coverage, draft });
    } else {
      const message = describeError(caught);
      const sources = turnSources();
      error = message;
      if (sources.length > 0) {
        status = "partial";
        report = fallbackReport({ reason: `GitPeek stopped because of an error: ${message}`, turnSources: sources, coverage, draft });
      } else {
        status = "failed";
        report = null;
      }
    }
  }

  const sourceCount = turnSources().length;
  store.updateTurn(turn.id, { status, report, error, usage, finishedAt: new Date().toISOString() });
  const labels: Record<TurnStatus, string> = {
    queued: "Queued",
    running: "Running",
    completed: "Report ready",
    partial: "Partial report saved",
    cancelled: "Cancelled; partial results saved",
    failed: "Failed",
  };
  emit(turn.id, "finished", error && status !== "completed" ? `${labels[status]}: ${error}` : labels[status], { status });
  trace.end({
    status,
    answer: report?.answer,
    error: error ?? undefined,
    sourceCount,
    modelCalls: usage.modelCalls,
    toolCalls: usage.toolCalls,
    quotedClaims: report?.quotedClaims.length,
    unconfirmedClaims: report?.inferences.length,
  });
  await telemetry.flush();
}

async function callModel(
  deps: AgentDeps,
  trace: TurnTrace,
  messages: ChatMessage[],
  options: {
    model: string;
    signal: AbortSignal;
    step: number;
    tools: ReturnType<typeof toolSchemas>;
    toolChoice: "auto" | { type: "function"; function: { name: string } };
    usage: Usage;
    turnId: string;
    final: boolean;
  },
): Promise<ChatResult> {
  const { usage } = options;
  usage.modelCalls += 1;
  const span = trace.startChat(options.model, messages.map(toTraceMessage), options.step);
  deps.emit(options.turnId, "model", options.final ? "Writing the report" : `Model step ${options.step}: deciding what to check next`);
  try {
    const result = await deps.gateway.chat({
      model: options.model,
      messages,
      tools: options.tools,
      toolChoice: options.toolChoice,
      maxTokens: deps.config.GITPEEK_MAX_OUTPUT_TOKENS,
      signal: options.signal,
      traceparent: trace.traceparent(span),
    });
    if (result.inputTokens !== undefined) usage.inputTokens = (usage.inputTokens ?? 0) + result.inputTokens;
    if (result.outputTokens !== undefined) usage.outputTokens = (usage.outputTokens ?? 0) + result.outputTokens;
    if (result.costUsd !== undefined) usage.costUsd = (usage.costUsd ?? 0) + result.costUsd;
    const actualModel = result.deploymentModel ?? result.responseModel;
    if (actualModel) usage.model = actualModel;
    const tokens =
      result.inputTokens !== undefined || result.outputTokens !== undefined
        ? `${result.inputTokens ?? "?"} in / ${result.outputTokens ?? "?"} out tokens`
        : "token usage not reported";
    deps.emit(options.turnId, "model_done", `Model replied (${tokens})`, {
      inputTokens: result.inputTokens ?? null,
      outputTokens: result.outputTokens ?? null,
      costUsd: result.costUsd ?? null,
    });
    trace.endChat(span, {
      output: {
        role: "assistant",
        parts: [
          ...(result.message.content ? [{ type: "text" as const, content: result.message.content }] : []),
          ...result.message.toolCalls.map((call) => ({
            type: "tool_call" as const,
            id: call.id,
            name: call.function.name,
            arguments: safeJson(call.function.arguments),
          })),
        ],
      },
      responseModel: result.responseModel,
      deploymentModel: result.deploymentModel,
      responseId: result.responseId,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costUsd: result.costUsd,
      callId: result.callId,
      finishReason: result.finishReason,
    });
    return result;
  } catch (error) {
    trace.endChat(span, { error: error as Error });
    throw error;
  }
}

async function executeTool(
  deps: AgentDeps,
  trace: TurnTrace,
  ctx: ToolContext,
  call: ToolCall,
  seen: Map<string, string>,
): Promise<string> {
  const name = call.function.name;
  const span = trace.startTool(name, call.id, safeJson(call.function.arguments));
  if (!isToolName(name)) {
    const message = `Unknown tool "${name}". Use only the listed tools.`;
    deps.emit(ctx.turnId, "tool_error", `Rejected unknown tool ${name.slice(0, 60)}`);
    trace.endTool(span, { output: message, sources: [], cached: false, error: new Error(message) });
    return message;
  }
  let args: Record<string, unknown>;
  try {
    args = parseToolArgs(name, call.function.arguments);
  } catch (error) {
    const message = `Invalid arguments for ${name}: ${(error as ToolInputError).message}`;
    deps.emit(ctx.turnId, "tool_error", `Rejected invalid ${name} arguments`);
    trace.endTool(span, { output: message, sources: [], cached: false, error: error as Error });
    return message;
  }
  const key = `${name}:${JSON.stringify(args, Object.keys(args).sort())}`;
  const previous = seen.get(key);
  if (previous !== undefined) {
    const message = `You already called ${name} with these arguments in this question. The earlier result is above; use it instead of repeating the call.`;
    deps.emit(ctx.turnId, "tool", `Skipped a repeated ${name} call`);
    trace.endTool(span, { output: message, sources: [], cached: true });
    return message;
  }
  deps.emit(ctx.turnId, "tool_start", describeCall(name, args), { tool: name });
  try {
    const result = await runTool(name, args, ctx);
    seen.set(key, result.content);
    deps.emit(ctx.turnId, "tool", result.summary, { tool: name, sources: result.sources.map((source) => source.ref) });
    trace.endTool(span, { output: result.content, sources: result.sources.map((source) => source.ref), cached: false });
    return result.content;
  } catch (error) {
    if (error instanceof GitHubError && error.kind === "cancelled") {
      trace.endTool(span, { output: "cancelled", sources: [], cached: false, error });
      throw error;
    }
    const message = describeError(error);
    if (error instanceof GitHubError && (error.kind === "rate_limited" || error.kind === "auth_required")) {
      ctx.coverage.add(message);
    }
    deps.emit(ctx.turnId, "tool_error", `${name} failed: ${message}`, { tool: name });
    trace.endTool(span, { output: message, sources: [], cached: false, error: error as Error });
    return `Tool error (${name}): ${message}`;
  }
}

function describeCall(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "repo_overview":
      return "Reading repository overview";
    case "list_directory":
      return `Listing ${String(args.path) || "repository root"}`;
    case "find_files":
      return `Finding files matching “${String(args.pattern)}”`;
    case "read_file":
      return `Reading ${String(args.path)}${args.start_line ? ` from line ${String(args.start_line)}` : ""}`;
    case "grep_files":
      return `Searching file contents for “${String(args.text)}”${args.path_prefix ? ` in ${String(args.path_prefix)}` : ""}`;
    case "search_code":
      return `Code search: “${String(args.query)}”`;
    case "search_issues":
      return `Searching ${args.type === "pr" ? "pull requests" : args.type === "issue" ? "issues" : "issues and PRs"} for “${String(args.query)}”`;
    case "get_issue":
      return `Reading #${String(args.number)}`;
    case "get_pull_request":
      return `Reading pull request #${String(args.number)}`;
    case "search_discussions":
      return `Searching discussions for “${String(args.query)}”`;
    case "list_releases":
      return "Listing releases";
    case "check_commit_in_release":
      return `Checking whether ${String(args.commit_sha).slice(0, 7)} is in ${String(args.tag)}`;
    case "recall_source":
      return `Recalling ${String(args.ref)} from earlier evidence`;
    default:
      return name;
  }
}

function describeError(error: unknown): string {
  if (error instanceof ModelError || error instanceof GitHubError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { unparsed: text.slice(0, 2000) };
  }
}

function toTraceMessage(message: ChatMessage): TraceMessage {
  if (message.role === "tool") {
    return { role: "tool", parts: [{ type: "tool_call_response", id: message.tool_call_id, response: message.content }] };
  }
  if (message.role === "assistant") {
    return {
      role: "assistant",
      parts: [
        ...(message.content ? [{ type: "text" as const, content: message.content }] : []),
        ...(message.tool_calls ?? []).map((call) => ({
          type: "tool_call" as const,
          id: call.id,
          name: call.function.name,
          arguments: safeJson(call.function.arguments),
        })),
      ],
    };
  }
  return { role: message.role, parts: [{ type: "text", content: message.content }] };
}
