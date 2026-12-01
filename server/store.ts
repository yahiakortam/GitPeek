import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export type TurnStatus = "queued" | "running" | "completed" | "partial" | "cancelled" | "failed";

export interface Investigation {
  id: string;
  owner: string;
  repo: string;
  title: string;
  commitSha: string | null;
  defaultBranch: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Claim {
  text: string;
  sources: string[];
  quote?: string;
}

export interface Report {
  summary: string;
  answer: string;
  quotedClaims: Claim[];
  inferences: Claim[];
  unresolved: string[];
  reproductionSteps: string[];
  coverageNotes: string[];
  removedCitations: string[];
}

export interface Usage {
  modelCalls: number;
  toolCalls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  model: string | null;
}

export interface Turn {
  id: string;
  investigationId: string;
  seq: number;
  question: string;
  status: TurnStatus;
  report: Report | null;
  error: string | null;
  traceId: string | null;
  usage: Usage;
  startedAt: string;
  finishedAt: string | null;
}

export interface ActivityEvent {
  id: number;
  turnId: string;
  at: string;
  kind: string;
  summary: string;
  detail: Record<string, unknown> | null;
}

export type SourceKind = "file" | "directory" | "repository" | "issue" | "pull_request" | "discussion" | "search" | "release" | "comparison";

export interface Source {
  ref: string;
  investigationId: string;
  turnId: string;
  kind: SourceKind;
  title: string;
  url: string;
  path: string | null;
  startLine: number | null;
  endLine: number | null;
  commitSha: string | null;
  retrievedAt: string;
}

export const MAX_EXCERPT_CHARS = 24_000;

export interface NewSource {
  kind: SourceKind;
  title: string;
  url: string;
  excerpt?: string;
  path?: string | null;
  startLine?: number | null;
  endLine?: number | null;
  commitSha?: string | null;
}

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS investigations (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  title TEXT NOT NULL,
  commit_sha TEXT,
  default_branch TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  question TEXT NOT NULL,
  status TEXT NOT NULL,
  report_json TEXT,
  error TEXT,
  trace_id TEXT,
  usage_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (investigation_id, seq)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS events_turn ON events(turn_id, id);
CREATE TABLE IF NOT EXISTS sources (
  investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
  ref TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  path TEXT,
  start_line INTEGER,
  end_line INTEGER,
  commit_sha TEXT,
  retrieved_at TEXT NOT NULL,
  excerpt TEXT,
  PRIMARY KEY (investigation_id, ref),
  UNIQUE (investigation_id, url)
);
`;

const emptyUsage = (): Usage => ({
  modelCalls: 0,
  toolCalls: 0,
  inputTokens: null,
  outputTokens: null,
  costUsd: null,
  model: null,
});

type Row = Record<string, unknown>;

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
    const columns = (this.db.prepare("PRAGMA table_info(sources)").all() as Row[]).map((column) => String(column.name));
    if (!columns.includes("excerpt")) this.db.exec("ALTER TABLE sources ADD COLUMN excerpt TEXT");
    this.db
      .prepare(
        "UPDATE turns SET status = 'failed', error = 'GitPeek stopped before this question finished', finished_at = ? WHERE status IN ('queued', 'running')",
      )
      .run(now());
  }

  close(): void {
    this.db.close();
  }

  createInvestigation(input: { owner: string; repo: string; title: string }): Investigation {
    const at = now();
    const investigation: Investigation = {
      id: randomUUID(),
      owner: input.owner,
      repo: input.repo,
      title: input.title.slice(0, 200),
      commitSha: null,
      defaultBranch: null,
      createdAt: at,
      updatedAt: at,
    };
    this.db
      .prepare(
        "INSERT INTO investigations (id, owner, repo, title, commit_sha, default_branch, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)",
      )
      .run(investigation.id, investigation.owner, investigation.repo, investigation.title, at, at);
    return investigation;
  }

  pinCommit(id: string, commitSha: string, defaultBranch: string): void {
    this.db
      .prepare("UPDATE investigations SET commit_sha = ?, default_branch = ?, updated_at = ? WHERE id = ? AND commit_sha IS NULL")
      .run(commitSha, defaultBranch, now(), id);
  }

  getInvestigation(id: string): Investigation | null {
    const row = this.db.prepare("SELECT * FROM investigations WHERE id = ?").get(id) as Row | undefined;
    return row ? toInvestigation(row) : null;
  }

  listInvestigations(): Array<Investigation & { turnCount: number; lastStatus: TurnStatus | null }> {
    const rows = this.db
      .prepare(
        `SELECT i.*, (SELECT COUNT(*) FROM turns t WHERE t.investigation_id = i.id) AS turn_count,
                (SELECT status FROM turns t WHERE t.investigation_id = i.id ORDER BY seq DESC LIMIT 1) AS last_status
         FROM investigations i ORDER BY i.updated_at DESC LIMIT 200`,
      )
      .all() as Row[];
    return rows.map((row) => ({
      ...toInvestigation(row),
      turnCount: Number(row.turn_count),
      lastStatus: (row.last_status as TurnStatus | null) ?? null,
    }));
  }

  deleteInvestigation(id: string): boolean {
    return this.db.prepare("DELETE FROM investigations WHERE id = ?").run(id).changes > 0;
  }

  createTurn(investigationId: string, question: string): Turn {
    const seqRow = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM turns WHERE investigation_id = ?")
      .get(investigationId) as Row;
    const turn: Turn = {
      id: randomUUID(),
      investigationId,
      seq: Number(seqRow.next),
      question,
      status: "queued",
      report: null,
      error: null,
      traceId: null,
      usage: emptyUsage(),
      startedAt: now(),
      finishedAt: null,
    };
    this.db
      .prepare(
        "INSERT INTO turns (id, investigation_id, seq, question, status, usage_json, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(turn.id, investigationId, turn.seq, question, turn.status, JSON.stringify(turn.usage), turn.startedAt);
    this.touch(investigationId);
    return turn;
  }

  updateTurn(
    id: string,
    patch: Partial<Pick<Turn, "status" | "report" | "error" | "traceId" | "usage" | "finishedAt">>,
  ): void {
    const sets: string[] = [];
    const values: Array<string | null> = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      values.push(patch.status);
    }
    if (patch.report !== undefined) {
      sets.push("report_json = ?");
      values.push(patch.report === null ? null : JSON.stringify(patch.report));
    }
    if (patch.error !== undefined) {
      sets.push("error = ?");
      values.push(patch.error);
    }
    if (patch.traceId !== undefined) {
      sets.push("trace_id = ?");
      values.push(patch.traceId);
    }
    if (patch.usage !== undefined) {
      sets.push("usage_json = ?");
      values.push(JSON.stringify(patch.usage));
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      values.push(patch.finishedAt);
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE turns SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  }

  getTurn(id: string): Turn | null {
    const row = this.db.prepare("SELECT * FROM turns WHERE id = ?").get(id) as Row | undefined;
    return row ? toTurn(row) : null;
  }

  listTurns(investigationId: string): Turn[] {
    const rows = this.db
      .prepare("SELECT * FROM turns WHERE investigation_id = ? ORDER BY seq ASC")
      .all(investigationId) as Row[];
    return rows.map(toTurn);
  }

  activeTurn(investigationId: string): Turn | null {
    const row = this.db
      .prepare("SELECT * FROM turns WHERE investigation_id = ? AND status IN ('queued', 'running') LIMIT 1")
      .get(investigationId) as Row | undefined;
    return row ? toTurn(row) : null;
  }

  addEvent(turnId: string, kind: string, summary: string, detail: Record<string, unknown> | null = null): ActivityEvent {
    const at = now();
    const result = this.db
      .prepare("INSERT INTO events (turn_id, at, kind, summary, detail_json) VALUES (?, ?, ?, ?, ?)")
      .run(turnId, at, kind, summary.slice(0, 500), detail ? JSON.stringify(detail) : null);
    return { id: Number(result.lastInsertRowid), turnId, at, kind, summary: summary.slice(0, 500), detail };
  }

  listEvents(turnId: string, afterId = 0): ActivityEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE turn_id = ? AND id > ? ORDER BY id ASC")
      .all(turnId, afterId) as Row[];
    return rows.map((row) => ({
      id: Number(row.id),
      turnId: String(row.turn_id),
      at: String(row.at),
      kind: String(row.kind),
      summary: String(row.summary),
      detail: row.detail_json ? (JSON.parse(String(row.detail_json)) as Record<string, unknown>) : null,
    }));
  }

  addSource(investigationId: string, turnId: string, source: NewSource): Source {
    const existing = this.db
      .prepare("SELECT * FROM sources WHERE investigation_id = ? AND url = ?")
      .get(investigationId, source.url) as Row | undefined;
    if (existing) {
      if (source.excerpt) {
        this.db
          .prepare("UPDATE sources SET excerpt = ? WHERE investigation_id = ? AND ref = ?")
          .run(source.excerpt.slice(0, MAX_EXCERPT_CHARS), investigationId, String(existing.ref));
      }
      return toSource(existing);
    }
    const next = this.db
      .prepare("SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM sources WHERE investigation_id = ?")
      .get(investigationId) as Row;
    const ordinal = Number(next.next);
    const created: Source = {
      ref: `S${ordinal}`,
      investigationId,
      turnId,
      kind: source.kind,
      title: source.title.slice(0, 300),
      url: source.url,
      path: source.path ?? null,
      startLine: source.startLine ?? null,
      endLine: source.endLine ?? null,
      commitSha: source.commitSha ?? null,
      retrievedAt: now(),
    };
    this.db
      .prepare(
        `INSERT INTO sources (investigation_id, ref, ordinal, turn_id, kind, title, url, path, start_line, end_line, commit_sha, retrieved_at, excerpt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        investigationId,
        created.ref,
        ordinal,
        turnId,
        created.kind,
        created.title,
        created.url,
        created.path,
        created.startLine,
        created.endLine,
        created.commitSha,
        created.retrievedAt,
        source.excerpt ? source.excerpt.slice(0, MAX_EXCERPT_CHARS) : null,
      );
    return created;
  }

  sourceExcerpt(investigationId: string, ref: string): string | null {
    const row = this.db
      .prepare("SELECT excerpt FROM sources WHERE investigation_id = ? AND ref = ?")
      .get(investigationId, ref) as Row | undefined;
    return row ? ((row.excerpt as string | null) ?? null) : null;
  }

  listSources(investigationId: string): Source[] {
    const rows = this.db
      .prepare("SELECT * FROM sources WHERE investigation_id = ? ORDER BY ordinal ASC")
      .all(investigationId) as Row[];
    return rows.map(toSource);
  }

  private touch(investigationId: string): void {
    this.db.prepare("UPDATE investigations SET updated_at = ? WHERE id = ?").run(now(), investigationId);
  }
}

function now(): string {
  return new Date().toISOString();
}

function toInvestigation(row: Row): Investigation {
  return {
    id: String(row.id),
    owner: String(row.owner),
    repo: String(row.repo),
    title: String(row.title),
    commitSha: (row.commit_sha as string | null) ?? null,
    defaultBranch: (row.default_branch as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function toTurn(row: Row): Turn {
  return {
    id: String(row.id),
    investigationId: String(row.investigation_id),
    seq: Number(row.seq),
    question: String(row.question),
    status: row.status as TurnStatus,
    report: row.report_json ? normalizeReport(JSON.parse(String(row.report_json)) as Report & { verifiedFacts?: Claim[] }) : null,
    error: (row.error as string | null) ?? null,
    traceId: (row.trace_id as string | null) ?? null,
    usage: JSON.parse(String(row.usage_json)) as Usage,
    startedAt: String(row.started_at),
    finishedAt: (row.finished_at as string | null) ?? null,
  };
}

function normalizeReport(report: Report & { verifiedFacts?: Claim[] }): Report {
  if (report.quotedClaims) return report;
  const legacy = report.verifiedFacts ?? [];
  const { verifiedFacts: _legacy, ...rest } = report;
  return {
    ...rest,
    quotedClaims: [],
    inferences: [...legacy, ...report.inferences],
    coverageNotes: legacy.length
      ? [...report.coverageNotes, "Saved by an earlier GitPeek version without quote checks, so its cited claims are listed as unconfirmed"]
      : report.coverageNotes,
  };
}

function toSource(row: Row): Source {
  return {
    ref: String(row.ref),
    investigationId: String(row.investigation_id),
    turnId: String(row.turn_id),
    kind: row.kind as SourceKind,
    title: String(row.title),
    url: String(row.url),
    path: (row.path as string | null) ?? null,
    startLine: (row.start_line as number | null) ?? null,
    endLine: (row.end_line as number | null) ?? null,
    commitSha: (row.commit_sha as string | null) ?? null,
    retrievedAt: String(row.retrieved_at),
  };
}
