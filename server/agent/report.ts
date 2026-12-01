import type { Claim, Report, Source } from "../store.ts";
import type { ReportInput } from "./tools.ts";

const CITATION = /\[(S\d+)\]/g;

export function validateReport(input: ReportInput, known: Set<string>, coverage: Iterable<string>): Report {
  const removed = new Set<string>();
  const cleanText = (text: string) =>
    text.replace(CITATION, (match, ref: string) => {
      if (known.has(ref)) return match;
      removed.add(ref);
      return "";
    });
  const cleanClaim = (claim: { text: string; sources: string[] }): Claim => {
    const sources = [...new Set(claim.sources)].filter((ref) => {
      if (known.has(ref)) return true;
      removed.add(ref);
      return false;
    });
    const inline = [...claim.text.matchAll(CITATION)].map((match) => match[1]).filter((ref) => known.has(ref));
    return { text: cleanText(claim.text).trim(), sources: [...new Set([...sources, ...inline])] };
  };

  const verified: Claim[] = [];
  const inferences: Claim[] = input.inferences.map(cleanClaim);
  for (const fact of input.verified_facts.map(cleanClaim)) {
    if (fact.sources.length > 0) verified.push(fact);
    else inferences.push({ text: `${fact.text} (moved from verified facts because it cited no retrieved source)`, sources: [] });
  }

  return {
    summary: cleanText(input.summary).trim(),
    answer: cleanText(input.answer).trim(),
    verifiedFacts: verified,
    inferences,
    unresolved: input.unresolved.map((item) => cleanText(item).trim()),
    reproductionSteps: input.reproduction_steps.map((item) => cleanText(item).trim()),
    coverageNotes: [...new Set([...input.coverage_notes.map((item) => cleanText(item).trim()), ...coverage])],
    removedCitations: [...removed].sort(),
  };
}

export function fallbackReport(input: {
  reason: string;
  turnSources: Source[];
  coverage: Iterable<string>;
  draft?: string | null;
}): Report {
  const listed = input.turnSources.slice(0, 40).map((source) => `- [${source.ref}] ${source.title}`);
  const answer = [
    `**This answer is incomplete.** ${input.reason}`,
    "",
    input.turnSources.length > 0
      ? "GitPeek retrieved the following evidence before stopping. It has not been summarized into a conclusion:"
      : "No evidence was retrieved before stopping.",
    ...listed,
  ];
  if (input.draft && input.draft.trim()) {
    answer.push("", "Unverified draft text from the model before it stopped:", "", `> ${input.draft.trim().slice(0, 2000).replace(/\n/g, "\n> ")}`);
  }
  return {
    summary: `Incomplete: ${input.reason}`,
    answer: answer.join("\n"),
    verifiedFacts: [],
    inferences: [],
    unresolved: ["The original question was not fully answered. Ask again or narrow the question to continue."],
    reproductionSteps: [],
    coverageNotes: [...new Set(input.coverage)],
    removedCitations: [],
  };
}
