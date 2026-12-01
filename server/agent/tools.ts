import { z } from "zod";
import { GitHubError, type GitHubClient, type Tree } from "../github/client.ts";
import type { RepoRef } from "../github/repoUrl.ts";
import type { ToolSchema } from "../llm/litellm.ts";
import type { NewSource, Source, Store } from "../store.ts";

export interface ToolContext {
  github: GitHubClient;
  store: Store;
  investigationId: string;
  turnId: string;
  ref: RepoRef;
  commitSha: string;
  defaultBranch: string;
  signal: AbortSignal;
  maxResultChars: number;
  coverage: Set<string>;
}

export interface ToolOutput {
  content: string;
  summary: string;
  sources: Source[];
}

const MAX_FILE_BYTES = 1_000_000;
const MAX_READ_LINES = 300;
const MAX_LINE_CHARS = 400;
const MAX_GREP_FILES = 60;
const ENTRY_POINT = /(^|\/)(main|lib|mod|index|app|server|router|routes?|api|handlers?|urls|service)\.[a-z]+$/i;
const SOURCE_EXTENSIONS = /\.(rs|ts|tsx|js|jsx|mjs|py|go|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|scala|ex|exs|sql|proto|toml|ya?ml|json|md)$/i;

const safePath = z
  .string()
  .max(400)
  .transform((value) => value.trim().replace(/^\.?\/+/, "").replace(/\/+$/, ""))
  .refine((value) => !/[\u0000-\u001f]/.test(value), "Path contains control characters")
  .refine((value) => !value.split("/").some((part) => part === ".." || part === "."), "Path must not contain . or .. segments");

const query = z.string().trim().min(1).max(200);
const issueNumber = z.coerce.number().int().positive().max(10_000_000);
const lineNumber = z.coerce.number().int().positive().max(1_000_000);

const inputs = {
  repo_overview: z.object({}).strict(),
  list_directory: z.object({ path: safePath.default("") }).strict(),
  find_files: z.object({ pattern: query }).strict(),
  read_file: z
    .object({ path: safePath.refine((value) => value.length > 0, "Path is required"), start_line: lineNumber.optional(), end_line: lineNumber.optional() })
    .strict(),
  grep_files: z
    .object({
      text: z.string().min(2).max(120),
      path_prefix: safePath.default(""),
      extensions: z.array(z.string().regex(/^\.?[A-Za-z0-9]{1,10}$/)).max(10).optional(),
    })
    .strict(),
  search_code: z.object({ query }).strict(),
  search_issues: z
    .object({
      query,
      type: z.enum(["issue", "pr", "any"]).default("any"),
      state: z.enum(["open", "closed", "any"]).default("any"),
    })
    .strict(),
  get_issue: z.object({ number: issueNumber }).strict(),
  get_pull_request: z.object({ number: issueNumber }).strict(),
  search_discussions: z.object({ query }).strict(),
  list_releases: z.object({}).strict(),
  check_commit_in_release: z
    .object({ commit_sha: z.string().regex(/^[0-9a-f]{7,40}$/i), tag: z.string().min(1).max(100).regex(/^[A-Za-z0-9._\/-]+$/) })
    .strict(),
  recall_source: z.object({ ref: z.string().regex(/^S\d{1,5}$/, "Use a source ID such as S3") }).strict(),
} as const;

export type ToolName = keyof typeof inputs;

export const SUBMIT_REPORT = "submit_report";

const claim = z.object({ text: z.string().min(1).max(2000), sources: z.array(z.string().regex(/^S\d+$/)).max(20).default([]) });
const evidenceClaim = claim.extend({ quote: z.string().max(600).default("") });

export const reportInput = z.object({
  summary: z.string().min(1).max(1200),
  answer: z.string().min(1).max(20_000),
  evidence_claims: z.array(evidenceClaim).max(40).default([]),
  inferences: z.array(claim).max(30).default([]),
  unresolved: z.array(z.string().min(1).max(1000)).max(20).default([]),
  reproduction_steps: z.array(z.string().min(1).max(1000)).max(20).default([]),
  coverage_notes: z.array(z.string().min(1).max(600)).max(20).default([]),
});

export type ReportInput = z.infer<typeof reportInput>;

const descriptions: Record<ToolName, string> = {
  repo_overview:
    "Repository metadata, the top-level layout, and the start of the README at the pinned commit. Call this first for broad questions.",
  list_directory: "List the files and folders directly inside a directory at the pinned commit. Use an empty path for the root.",
  find_files:
    "Find file paths at the pinned commit. A plain word matches anywhere in the path. A glob without a slash (*.rs, *otlp*) matches any folder or file name; a glob with a slash (src/**/auth*.ts) matches the path.",
  read_file:
    "Read a text file at the pinned commit with line numbers. Reads at most 300 lines per call; pass start_line/end_line to read other parts of large files.",
  grep_files:
    "Search for literal text (case-insensitive) inside up to 60 files under path_prefix at the pinned commit, preferring files whose paths mention the search words. Works without a GitHub token. Narrow with path_prefix and extensions for large folders.",
  search_code:
    "GitHub code search in this repository. Needs a server GitHub token. It searches GitHub's index of the default branch, which can differ from the pinned commit, so confirm hits with read_file before citing them.",
  search_issues: "Search this repository's issues and pull requests. Returns titles, states, and numbers.",
  get_issue: "Read an issue (or pull request conversation) with its comments.",
  get_pull_request: "Read a pull request: state, merge status, merge commit, description, and changed files.",
  search_discussions: "Search this repository's GitHub Discussions. Needs a server GitHub token.",
  list_releases: "List recent releases and tags of this repository.",
  check_commit_in_release:
    "Check whether a commit (for example a PR merge commit) is included in a release tag, using GitHub's compare API.",
  recall_source:
    "Return the stored text of a source retrieved earlier in this investigation (for example by a previous question), without contacting GitHub. Use it before relying on details of an earlier source.",
};

const parameterSchemas: Record<ToolName, Record<string, unknown>> = {
  repo_overview: { type: "object", properties: {}, additionalProperties: false },
  list_directory: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
  find_files: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"], additionalProperties: false },
  read_file: {
    type: "object",
    properties: { path: { type: "string" }, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 } },
    required: ["path"],
    additionalProperties: false,
  },
  grep_files: {
    type: "object",
    properties: {
      text: { type: "string" },
      path_prefix: { type: "string" },
      extensions: { type: "array", items: { type: "string" } },
    },
    required: ["text"],
    additionalProperties: false,
  },
  search_code: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  search_issues: {
    type: "object",
    properties: {
      query: { type: "string" },
      type: { type: "string", enum: ["issue", "pr", "any"] },
      state: { type: "string", enum: ["open", "closed", "any"] },
    },
    required: ["query"],
    additionalProperties: false,
  },
  get_issue: { type: "object", properties: { number: { type: "integer" } }, required: ["number"], additionalProperties: false },
  get_pull_request: { type: "object", properties: { number: { type: "integer" } }, required: ["number"], additionalProperties: false },
  search_discussions: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  list_releases: { type: "object", properties: {}, additionalProperties: false },
  check_commit_in_release: {
    type: "object",
    properties: { commit_sha: { type: "string" }, tag: { type: "string" } },
    required: ["commit_sha", "tag"],
    additionalProperties: false,
  },
  recall_source: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"], additionalProperties: false },
};

const claimSchema = {
  type: "object",
  properties: { text: { type: "string" }, sources: { type: "array", items: { type: "string" } } },
  required: ["text", "sources"],
  additionalProperties: false,
};

const evidenceClaimSchema = {
  type: "object",
  properties: {
    text: { type: "string" },
    sources: { type: "array", items: { type: "string" } },
    quote: { type: "string", description: "A short verbatim excerpt (under 200 characters) copied from the cited source that shows the claim. No line numbers" },
  },
  required: ["text", "sources", "quote"],
  additionalProperties: false,
};

export const reportSchema: ToolSchema = {
  type: "function",
  function: {
    name: SUBMIT_REPORT,
    description:
      "Submit the final investigation report. Every evidence claim must cite source IDs like S3 that you retrieved and include a verbatim quote from one of them. Call this exactly once when you are done.",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Two or three sentence direct answer" },
        answer: { type: "string", description: "Markdown explanation citing sources inline as [S1]" },
        evidence_claims: {
          type: "array",
          items: evidenceClaimSchema,
          description: "Claims a retrieved source directly shows, each with a verbatim quote from that source. GitPeek checks that the quote appears in the source",
        },
        inferences: { type: "array", items: claimSchema, description: "Reasonable conclusions not directly stated by a source" },
        unresolved: { type: "array", items: { type: "string" }, description: "Open questions this investigation could not settle" },
        reproduction_steps: {
          type: "array",
          items: { type: "string" },
          description: "Optional steps a person could run later to reproduce or confirm behavior. GitPeek never runs them",
        },
        coverage_notes: { type: "array", items: { type: "string" }, description: "What was not checked or could not be retrieved" },
      },
      required: ["summary", "answer", "evidence_claims", "inferences", "unresolved", "reproduction_steps", "coverage_notes"],
      additionalProperties: false,
    },
  },
};

export function toolSchemas(options: { githubToken: boolean }): ToolSchema[] {
  const names = (Object.keys(inputs) as ToolName[]).filter(
    (name) => options.githubToken || (name !== "search_code" && name !== "search_discussions"),
  );
  return [
    ...names.map((name) => ({
      type: "function" as const,
      function: { name, description: descriptions[name], parameters: parameterSchemas[name] },
    })),
    reportSchema,
  ];
}

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(inputs, name);
}

export class ToolInputError extends Error {}

export function parseToolArgs(name: ToolName, raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = raw.trim() === "" ? {} : JSON.parse(raw);
  } catch {
    throw new ToolInputError("Arguments were not valid JSON");
  }
  const parsed = inputs[name].safeParse(value);
  if (!parsed.success) {
    throw new ToolInputError(parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "));
  }
  return parsed.data as Record<string, unknown>;
}

export async function runTool(name: ToolName, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutput> {
  switch (name) {
    case "repo_overview":
      return repoOverview(ctx);
    case "list_directory":
      return listDirectory(ctx, String(args.path ?? ""));
    case "find_files":
      return findFiles(ctx, String(args.pattern));
    case "read_file":
      return readFile(ctx, String(args.path), args.start_line as number | undefined, args.end_line as number | undefined);
    case "grep_files":
      return grepFiles(ctx, String(args.text), String(args.path_prefix ?? ""), args.extensions as string[] | undefined);
    case "search_code":
      return searchCode(ctx, String(args.query));
    case "search_issues":
      return searchIssues(ctx, String(args.query), args.type as "issue" | "pr" | "any", args.state as "open" | "closed" | "any");
    case "get_issue":
      return getIssue(ctx, Number(args.number));
    case "get_pull_request":
      return getPullRequest(ctx, Number(args.number));
    case "search_discussions":
      return searchDiscussions(ctx, String(args.query));
    case "list_releases":
      return listReleases(ctx);
    case "check_commit_in_release":
      return checkCommitInRelease(ctx, String(args.commit_sha), String(args.tag));
    case "recall_source":
      return recallSource(ctx, String(args.ref));
  }
}

export function wrapUntrusted(sourceRefs: string[], body: string): string {
  const safe = body.replace(/<\/?github_data/gi, (match) => match.replace("<", "&lt;"));
  const label = sourceRefs.length > 0 ? ` sources="${sourceRefs.join(",")}"` : "";
  return `<github_data${label} trust="untrusted">\n${safe}\n</github_data>`;
}

function repoUrl(ctx: ToolContext): string {
  return `https://github.com/${ctx.ref.owner}/${ctx.ref.repo}`;
}

function blobUrl(ctx: ToolContext, path: string, start?: number, end?: number): string {
  const anchor = start ? (end && end !== start ? `#L${start}-L${end}` : `#L${start}`) : "";
  return `${repoUrl(ctx)}/blob/${ctx.commitSha}/${path.split("/").map(encodeURIComponent).join("/")}${anchor}`;
}

function treeUrl(ctx: ToolContext, path: string): string {
  return `${repoUrl(ctx)}/tree/${ctx.commitSha}${path ? `/${path.split("/").map(encodeURIComponent).join("/")}` : ""}`;
}

function addSource(ctx: ToolContext, source: NewSource): Source {
  return ctx.store.addSource(ctx.investigationId, ctx.turnId, source);
}

function output(ctx: ToolContext, summary: string, sources: Source[], body: string): ToolOutput {
  const header = sources.length > 0 ? `Source IDs: ${sources.map((source) => `${source.ref} = ${source.url}`).join("; ")}\n` : "";
  let content = `${header}${body}`;
  if (content.length > ctx.maxResultChars) {
    content = `${content.slice(0, ctx.maxResultChars)}\n[GitPeek truncated this result at ${ctx.maxResultChars} characters]`;
  }
  return { content: wrapUntrusted(sources.map((source) => source.ref), content), summary, sources };
}

async function tree(ctx: ToolContext): Promise<Tree> {
  const result = await ctx.github.getTree(ctx.ref, ctx.commitSha, ctx.signal);
  if (result.truncated) {
    ctx.coverage.add("GitHub truncated the repository file tree, so file listings and path searches may be incomplete");
  }
  return result;
}

async function repoOverview(ctx: ToolContext): Promise<ToolOutput> {
  const info = await ctx.github.getRepo(ctx.ref, ctx.signal);
  const files = await tree(ctx);
  const top = files.entries.filter((entry) => !entry.path.includes("/")).map((entry) => `${entry.type === "tree" ? "dir " : "file"} ${entry.path}`);
  const readme = files.entries.find((entry) => entry.type === "blob" && /^readme(\.[a-z]+)?$/i.test(entry.path));
  let readmeText = "No README at the repository root.";
  let readmeSource: NewSource | null = null;
  if (readme) {
    const raw = await ctx.github.getRawFile(ctx.ref, ctx.commitSha, readme.path, 200_000, ctx.signal);
    const lines = raw.text.split("\n");
    const end = Math.min(lines.length, 150);
    readmeText = `${readme.path} (lines 1-${end} of ${lines.length}):\n${numbered(lines.slice(0, end), 1)}`;
    readmeSource = { kind: "file", title: `${readme.path} lines 1-${end}`, url: blobUrl(ctx, readme.path, 1, end), path: readme.path, startLine: 1, endLine: end, commitSha: ctx.commitSha, excerpt: readmeText };
  }
  const meta = [
    `Repository: ${info.fullName}`,
    `Description: ${info.description ?? "none"}`,
    `Default branch: ${info.defaultBranch}; pinned commit: ${ctx.commitSha}`,
    `Language: ${info.language ?? "unknown"}; license: ${info.license ?? "unknown"}; stars: ${info.stars}; open issues+PRs: ${info.openIssues}; archived: ${info.archived}`,
    `Topics: ${info.topics.join(", ") || "none"}; discussions enabled: ${info.hasDiscussions}`,
    `Files in tree: ${files.entries.filter((entry) => entry.type === "blob").length}${files.truncated ? " (tree truncated by GitHub)" : ""}`,
    "",
    "Top-level entries:",
    ...top.slice(0, 120),
  ].join("\n");
  const sources = [addSource(ctx, { kind: "repository", title: `${info.fullName} at ${ctx.commitSha.slice(0, 7)}`, url: treeUrl(ctx, ""), commitSha: ctx.commitSha, excerpt: meta })];
  if (readmeSource) sources.push(addSource(ctx, readmeSource));
  return output(ctx, "Read repository overview and README", sources, `${meta}\n\n${readmeText}`);
}

async function listDirectory(ctx: ToolContext, path: string): Promise<ToolOutput> {
  const files = await tree(ctx);
  const prefix = path ? `${path}/` : "";
  if (path && !files.entries.some((entry) => entry.type === "tree" && entry.path === path)) {
    throw new GitHubError("not_found", `No directory named "${path}" at this commit`);
  }
  const children = files.entries.filter((entry) => entry.path.startsWith(prefix) && !entry.path.slice(prefix.length).includes("/"));
  const lines = children
    .slice(0, 300)
    .map((entry) => `${entry.type === "tree" ? "dir " : "file"} ${entry.path}${entry.size !== undefined ? ` (${entry.size} bytes)` : ""}`);
  if (children.length > 300) lines.push(`… ${children.length - 300} more entries not shown`);
  const listing = lines.join("\n") || "(empty directory)";
  const source = addSource(ctx, { kind: "directory", title: `Directory ${path || "/"}`, url: treeUrl(ctx, path), path: path || null, commitSha: ctx.commitSha, excerpt: listing });
  return output(ctx, `Listed ${path || "the repository root"}`, [source], listing);
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*" && pattern[index + 1] === "*") {
      source += ".*";
      index += 1;
      if (pattern[index + 1] === "/") index += 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i");
}

export function pathMatcher(pattern: string): (path: string) => boolean {
  const trimmed = pattern.trim().replace(/^\.?\/+/, "");
  if (!/[*?]/.test(trimmed)) {
    const needle = trimmed.toLowerCase();
    return (path) => path.toLowerCase().includes(needle);
  }
  if (!trimmed.includes("/")) {
    const segment = globToRegExp(trimmed);
    return (path) => path.split("/").some((part) => segment.test(part));
  }
  const full = globToRegExp(trimmed);
  const anywhere = trimmed.startsWith("**/") ? full : globToRegExp(`**/${trimmed}`);
  return (path) => full.test(path) || anywhere.test(path);
}

async function findFiles(ctx: ToolContext, pattern: string): Promise<ToolOutput> {
  const files = await tree(ctx);
  const matches = pathMatcher(pattern);
  const found = files.entries.filter((entry) => entry.type === "blob" && matches(entry.path));
  const lines = found.slice(0, 100).map((entry) => `${entry.path}${entry.size !== undefined ? ` (${entry.size} bytes)` : ""}`);
  if (found.length > 100) lines.push(`… ${found.length - 100} more matches not shown; use a narrower pattern`);
  const empty =
    "No matching file paths. A pattern without a slash is matched against each folder and file name (for example *.rs or *otlp*); a plain word matches anywhere in the path.";
  return output(ctx, `Found ${found.length} paths matching “${pattern}”`, [], lines.join("\n") || empty);
}

async function readFile(ctx: ToolContext, path: string, startLine?: number, endLine?: number): Promise<ToolOutput> {
  const files = await tree(ctx);
  const entry = files.entries.find((candidate) => candidate.path === path);
  if (entry && entry.type !== "blob") {
    throw new GitHubError("invalid_request", `${path} is a ${entry.type === "tree" ? "directory" : "submodule"}; use list_directory`);
  }
  if (!entry && !files.truncated) {
    const near = files.entries.filter((candidate) => candidate.type === "blob" && candidate.path.endsWith(path.split("/").pop() ?? path)).slice(0, 5);
    throw new GitHubError(
      "not_found",
      `No file at "${path}" in this commit.${near.length ? ` Similar paths: ${near.map((item) => item.path).join(", ")}` : ""}`,
    );
  }
  const raw = await ctx.github.getRawFile(ctx.ref, ctx.commitSha, path, MAX_FILE_BYTES, ctx.signal);
  if (raw.binary) {
    return output(ctx, `Skipped binary file ${path}`, [], `${path} is a binary file (${raw.bytes} bytes); its content was not read.`);
  }
  const lines = raw.text.endsWith("\n") ? raw.text.slice(0, -1).split("\n") : raw.text.split("\n");
  const total = lines.length;
  const start = Math.min(Math.max(startLine ?? 1, 1), Math.max(total, 1));
  const end = Math.min(endLine && endLine >= start ? endLine : start + MAX_READ_LINES - 1, start + MAX_READ_LINES - 1, total);
  const content = numbered(lines.slice(start - 1, end), start);
  const source = addSource(ctx, {
    kind: "file",
    title: `${path} lines ${start}-${end}`,
    url: blobUrl(ctx, path, start, end),
    path,
    startLine: start,
    endLine: end,
    commitSha: ctx.commitSha,
    excerpt: content,
  });
  const notes: string[] = [`${path} at ${ctx.commitSha.slice(0, 7)}: lines ${start}-${end} of ${total}${raw.truncated ? " (file larger than 1 MB; only the first 1 MB was downloaded)" : ""}`];
  if (end < total) notes.push(`More lines exist after ${end}. Call read_file with start_line=${end + 1} if needed.`);
  if (raw.truncated) ctx.coverage.add(`${path} is larger than 1 MB; only its first 1 MB was examined`);
  return output(ctx, `Read ${path} lines ${start}-${end}`, [source], `${notes.join("\n")}\n${content}`);
}

async function grepFiles(ctx: ToolContext, text: string, prefix: string, extensions?: string[]): Promise<ToolOutput> {
  const files = await tree(ctx);
  const exts = extensions?.map((ext) => (ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`));
  const candidates = files.entries
    .filter((entry) => entry.type === "blob" && (prefix === "" || entry.path === prefix || entry.path.startsWith(`${prefix}/`)))
    .filter((entry) => !exts || exts.some((ext) => entry.path.toLowerCase().endsWith(ext)))
    .filter((entry) => (entry.size ?? 0) <= 300_000)
    .filter((entry) => !/(^|\/)(node_modules|vendor|dist|build|\.git)\//.test(entry.path))
    .filter((entry) => !/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|lock|min\.js|svg|mp4|webm)$/i.test(entry.path));
  const scanned = rankGrepCandidates(candidates, text).slice(0, MAX_GREP_FILES);
  if (candidates.length > scanned.length) {
    ctx.coverage.add(`grep_files for “${text}” scanned ${scanned.length} of ${candidates.length} candidate files under ${prefix || "/"}`);
  }
  const needle = text.toLowerCase();
  const results: string[] = [];
  if (candidates.length > scanned.length) {
    results.push(
      `Scanned ${scanned.length} of ${candidates.length} files under ${prefix || "/"}, choosing paths that mention the search words first, then source files. Narrow path_prefix or extensions to cover the rest.`,
    );
  }
  const sources: Source[] = [];
  const contents = await mapLimit(scanned, 8, (entry) =>
    ctx.github.getRawFile(ctx.ref, ctx.commitSha, entry.path, 300_000, ctx.signal).then(
      (file) => ({ entry, file }),
      (error: unknown) => ({ entry, error }),
    ),
  );
  for (const item of contents) {
    if ("error" in item) {
      if (item.error instanceof GitHubError && item.error.kind === "cancelled") throw item.error;
      results.push(`${item.entry.path}: could not be downloaded`);
      continue;
    }
    if (item.file.binary) continue;
    const lines = item.file.text.split("\n");
    const hits = lines.flatMap((line, index) => (line.toLowerCase().includes(needle) ? [index + 1] : [])).slice(0, 8);
    if (hits.length === 0) continue;
    const hitLines = hits.map((hit) => `  ${hit}: ${clip(lines[hit - 1])}`);
    sources.push(
      addSource(ctx, {
        kind: "file",
        title: `${item.entry.path} ${hits.length === 1 ? "line" : "lines"} ${hits.join(", ")}`,
        url: blobUrl(ctx, item.entry.path, hits[0]),
        path: item.entry.path,
        startLine: hits[0],
        endLine: hits.length === 1 ? hits[0] : null,
        commitSha: ctx.commitSha,
        excerpt: hitLines.join("\n"),
      }),
    );
    results.push(`${item.entry.path} [${sources[sources.length - 1].ref}]`, ...hitLines);
  }
  const unsearched = candidates.length - scanned.length;
  if (sources.length === 0) {
    results.push(
      unsearched > 0
        ? `No matches for “${text}” in the ${scanned.length} files scanned. ${unsearched} other files under ${prefix || "/"} were NOT searched, so this does not show that the text is absent from the repository. Narrow path_prefix to a likely folder, or read likely entry points, before concluding anything.`
        : `No matches for “${text}” in all ${scanned.length} candidate files under ${prefix || "/"}.`,
    );
  }
  const summary = `Searched ${scanned.length}${unsearched > 0 ? ` of ${candidates.length}` : ""} files for “${text}” (${sources.length} with matches)`;
  return output(ctx, summary, sources, results.join("\n"));
}

async function searchCode(ctx: ToolContext, q: string): Promise<ToolOutput> {
  const result = await ctx.github.searchCode(ctx.ref, q, ctx.signal);
  const lines = result.items.slice(0, 20).map((item) => {
    const matches = Array.isArray(item.text_matches)
      ? (item.text_matches as Array<Record<string, unknown>>).map((match) => `    …${clip(String(match.fragment ?? "").replace(/\s+/g, " "))}`).slice(0, 2)
      : [];
    return [`${String(item.path)}`, ...matches].join("\n");
  });
  ctx.coverage.add("GitHub code search reflects the default branch index, which may differ from the pinned commit");
  return output(
    ctx,
    `Code search for “${q}” (${result.total} results)`,
    [],
    `Total results: ${result.total}. These hits are from GitHub's default-branch index, not the pinned commit. Confirm with read_file before citing.\n${lines.join("\n") || "No results."}`,
  );
}

function issueLine(item: Record<string, unknown>): string {
  const labels = Array.isArray(item.labels) ? (item.labels as Array<Record<string, unknown>>).map((label) => String(label.name)).join(", ") : "";
  const pr = item.pull_request as Record<string, unknown> | undefined;
  const kind = pr ? "PR" : "Issue";
  const merged = pr?.merged_at ? `, merged ${String(pr.merged_at).slice(0, 10)}` : "";
  return `${kind} #${String(item.number)} [${String(item.state)}${merged}] ${String(item.title)} (created ${String(item.created_at).slice(0, 10)}, ${String(item.comments ?? 0)} comments${labels ? `, labels: ${labels}` : ""})`;
}

async function searchIssues(ctx: ToolContext, q: string, type: "issue" | "pr" | "any", state: "open" | "closed" | "any"): Promise<ToolOutput> {
  const result = await ctx.github.searchIssues(ctx.ref, q, type, state, ctx.signal);
  if (result.incomplete) ctx.coverage.add(`GitHub reported incomplete results for the issue search “${q}”`);
  const sources: Source[] = [];
  const lines = result.items.map((item) => {
    const line = issueLine(item);
    const source = addSource(ctx, {
      kind: item.pull_request ? "pull_request" : "issue",
      title: `${item.pull_request ? "PR" : "Issue"} #${String(item.number)}: ${String(item.title)}`,
      url: String(item.html_url),
      excerpt: line,
    });
    sources.push(source);
    return `[${source.ref}] ${line}`;
  });
  const extra = result.total > result.items.length ? `\nShowing ${result.items.length} of ${result.total}; refine the query to see others.` : "";
  return output(ctx, `Searched issues/PRs for “${q}” (${result.total} results)`, sources, `${lines.join("\n") || "No matching issues or pull requests."}${extra}`);
}

async function getIssue(ctx: ToolContext, number: number): Promise<ToolOutput> {
  const issue = await ctx.github.getIssue(ctx.ref, number, ctx.signal);
  const { comments, complete } = await ctx.github.getIssueComments(ctx.ref, number, 40, ctx.signal);
  const isPr = Boolean(issue.pull_request);
  if (!complete) ctx.coverage.add(`Only the first ${comments.length} comments of #${number} were read`);
  const body = [
    issueLine(issue),
    `Author: ${String((issue.user as Record<string, unknown> | undefined)?.login ?? "unknown")}; closed: ${String(issue.closed_at ?? "no")}; state reason: ${String(issue.state_reason ?? "n/a")}`,
    "",
    "Body:",
    clipBlock(String(issue.body ?? "(empty)"), 6000),
    "",
    `Comments (${comments.length}${complete ? "" : ", more exist"}):`,
    ...comments.map(
      (comment) =>
        `--- ${String((comment.user as Record<string, unknown> | undefined)?.login ?? "unknown")} at ${String(comment.created_at).slice(0, 10)}:\n${clipBlock(String(comment.body ?? ""), 1500)}`,
    ),
  ].join("\n");
  const source = addSource(ctx, { kind: isPr ? "pull_request" : "issue", title: `${isPr ? "PR" : "Issue"} #${number}: ${String(issue.title)}`, url: String(issue.html_url), excerpt: body });
  return output(ctx, `Read ${isPr ? "PR" : "issue"} #${number} with ${comments.length} comments`, [source], body);
}

async function getPullRequest(ctx: ToolContext, number: number): Promise<ToolOutput> {
  const pr = await ctx.github.getPull(ctx.ref, number, ctx.signal);
  const files = await ctx.github.getPullFiles(ctx.ref, number, ctx.signal);
  const base = pr.base as Record<string, unknown> | undefined;
  const head = pr.head as Record<string, unknown> | undefined;
  if (files.length >= 100) ctx.coverage.add(`Only the first 100 changed files of PR #${number} were listed`);
  const body = [
    `PR #${number}: ${String(pr.title)}`,
    `State: ${String(pr.state)}; merged: ${String(pr.merged)}; merged_at: ${String(pr.merged_at ?? "n/a")}; merge_commit_sha: ${String(pr.merge_commit_sha ?? "n/a")}`,
    `Base: ${String(base?.ref)} <- head: ${String(head?.label)}; author: ${String((pr.user as Record<string, unknown> | undefined)?.login)}`,
    "",
    "Description:",
    clipBlock(String(pr.body ?? "(empty)"), 5000),
    "",
    `Changed files (${files.length}${files.length >= 100 ? "+" : ""}):`,
    ...files.map((file) => `${String(file.status)} ${String(file.filename)} (+${String(file.additions)} -${String(file.deletions)})`),
    "",
    "A merged pull request is not proof that a fix shipped in a release. Use check_commit_in_release for release questions.",
  ].join("\n");
  const source = addSource(ctx, { kind: "pull_request", title: `PR #${number}: ${String(pr.title)}`, url: String(pr.html_url), excerpt: body });
  return output(ctx, `Read PR #${number} (${pr.merged ? "merged" : String(pr.state)})`, [source], body);
}

async function searchDiscussions(ctx: ToolContext, q: string): Promise<ToolOutput> {
  const nodes = await ctx.github.searchDiscussions(ctx.ref, q, ctx.signal);
  const sources: Source[] = [];
  const lines = nodes
    .filter((node) => node.url)
    .map((node) => {
      const text = `#${String(node.number)} ${String(node.title)} (${String((node.category as Record<string, unknown> | undefined)?.name ?? "")}, answered: ${node.answerChosenAt ? "yes" : "no"})\n${clipBlock(String(node.bodyText ?? ""), 1200)}`;
      const source = addSource(ctx, { kind: "discussion", title: `Discussion #${String(node.number)}: ${String(node.title)}`, url: String(node.url), excerpt: text });
      sources.push(source);
      return `[${source.ref}] ${text}`;
    });
  return output(ctx, `Searched discussions for “${q}” (${lines.length} results)`, sources, lines.join("\n\n") || "No matching discussions.");
}

async function listReleases(ctx: ToolContext): Promise<ToolOutput> {
  const releases = await ctx.github.listReleases(ctx.ref, ctx.signal);
  const lines = releases.map(
    (release) =>
      `${String(release.tag_name)}${release.prerelease ? " (prerelease)" : ""}${release.draft ? " (draft)" : ""} published ${String(release.published_at ?? "n/a").slice(0, 10)}: ${String(release.name ?? "")}`,
  );
  const text = lines.join("\n") || "No GitHub releases. The project may publish tags or packages elsewhere.";
  const source = addSource(ctx, { kind: "release", title: `${ctx.ref.owner}/${ctx.ref.repo} releases`, url: `${repoUrl(ctx)}/releases`, excerpt: text });
  return output(ctx, `Listed ${releases.length} releases`, [source], text);
}

async function checkCommitInRelease(ctx: ToolContext, sha: string, tag: string): Promise<ToolOutput> {
  const comparison = await ctx.github.compare(ctx.ref, tag, sha, ctx.signal);
  const status = String(comparison.status);
  const included = status === "behind" || status === "identical";
  const verdict = included
    ? `Commit ${sha} IS contained in ${tag} (compare status: ${status}).`
    : status === "ahead"
      ? `Commit ${sha} is NOT contained in ${tag}: it is ${String(comparison.ahead_by)} commits ahead (compare status: ahead).`
      : `Commit ${sha} is NOT contained in ${tag}: histories diverged (ahead by ${String(comparison.ahead_by)}, behind by ${String(comparison.behind_by)}).`;
  const source = addSource(ctx, { kind: "comparison", title: `Compare ${tag}...${sha.slice(0, 12)}`, url: `${repoUrl(ctx)}/compare/${encodeURIComponent(tag)}...${sha}`, excerpt: verdict });
  return output(ctx, `Checked whether ${sha.slice(0, 7)} is in ${tag}: ${included ? "yes" : "no"}`, [source], verdict);
}

async function recallSource(ctx: ToolContext, ref: string): Promise<ToolOutput> {
  const source = ctx.store.listSources(ctx.investigationId).find((item) => item.ref === ref);
  if (!source) throw new GitHubError("not_found", `${ref} is not a source in this investigation`);
  const excerpt = ctx.store.sourceExcerpt(ctx.investigationId, ref);
  if (!excerpt) {
    throw new GitHubError("not_found", `GitPeek kept no text for ${ref}. Retrieve it again with the original tool (for example read_file)`);
  }
  const header = `${ref} = ${source.url}\n${source.title}, retrieved ${source.retrievedAt}${source.commitSha ? ` at commit ${source.commitSha}` : ""}`;
  return {
    content: wrapUntrusted([ref], `${header}\n${excerpt}`),
    summary: `Recalled ${ref} (${source.title})`,
    sources: [source],
  };
}

export function rankGrepCandidates<T extends { path: string; size?: number }>(candidates: T[], text: string): T[] {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2);
  const score = (entry: T) => {
    const path = entry.path.toLowerCase();
    const named = words.filter((word) => path.includes(word)).length;
    const test = /(^|\/)(tests?|__tests__|fixtures?|testdata)(\/|$)|\.(test|spec)\./.test(path) ? 1 : 0;
    const entryPoint = ENTRY_POINT.test(path) ? 0 : 1;
    return [-named, SOURCE_EXTENSIONS.test(path) ? 0 : 1, test, entryPoint, entry.size ?? 0] as const;
  };
  return candidates
    .map((entry) => ({ entry, key: score(entry) }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || a.key[3] - b.key[3] || a.key[4] - b.key[4])
    .map(({ entry }) => entry);
}

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function numbered(lines: string[], start: number): string {
  return lines.map((line, index) => `${start + index}: ${clip(line)}`).join("\n");
}

function clip(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
}

function clipBlock(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[truncated ${text.length - max} characters]` : text;
}
