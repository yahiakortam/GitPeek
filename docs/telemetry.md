# What GitPeek records in Lens

GitPeek sends OpenTelemetry traces to Lens over OTLP/HTTP (protobuf). The default endpoint is `http://localhost:4318/v1/traces`. Each request carries `Authorization: Bearer $LENS_TRACING_KEY`. The span names and attributes follow the OpenTelemetry GenAI conventions that Lens 0.7.0 normalizes. We checked this in Lens's `src/worker/crates/traces/src/normalize/format/genai.rs` at tag `v0.7.0`.

Gateway logging alone would show model calls but not the agent's tool calls or how they relate. For that reason GitPeek instruments its own agent loop.

## Structure

One investigation is one Lens session: `session.id` and `gen_ai.conversation.id` are both set to the investigation ID.

GitPeek starts a new OpenTelemetry trace for each question, including each follow-up. Lens 0.7.0, however, merges every span that carries `session.id` into a single trace for the whole session:
- The merged trace's ID is the first 16 bytes of `sha256("litellm.claude.session.v1\0" + session)`.
- Each span keeps its original trace ID in `lens.original_trace_id`.

In Lens, an investigation therefore appears as one trace, and each question is a run inside it. GitPeek computes the merged ID to build its "Open in Lens" link. The per-question ID is shown as "Run …" under each answer, and in the Markdown export. A single question has this structure:

```
invoke_agent gitpeek                 gen_ai.operation.name=invoke_agent
├── chat gitpeek-default             gen_ai.operation.name=chat         (one per model call)
├── execute_tool read_file           gen_ai.operation.name=execute_tool (one per tool call)
├── execute_tool search_issues
└── chat gitpeek-default
```

Every span carries `session.id`, `gen_ai.agent.name=gitpeek`, `gitpeek.turn.id` and `gitpeek.turn.seq`. Model and tool spans are direct children of the agent span. Each tool span's `gen_ai.tool.call.id` matches the tool call ID in the preceding chat span's output messages.

| Span | Recorded |
| --- | --- |
| `invoke_agent gitpeek` | The question (`gen_ai.input.messages`), the final answer (`gen_ai.output.messages`), `git_repo_url`, `git_commit_sha`, `gitpeek.status` (completed, partial, cancelled or failed), source, model-call and tool-call counts, `gitpeek.claims.quote_checked` and `gitpeek.claims.inferred_or_unconfirmed`, and an error status when the question failed |
| `chat <model>` | The request messages and the response, including tool calls. Also `gen_ai.request.model` (the gateway alias), `gen_ai.response.model` (the concrete model LiteLLM routed to, from its `x-litellm-model-name` header), `gitpeek.litellm.model_alias`, `gen_ai.response.id`, `gen_ai.usage.input_tokens`/`output_tokens`, `litellm.call_id`, `gitpeek.litellm.response_cost_usd`, and the finish reason |
| `execute_tool <name>` | `gen_ai.tool.name`, `gen_ai.tool.call.id`, the arguments, the result as the model saw it, the source IDs it produced (`gitpeek.sources`), whether the result came from the per-question cache, and an error status when the tool failed |

GitPeek also sends a W3C `traceparent` header on each request to LiteLLM, so a traced gateway can be correlated with the chat span.

## Unavailable values versus zero

Token attributes are set only when the gateway's response includes `usage`. Each chat span also carries `gitpeek.usage.reported` (true or false).

Cost is recorded only when LiteLLM returns a numeric `x-litellm-response-cost` header. A missing value stays missing rather than becoming 0, and GitPeek's interface shows "not reported".

Lens 0.7.0 doesn't take prices from agent traces. It prices calls only from the spend records of a LiteLLM gateway that is connected to it, using `LITELLM_LENS_URL` and the shared service token. GitPeek's gateway isn't connected to Lens, so Lens's own cost column stays empty for GitPeek traces. The per-call cost is still visible as the `gitpeek.litellm.response_cost_usd` attribute. Connecting the gateway would require changing Lens's environment, which we left alone.

## Bounds

The following limits apply:

- Text attributes are capped at 16,000 characters.
- Message lists are capped at 60,000 characters, with each message part capped at 4,000.
- Truncation is marked with `…[GitPeek truncated N characters]`.
- Tool results are capped before the model sees them (`GITPEEK_MAX_TOOL_RESULT_CHARS`).

## Redaction

Secrets are redacted twice: when each attribute is set, and again in the exporter just before upload. The exporter also redacts span status messages and event attributes. Redaction covers:

- the configured LiteLLM, GitHub and Lens keys (matched literally)
- GitHub tokens, OpenAI and Anthropic style keys, Google API keys, AWS access keys, Slack tokens, JWTs, private key blocks, `Bearer`/`Basic` credentials, and `api_key=`/`password=`/`secret=` style assignments

## Delivery

- Spans are batched every 2 seconds, with up to 256 spans per export.
- When each question finishes, GitPeek flushes the batch and waits at most 5 seconds.
- On shutdown it cancels running questions, flushes, and closes the exporter.
- If Lens is unreachable or rejects an upload, the question still completes. The failure appears in `/api/status` and as a warning in the interface.
- Spans in a failed upload aren't retried by GitPeek.
- Setting `GITPEEK_TELEMETRY=off`, or leaving `LENS_TRACING_KEY` unset, turns exporting off completely.

GitPeek doesn't configure Lens's analysis models, investigations or signals, and starts no paid analysis.
