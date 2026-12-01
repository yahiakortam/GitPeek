// Simulated backend for visual UI checks only: fake GitHub data and a scripted model. Not used by the app.
import { join } from "node:path";
import { createApp } from "../server/app.ts";
import { harness, reply, report, toolCall } from "./helpers.ts";

const h = harness({
  repos: {
    "BerriAI/lens": {
      files: {
        "README.md": "# Lens\nSelf-improving agents, on your infrastructure.\n",
        "src/worker/crates/server/src/auth.rs": Array.from({ length: 80 }, (_, i) => `// line ${i + 1} of auth`).join("\n"),
        "src/worker/crates/traces/src/otlp/span.rs": Array.from({ length: 60 }, (_, i) => `fn span_${i}() {}`).join("\n"),
      },
      issues: [{ number: 42, title: "Traces missing session id", state: "closed", html_url: "https://github.com/BerriAI/lens/issues/42", created_at: "2026-10-01T00:00:00Z", comments: 3, labels: [{ name: "bug" }] }],
    },
  },
  config: { LENS_TRACE_URL_TEMPLATE: "http://localhost:4318/ui/?trace={traceId}" },
  script: async (request, index) => {
    await new Promise((resolve) => setTimeout(resolve, 900));
    const tools = request.messages.filter((m) => m.role === "tool").length;
    if (tools === 0) return reply([toolCall("repo_overview", {})]);
    if (tools === 1) return reply([toolCall("read_file", { path: "src/worker/crates/server/src/auth.rs", start_line: 10, end_line: 40 }), toolCall("search_issues", { query: "session", type: "issue", state: "any" })]);
    return reply([
      report({
        summary: "Authentication is handled in the Rust server crate.",
        answer: "Authentication lives in `src/worker/crates/server/src/auth.rs` [S3]. The README describes Lens as self-hosted [S2].\n\n- Tokens are checked before handling requests [S3]\n- A related issue discussed missing session IDs [S4]",
        evidence_claims: [
          { text: "auth.rs contains the authentication code", sources: ["S3"], quote: "// line 12 of auth" },
          { text: "Tokens are hashed with argon2", sources: ["S3"], quote: "argon2::hash" },
        ],
        inferences: [{ text: "Session handling is probably shared with trace ingestion", sources: ["S4"] }],
        unresolved: ["Whether tracing keys are scoped per team was not checked."],
        reproduction_steps: ["Start Lens locally and send an OTLP request without a key; expect HTTP 401."],
        coverage_notes: ["GitHub code search was unavailable without a token."],
      }),
    ]);
  },
});
const app = createApp({ config: h.config, store: h.store, runs: h.runs, github: h.github, gateway: h.gateway, telemetry: h.telemetry, staticDir: join(import.meta.dirname, "..", "dist") });
app.listen(5190, "127.0.0.1", () => console.log("fixture UI on http://127.0.0.1:5190"));
