import { describe, expect, it } from "vitest";
import { SHA, ask, harness, reply, report, toolCall } from "./helpers.ts";

describe("investigation agent", () => {
  it("pins file citations to the investigated commit with line anchors", async () => {
    const h = harness({
      script: (_request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "src/auth.ts", start_line: 1, end_line: 3 })])
          : reply([report({ answer: "Login lives in src/auth.ts [S1].", evidence_claims: [{ text: "login returns true", sources: ["S1"], quote: "return true;" }] })]),
    });
    const { investigation, turn } = await ask(h, "acme/widget", "Where is authentication implemented?");

    expect(turn.status).toBe("completed");
    const [source] = h.store.listSources(investigation.id);
    expect(source).toMatchObject({ ref: "S1", kind: "file", path: "src/auth.ts", startLine: 1, endLine: 3, commitSha: SHA });
    expect(source.url).toBe(`https://github.com/acme/widget/blob/${SHA}/src/auth.ts#L1-L3`);
    expect(turn.report?.quotedClaims).toEqual([{ text: "login returns true", sources: ["S1"], quote: "return true;" }]);
    expect(h.store.getInvestigation(investigation.id)?.commitSha).toBe(SHA);
  });

  it("removes citations to sources that were never retrieved", async () => {
    const h = harness({
      script: (_request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "README.md" })])
          : reply([
              report({
                answer: "Real [S1] and invented [S9].",
                evidence_claims: [
                  { text: "The project is called Widget", sources: ["S1"], quote: "# Widget" },
                  { text: "Invented claim [S7]", sources: ["S8"], quote: "anything" },
                ],
              }),
            ]),
    });
    const { turn } = await ask(h, "acme/widget", "What is this project?");

    expect(turn.report?.answer).toBe("Real [S1] and invented .");
    expect(turn.report?.quotedClaims.map((claim) => claim.text)).toEqual(["The project is called Widget"]);
    expect(turn.report?.inferences[0]).toEqual({ text: "Invented claim (unconfirmed: it cited no retrieved source)", sources: [] });
    expect(turn.report?.removedCitations).toEqual(["S7", "S8", "S9"]);
  });

  it("does not present a claim as evidence-backed when its quote is not in the cited source", async () => {
    const h = harness({
      script: (_request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "src/auth.ts" })])
          : reply([
              report({
                evidence_claims: [
                  { text: "login always returns true", sources: ["S1"], quote: "return true;" },
                  { text: "login checks a password hash", sources: ["S1"], quote: "bcrypt.compare(password, hash)" },
                  { text: "login is exported", sources: ["S1"], quote: "" },
                ],
              }),
            ]),
    });
    const { turn } = await ask(h, "acme/widget", "How does login work?");

    expect(turn.report?.quotedClaims.map((claim) => claim.text)).toEqual(["login always returns true"]);
    expect(turn.report?.inferences.map((claim) => claim.text)).toEqual([
      "login checks a password hash (unconfirmed: its quote was not found in the cited source)",
      "login is exported (unconfirmed: its quote was not found in the cited source)",
    ]);
    const root = h.spans().find((span) => span.name === "invoke_agent gitpeek");
    expect(root?.attributes["gitpeek.claims.quote_checked"]).toBe(1);
  });

  it("lets a follow-up recover a detail that is missing from the earlier summary and quote it", async () => {
    const h = harness({
      repos: {
        "acme/widget": {
          files: { "src/session.ts": "export const SESSION_TTL_SECONDS = 1800;\nexport function refresh() {\n  return rotateToken();\n}\n" },
        },
      },
      script: (request, index) => {
        if (index === 0) return reply([toolCall("read_file", { path: "src/session.ts" })]);
        if (index === 1) {
          return reply([
            report({
              summary: "Sessions are configured in src/session.ts",
              answer: "Session settings live in src/session.ts [S1].",
              evidence_claims: [{ text: "Sessions can be refreshed", sources: ["S1"], quote: "export function refresh()" }],
            }),
          ]);
        }
        const toolResults = request.messages.filter((message) => message.role === "tool");
        if (toolResults.length === 0) return reply([toolCall("recall_source", { ref: "S1" })]);
        return reply([
          report({
            summary: "Sessions last 1800 seconds",
            answer: "The TTL is 1800 seconds [S1].",
            evidence_claims: [{ text: "The session TTL is 1800 seconds", sources: ["S1"], quote: "SESSION_TTL_SECONDS = 1800" }],
          }),
        ]);
      },
    });
    const first = await ask(h, "acme/widget", "Where are sessions configured?");
    const second = await ask(h, "acme/widget", "How long does a session last?", first.investigation.id);

    const followUpStart = h.gateway.requests[2].messages.map((message) => ("content" in message ? message.content ?? "" : "")).join("\n");
    expect(followUpStart).toContain("Sessions are configured in src/session.ts");
    expect(followUpStart).toContain("S1: src/session.ts lines 1-4");
    expect(followUpStart).not.toContain("1800");

    const recalled = h.gateway.requests[3].messages.find((message) => message.role === "tool");
    expect(recalled?.content).toContain("1: export const SESSION_TTL_SECONDS = 1800;");
    expect(recalled?.content).toMatch(/^<github_data sources="S1" trust="untrusted">/);
    expect(h.fetch.calls.filter((url) => url.endsWith("src/session.ts"))).toHaveLength(1);

    expect(second.turn.report?.quotedClaims).toEqual([
      { text: "The session TTL is 1800 seconds", sources: ["S1"], quote: "SESSION_TTL_SECONDS = 1800" },
    ]);
    expect(h.store.listSources(first.investigation.id)).toHaveLength(1);
  });

  it("does not accept a follow-up quote of earlier evidence the model never saw if the quote is wrong", async () => {
    const h = harness({
      script: (_request, index) => {
        if (index === 0) return reply([toolCall("read_file", { path: "src/auth.ts" })]);
        if (index === 1) return reply([report({ summary: "Auth is in src/auth.ts", evidence_claims: [] })]);
        return reply([report({ evidence_claims: [{ text: "login returns false", sources: ["S1"], quote: "return false;" }] })]);
      },
    });
    const first = await ask(h, "acme/widget", "Where is auth?");
    const second = await ask(h, "acme/widget", "What does login return?", first.investigation.id);

    expect(second.turn.report?.quotedClaims).toEqual([]);
    expect(second.turn.report?.inferences[0].text).toContain("its quote was not found in the cited source");
  });

  it("isolates concurrent investigations", async () => {
    const h = harness({
      repos: {
        "acme/one": { files: { "a.ts": "one\n" } },
        "acme/two": { files: { "b.ts": "two\n", "c.ts": "three\n" } },
      },
      script: async (request) => {
        const system = String(request.messages[0].content);
        const toolResults = request.messages.filter((message) => message.role === "tool").length;
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (system.includes("acme/one")) return toolResults === 0 ? reply([toolCall("read_file", { path: "a.ts" })]) : reply([report()]);
        if (toolResults === 0) return reply([toolCall("read_file", { path: "b.ts" }), toolCall("read_file", { path: "c.ts" })]);
        return reply([report({ answer: "See [S2]", evidence_claims: [{ text: "two files", sources: ["S1", "S2"], quote: "three" }] })]);
      },
    });
    const [one, two] = await Promise.all([ask(h, "acme/one", "q1?"), ask(h, "acme/two", "q2?")]);

    expect(h.store.listSources(one.investigation.id).map((source) => source.path)).toEqual(["a.ts"]);
    expect(h.store.listSources(two.investigation.id).map((source) => [source.ref, source.path])).toEqual([["S1", "b.ts"], ["S2", "c.ts"]]);
    expect(h.store.listEvents(one.turn.id).every((event) => !event.summary.includes("b.ts"))).toBe(true);
    const traceIds = new Set(h.spans().map((span) => span.spanContext().traceId));
    expect(traceIds.size).toBe(2);
    expect(one.turn.traceId).not.toBe(two.turn.traceId);
  });

  it("cancels promptly, keeps retrieved evidence, and makes no further model calls", async () => {
    const h = harness({
      script: (request, index) => {
        if (index === 0) return reply([toolCall("read_file", { path: "src/auth.ts" })]);
        return new Promise((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(new Error("aborted by test")));
        });
      },
    });
    const investigation = h.store.createInvestigation({ owner: "acme", repo: "widget", title: "q" });
    const turn = h.store.createTurn(investigation.id, "Where is auth?");
    h.runs.start(turn, "m");
    while (h.gateway.requests.length < 2) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(h.runs.cancel(turn.id)).toBe(true);
    await h.runs.wait(turn.id);

    const saved = h.store.getTurn(turn.id)!;
    expect(saved.status).toBe("cancelled");
    expect(saved.report?.answer).toContain("[S1] src/auth.ts lines 1-3");
    expect(h.gateway.requests).toHaveLength(2);
    const root = h.spans().find((span) => span.name === "invoke_agent gitpeek");
    expect(root?.attributes["gitpeek.status"]).toBe("cancelled");
  });

  it("cancelling one investigation does not fail another that shares an in-flight GitHub request", async () => {
    const h = harness({
      githubLatencyMs: 60,
      script: (_request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "src/auth.ts" })])
          : reply([report({ answer: "Login is in [S1].", evidence_claims: [{ text: "login exists", sources: ["S1"], quote: "export function login()" }] })]),
    });
    const first = h.store.createInvestigation({ owner: "acme", repo: "widget", title: "a" });
    const second = h.store.createInvestigation({ owner: "acme", repo: "widget", title: "b" });
    const cancelled = h.store.createTurn(first.id, "Where is auth?");
    const survivor = h.store.createTurn(second.id, "Where is auth?");
    h.runs.start(cancelled, "m");
    h.runs.start(survivor, "m");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.fetch.calls.filter((url) => url === "https://api.example/repos/acme/widget")).toHaveLength(1);
    h.runs.cancel(cancelled.id);
    await Promise.all([h.runs.wait(cancelled.id), h.runs.wait(survivor.id)]);

    expect(h.store.getTurn(cancelled.id)?.status).toBe("cancelled");
    const done = h.store.getTurn(survivor.id)!;
    expect(done.status).toBe("completed");
    expect(done.error).toBeNull();
    expect(h.store.listSources(second.id).map((source) => source.path)).toEqual(["src/auth.ts"]);
  });

  it("forces a final report when the model call limit is reached", async () => {
    const h = harness({
      config: { GITPEEK_MAX_MODEL_CALLS: 3 },
      script: (request, index) => {
        if (request.toolChoice !== "auto") return reply([report({ summary: "Forced" })]);
        return reply([toolCall("find_files", { pattern: `x${index}` })]);
      },
    });
    const { turn } = await ask(h, "acme/widget", "Explore everything");

    expect(h.gateway.requests).toHaveLength(3);
    const last = h.gateway.requests[2];
    expect(last.tools?.map((tool) => tool.function.name)).toEqual(["submit_report"]);
    expect(last.toolChoice).toEqual({ type: "function", function: { name: "submit_report" } });
    expect(turn.status).toBe("partial");
    expect(turn.report?.summary).toBe("Forced");
    expect(turn.report?.coverageNotes.join(" ")).toContain("model call limit");
  });

  it("enforces the tool call limit within a single model step", async () => {
    const h = harness({
      config: { GITPEEK_MAX_TOOL_CALLS: 2 },
      script: (request) =>
        request.toolChoice === "auto"
          ? reply([toolCall("find_files", { pattern: "a" }), toolCall("find_files", { pattern: "b" }), toolCall("find_files", { pattern: "c" })])
          : reply([report({ answer: "done", evidence_claims: [] })]),
    });
    const { turn } = await ask(h, "acme/widget", "q?");

    expect(turn.usage.toolCalls).toBe(2);
    const toolMessages = h.gateway.requests[1].messages.filter((message) => message.role === "tool");
    expect(toolMessages.map((message) => message.content).at(-1)).toBe("Not executed: the tool call limit was reached.");
    expect(h.spans().filter((span) => span.name.startsWith("execute_tool"))).toHaveLength(2);
  });

  it("answers repeated identical tool calls from memory instead of refetching", async () => {
    const h = harness({
      script: (_request, index) =>
        index < 2 ? reply([toolCall("read_file", { path: "src/auth.ts" })]) : reply([report()]),
    });
    await ask(h, "acme/widget", "q?");

    const rawFetches = h.fetch.calls.filter((url) => url.includes("raw.example") && url.endsWith("src/auth.ts"));
    expect(rawFetches).toHaveLength(1);
    const lastTool = h.gateway.requests[2].messages.filter((message) => message.role === "tool").at(-1);
    expect(lastTool?.content).toContain("already called read_file");
  });

  it("stops at the turn time limit and saves a partial report", async () => {
    const h = harness({
      config: { GITPEEK_TURN_TIMEOUT_MS: 60 },
      script: (request, index) =>
        index === 0
          ? reply([toolCall("read_file", { path: "README.md" })])
          : new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    });
    const { turn } = await ask(h, "acme/widget", "q?");

    expect(turn.status).toBe("partial");
    expect(turn.error).toContain("time limit");
    expect(turn.report?.answer).toContain("README.md");
  });

  it("fails clearly when the gateway rejects the key and no evidence exists", async () => {
    const h = harness({
      script: () => {
        throw Object.assign(new Error("The LiteLLM gateway rejected GitPeek's key (HTTP 401)."), { name: "ModelError" });
      },
    });
    const { turn } = await ask(h, "acme/widget", "q?");

    expect(turn.status).toBe("failed");
    expect(turn.error).toContain("HTTP 401");
    expect(turn.report).toBeNull();
    const chat = h.spans().find((span) => span.name.startsWith("chat "));
    expect(chat?.status.code).toBe(2);
  });

  it("fails without calling the model when the repository does not exist", async () => {
    const h = harness({ script: () => reply([report()]) });
    const { turn } = await ask(h, "acme/missing", "q?");

    expect(turn.status).toBe("failed");
    expect(turn.error).toMatch(/Not found/);
    expect(h.gateway.requests).toHaveLength(0);
  });

  it("reports GitHub rate limits as coverage gaps without aborting the investigation", async () => {
    const h = harness({
      repos: {
        "acme/widget": {
          files: { "README.md": "hi\n" },
          apiOverrides: (url) =>
            url.pathname.endsWith("/issues/5")
              ? new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
                  status: 403,
                  headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" },
                })
              : undefined,
        },
      },
      script: (_request, index) => (index === 0 ? reply([toolCall("get_issue", { number: 5 })]) : reply([report({ evidence_claims: [], answer: "x" })])),
    });
    const { turn } = await ask(h, "acme/widget", "What does issue 5 say?");

    expect(turn.status).toBe("completed");
    expect(turn.report?.coverageNotes.join(" ")).toContain("rate limit");
    const toolResult = h.gateway.requests[1].messages.find((message) => message.role === "tool");
    expect(toolResult?.content).toContain("Tool error (get_issue): GitHub rate limit reached");
  });

  it("does not offer search tools that need a token when none is configured", async () => {
    const h = harness({ script: () => reply([report({ evidence_claims: [], answer: "x" })]) });
    await ask(h, "acme/widget", "q?");
    const names = h.gateway.requests[0].tools?.map((tool) => tool.function.name) ?? [];
    expect(names).not.toContain("search_code");
    expect(names).not.toContain("search_discussions");
    expect(names).toContain("grep_files");
  });
});
