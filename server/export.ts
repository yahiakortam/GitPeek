import { splitCitationGroups } from "./agent/report.ts";
import type { Investigation, Report, Source, Turn } from "./store.ts";

export function exportMarkdown(investigation: Investigation, turns: Turn[], sources: Source[], lensUrl: string | null): string {
  const repo = `${investigation.owner}/${investigation.repo}`;
  const lines: string[] = [
    `# GitPeek investigation: ${repo}`,
    "",
    `- Repository: https://github.com/${repo}`,
    `- Pinned commit: ${investigation.commitSha ? `[${investigation.commitSha}](https://github.com/${repo}/tree/${investigation.commitSha}) on ${investigation.defaultBranch}` : "not resolved"}`,
    `- Started: ${investigation.createdAt}`,
    `- Exported: ${new Date().toISOString()}`,
    ...(lensUrl ? [`- Lens trace for this investigation: ${lensUrl}`] : []),
    "",
    "> Findings come from reading code, issues and pull requests. GitPeek does not run repository code, so runtime behavior was not reproduced.",
    "",
  ];
  const byRef = new Map(sources.map((source) => [source.ref, source]));
  for (const turn of turns) {
    lines.push(`## ${turn.seq}. ${turn.question}`, "");
    lines.push(`Status: ${turn.status}${turn.error ? ` (${turn.error})` : ""}`);
    const usage = turn.usage;
    lines.push(
      `Usage: ${usage.modelCalls} model calls, ${usage.toolCalls} tool calls, ${usage.inputTokens ?? "unavailable"} input tokens, ${usage.outputTokens ?? "unavailable"} output tokens, cost ${usage.costUsd === null ? "unavailable" : `$${usage.costUsd.toFixed(5)}`}${usage.model ? `, model ${usage.model}` : ""}`,
    );
    if (turn.traceId) lines.push(`OpenTelemetry trace ID for this question: ${turn.traceId} (stored in Lens as lens.original_trace_id)`);
    lines.push("");
    if (turn.report) lines.push(...reportLines(turn.report, byRef));
    else lines.push("_No report was produced._", "");
  }
  lines.push("## Sources", "");
  for (const source of sources) {
    lines.push(`- **${source.ref}** [${source.title}](${source.url})`);
  }
  lines.push("");
  return lines.join("\n");
}

function linkCitations(text: string, byRef: Map<string, Source>): string {
  return splitCitationGroups(text).replace(/\[(S\d+)\]/g, (match, ref: string) => {
    const source = byRef.get(ref);
    return source ? `[[${ref}]](${source.url})` : match;
  });
}

function reportLines(report: Report, byRef: Map<string, Source>): string[] {
  const cite = (refs: string[]) => refs.map((ref) => linkCitations(`[${ref}]`, byRef)).join(" ");
  const lines = [
    "### Answer",
    "",
    linkCitations(report.answer, byRef),
    "",
    "_Citations in the answer link to sources GitPeek retrieved. GitPeek does not check that every sentence is supported by its citation._",
    "",
  ];
  if (report.quotedClaims.length) {
    lines.push(
      "### Claims with quoted evidence",
      "",
      "_GitPeek confirmed that each quote appears in the cited source. Whether the quote supports the claim is for the reader to judge._",
      "",
      ...report.quotedClaims.map((claim) => `- ${linkCitations(claim.text, byRef)} ${cite(claim.sources)}${claim.quote ? `\n  > ${claim.quote.replace(/\n/g, " ")}` : ""}`.trimEnd()),
      "",
    );
  }
  if (report.inferences.length) {
    lines.push("### Inferred or unconfirmed", "", ...report.inferences.map((item) => `- ${linkCitations(item.text, byRef)} ${cite(item.sources)}`.trimEnd()), "");
  }
  if (report.unresolved.length) lines.push("### Unresolved questions", "", ...report.unresolved.map((item) => `- ${item}`), "");
  if (report.reproductionSteps.length) {
    lines.push("### Suggested reproduction steps (not executed by GitPeek)", "", ...report.reproductionSteps.map((item, index) => `${index + 1}. ${item}`), "");
  }
  if (report.coverageNotes.length) lines.push("### Coverage notes", "", ...report.coverageNotes.map((item) => `- ${item}`), "");
  if (report.removedCitations.length) {
    lines.push(`_GitPeek removed citations to sources that were never retrieved: ${report.removedCitations.join(", ")}_`, "");
  }
  return lines;
}
