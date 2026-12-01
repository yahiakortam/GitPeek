import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
    expect(saved.report?.verifiedFacts).toEqual([{ text: "Fact", sources: ["S1"] }]);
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
