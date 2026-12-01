import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../server/store.ts";
import { ask, harness, reply, report, toolCall } from "./helpers.ts";

const dirs: string[] = [];
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "gitpeek-"));
  dirs.push(dir);
  return join(dir, "nested", "gitpeek.sqlite");
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("persistent history", () => {
  it("keeps investigations, reports, sources and activity across restarts", async () => {
    const path = tempDb();
    const h = harness({
      storePath: path,
      script: (_request, index) => (index === 0 ? reply([toolCall("read_file", { path: "src/auth.ts" })]) : reply([report()])),
    });
    const { investigation, turn } = await ask(h, "acme/widget", "Where is auth?");
    h.store.close();

    const reopened = new Store(path);
    expect(reopened.listInvestigations()).toEqual([
      expect.objectContaining({ id: investigation.id, owner: "acme", repo: "widget", turnCount: 1, lastStatus: "completed" }),
    ]);
    const saved = reopened.getTurn(turn.id)!;
    expect(saved.report?.quotedClaims).toEqual([{ text: "login returns true", sources: ["S1"], quote: "return true;" }]);
    expect(reopened.sourceExcerpt(investigation.id, "S1")).toBe("1: export function login() {\n2:   return true;\n3: }");
    expect(saved.usage.modelCalls).toBe(2);
    expect(reopened.listSources(investigation.id).map((source) => source.ref)).toEqual(["S1"]);
    expect(reopened.listEvents(turn.id).map((event) => event.kind)).toContain("finished");
    reopened.close();
  });

  it("marks questions that were running during a crash as failed instead of leaving them stuck", () => {
    const path = tempDb();
    const store = new Store(path);
    const investigation = store.createInvestigation({ owner: "a", repo: "b", title: "t" });
    const turn = store.createTurn(investigation.id, "q?");
    store.updateTurn(turn.id, { status: "running" });
    store.close();

    const reopened = new Store(path);
    expect(reopened.getTurn(turn.id)).toMatchObject({ status: "failed", error: "GitPeek stopped before this question finished" });
    expect(reopened.activeTurn(investigation.id)).toBeNull();
    reopened.close();
  });

  it("upgrades databases from before excerpts were stored and shows old cited claims as unconfirmed", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE investigations (id TEXT PRIMARY KEY, owner TEXT NOT NULL, repo TEXT NOT NULL, title TEXT NOT NULL, commit_sha TEXT, default_branch TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE turns (id TEXT PRIMARY KEY, investigation_id TEXT NOT NULL, seq INTEGER NOT NULL, question TEXT NOT NULL, status TEXT NOT NULL, report_json TEXT, error TEXT, trace_id TEXT, usage_json TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT);
      CREATE TABLE sources (investigation_id TEXT NOT NULL, ref TEXT NOT NULL, ordinal INTEGER NOT NULL, turn_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, path TEXT, start_line INTEGER, end_line INTEGER, commit_sha TEXT, retrieved_at TEXT NOT NULL, PRIMARY KEY (investigation_id, ref), UNIQUE (investigation_id, url));
      INSERT INTO investigations VALUES ('i', 'a', 'b', 't', NULL, NULL, '2026-01-01', '2026-01-01');
      INSERT INTO turns VALUES ('t', 'i', 1, 'q', 'completed', '{"summary":"s","answer":"a","verifiedFacts":[{"text":"old fact","sources":["S1"]}],"inferences":[],"unresolved":[],"reproductionSteps":[],"coverageNotes":[],"removedCitations":[]}', NULL, NULL, '{}', '2026-01-01', NULL);
      INSERT INTO sources VALUES ('i', 'S1', 1, 't', 'file', 'x', 'https://github.com/a/b/blob/s/x', 'x', 1, 2, 's', '2026-01-01');`);
    legacy.close();

    const store = new Store(path);
    const report = store.getTurn("t")!.report!;
    expect(report.quotedClaims).toEqual([]);
    expect(report.inferences).toEqual([{ text: "old fact", sources: ["S1"] }]);
    expect(report.coverageNotes.join(" ")).toContain("without quote checks");
    expect(store.sourceExcerpt("i", "S1")).toBeNull();
    store.close();
  });

  it("numbers sources per investigation and never duplicates the same URL", () => {
    const store = new Store(":memory:");
    const a = store.createInvestigation({ owner: "a", repo: "b", title: "t" });
    const b = store.createInvestigation({ owner: "c", repo: "d", title: "t" });
    const turnA = store.createTurn(a.id, "q");
    const turnB = store.createTurn(b.id, "q");
    const first = store.addSource(a.id, turnA.id, { kind: "file", title: "x", url: "https://github.com/a/b/blob/s/x#L1" });
    const again = store.addSource(a.id, turnA.id, { kind: "file", title: "x", url: "https://github.com/a/b/blob/s/x#L1" });
    const other = store.addSource(b.id, turnB.id, { kind: "file", title: "y", url: "https://github.com/c/d/blob/s/y" });

    expect([first.ref, again.ref, other.ref]).toEqual(["S1", "S1", "S1"]);
    expect(store.listSources(a.id)).toHaveLength(1);
    expect(store.deleteInvestigation(a.id)).toBe(true);
    expect(store.listSources(a.id)).toHaveLength(0);
    expect(store.listTurns(a.id)).toHaveLength(0);
  });
});
