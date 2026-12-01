import type { Claim, Report, Source } from "../store.ts";
import type { ReportInput } from "./tools.ts";

const CITATION = /\[(S\d+)\]/g;
const CITATION_GROUP = /\[\s*(S\d+(?:\s*[,;]\s*S\d+)+)\s*\]/g;

/**
 * Rewrites grouped citations such as [S1, S3] into [S1][S3] so every ID is checked and linked, and moves
 * citations that trail a closing code fence (```` ``` [S1] ````) onto their own line so the fence closes.
 */
export function splitCitationGroups(text: string): string {
  return text
    .replace(CITATION_GROUP, (_match, group: string) =>
      group
        .split(/[,;]/)
        .map((ref) => `[${ref.trim()}]`)
        .join(""),
    )
    .replace(/^([ \t]*`{3,})[ \t]+((?:\[S\d+\][ \t]*)+)$/gm, "$1\n\n$2");
}
const MIN_QUOTE_FRAGMENT = 6;

export type ExcerptLookup = (ref: string) => string | null;

function normalize(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*\d+:\s?/, ""))
    .join(" ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function quoteAppearsIn(quote: string, excerpt: string): boolean {
  const haystack = normalize(excerpt);
  const fragments = quote
    .split(/\.\.\.|…/)
    .map(normalize)
    .map((fragment) => fragment.replace(/^["'`]+|["'`]+$/g, "").trim())
    .filter(Boolean);
  if (fragments.length === 0) return false;
  return fragments.every((fragment) => fragment.replace(/\s/g, "").length >= MIN_QUOTE_FRAGMENT && haystack.includes(fragment));
}

export function validateReport(input: ReportInput, excerptFor: ExcerptLookup, coverage: Iterable<string>): Report {
  const removed = new Set<string>();
  const known = (ref: string) => excerptFor(ref) !== null;
  const cleanText = (text: string) =>
    splitCitationGroups(text).replace(CITATION, (match, ref: string) => {
      if (known(ref)) return match;
      removed.add(ref);
      return "";
    });
  const cleanClaim = (claim: { text: string; sources: string[] }): Claim => {
    const sources = [...new Set(claim.sources)].filter((ref) => {
      if (known(ref)) return true;
      removed.add(ref);
      return false;
    });
    const inline = [...splitCitationGroups(claim.text).matchAll(CITATION)].map((match) => match[1]).filter(known);
    return { text: cleanText(claim.text).trim(), sources: [...new Set([...sources, ...inline])] };
  };

  const quoted: Claim[] = [];
  const inferences: Claim[] = input.inferences.map(cleanClaim);
  for (const raw of input.evidence_claims) {
    const claim = cleanClaim(raw);
    if (claim.sources.length === 0) {
      inferences.push({ ...claim, text: `${claim.text} (unconfirmed: it cited no retrieved source)` });
      continue;
    }
    const supporting = claim.sources.filter((ref) => quoteAppearsIn(raw.quote, excerptFor(ref) ?? ""));
    if (supporting.length === 0) {
      inferences.push({ ...claim, text: `${claim.text} (unconfirmed: its quote was not found in the cited source)` });
      continue;
    }
    quoted.push({ text: claim.text, sources: supporting, quote: raw.quote.trim() });
  }

  return {
    summary: cleanText(input.summary).trim(),
    answer: cleanText(input.answer).trim(),
    quotedClaims: quoted,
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
    quotedClaims: [],
    inferences: [],
    unresolved: ["The original question was not fully answered. Ask again or narrow the question to continue."],
    reproductionSteps: [],
    coverageNotes: [...new Set(input.coverage)],
    removedCitations: [],
  };
}
