import { describe, expect, it } from "vitest";
import { pathMatcher, rankGrepCandidates } from "../server/agent/tools.ts";
import { ask, harness, reply, report, toolCall } from "./helpers.ts";

describe("file path search", () => {
  const paths = [
    "README.md",
    "src/worker/crates/traces/src/otlp/span.rs",
    "src/worker/crates/server/src/auth.rs",
    "src/ui/app/page.tsx",
  ];
  const find = (pattern: string) => paths.filter(pathMatcher(pattern));

  it.each([
    ["*.rs", ["src/worker/crates/traces/src/otlp/span.rs", "src/worker/crates/server/src/auth.rs"]],
    ["*otlp*", ["src/worker/crates/traces/src/otlp/span.rs"]],
    ["otlp", ["src/worker/crates/traces/src/otlp/span.rs"]],
    ["src/**/auth*.rs", ["src/worker/crates/server/src/auth.rs"]],
    ["crates/server/src/*.rs", ["src/worker/crates/server/src/auth.rs"]],
    ["README.md", ["README.md"]],
    ["*.py", []],
  ])("matches %s the way a person would expect", (pattern, expected) => {
    expect(find(pattern)).toEqual(expected);
  });
});

describe("content search in large folders", () => {
  it("scans files whose paths mention the search words before unrelated files", () => {
    const unrelated = Array.from({ length: 200 }, (_, index) => ({ path: `src/a/${String(index).padStart(3, "0")}.rs`, size: 10 }));
    const ranked = rankGrepCandidates([...unrelated, { path: "src/z/otlp/span.rs", size: 5000 }], "otlp");
    expect(ranked[0].path).toBe("src/z/otlp/span.rs");
  });

  it("finds a match that alphabetical sampling of a large folder would miss", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 120; index += 1) files[`src/worker/aaa/file${index}.rs`] = "fn nothing() {}\n";
    files["src/worker/traces/otlp/receiver.rs"] = 'route("/v1/traces", post(receive_traces))\n';
    const h = harness({
      repos: { "acme/big": { files } },
      script: (_request, index) =>
        index === 0 ? reply([toolCall("grep_files", { text: "v1/traces", path_prefix: "src/worker" })]) : reply([report({ evidence_claims: [] })]),
    });
    const { investigation } = await ask(h, "acme/big", "Where are traces received?");

    const result = h.gateway.requests[1].messages.find((message) => message.role === "tool")?.content ?? "";
    expect(result).toContain("src/worker/traces/otlp/receiver.rs");
    expect(result).toContain('1: route("/v1/traces", post(receive_traces))');
    expect(result).toContain("Scanned 60 of 121 files");
    expect(h.store.listSources(investigation.id).map((source) => source.path)).toEqual(["src/worker/traces/otlp/receiver.rs"]);
  });
});

describe("negative results", () => {
  it("prefers entry-point and routing files when no path mentions the search words (the real /health/ready miss)", () => {
    const leaves = Array.from({ length: 300 }, (_, index) => ({ path: `src/worker/crates/c${index}/src/util${index}.rs`, size: 100 }));
    const ranked = rankGrepCandidates([...leaves, { path: "src/worker/crates/lens/src/lib.rs", size: 9000 }], "/health/ready");
    expect(ranked.slice(0, 60).map((entry) => entry.path)).toContain("src/worker/crates/lens/src/lib.rs");
  });

  it("says a partial search with no matches does not prove absence", async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 100; index += 1) files[`src/f${index}.rs`] = "fn x() {}\n";
    const h = harness({
      repos: { "acme/big": { files } },
      script: (_request, index) => (index === 0 ? reply([toolCall("grep_files", { text: "/health/ready" })]) : reply([report({ evidence_claims: [] })])),
    });
    await ask(h, "acme/big", "Where is /health/ready?");
    const result = h.gateway.requests[1].messages.find((message) => message.role === "tool")?.content ?? "";
    expect(result).toContain("40 other files under / were NOT searched, so this does not show that the text is absent");
    const system = String(h.gateway.requests[0].messages[0].content);
    expect(system).toContain("cannot show that something is absent");
  });

  it("reports a complete search as complete", async () => {
    const h = harness({
      script: (_request, index) => (index === 0 ? reply([toolCall("grep_files", { text: "nonexistent-token" })]) : reply([report({ evidence_claims: [] })])),
    });
    await ask(h, "acme/widget", "q?");
    const result = h.gateway.requests[1].messages.find((message) => message.role === "tool")?.content ?? "";
    expect(result).toContain("No matches for “nonexistent-token” in all 2 candidate files under /.");
  });
});
