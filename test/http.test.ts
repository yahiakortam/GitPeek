import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../server/app.ts";
import { lensSessionTraceId } from "../server/config.ts";
import { harness, reply, report, toolCall, type Harness } from "./helpers.ts";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function serve(h: Harness): Promise<string> {
  const app = createApp({ config: h.config, store: h.store, runs: h.runs, github: h.github, gateway: h.gateway, telemetry: h.telemetry });
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readSse(url: string): Promise<Array<{ event: string; data: string }>> {
  const response = await fetch(url);
  const text = await response.text();
  return text
    .split("\n\n")
    .filter((block) => block.includes("event:"))
    .map((block) => ({
      event: /event: (.*)/.exec(block)![1],
      data: /data: (.*)/.exec(block)![1],
    }));
}

describe("HTTP API", () => {
  it("runs an investigation, streams activity, and exports a Markdown report with clickable citations", async () => {
    let gate: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => (gate = resolve));
    const h = harness({
      script: async (_request, index) => {
        if (index === 0) return reply([toolCall("read_file", { path: "src/auth.ts" })]);
        await opened;
        return reply([report({ answer: "Auth is in login [S1]." })]);
      },
    });
    const base = await serve(h);

    const created = await fetch(`${base}/api/investigations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoUrl: "https://github.com/acme/widget", question: "Where is auth?" }),
    });
    expect(created.status).toBe(201);
    const { investigation, turn } = (await created.json()) as { investigation: { id: string }; turn: { id: string } };

    const conflict = await fetch(`${base}/api/investigations/${investigation.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "another one?" }),
    });
    expect(conflict.status).toBe(409);

    const streamed = readSse(`${base}/api/turns/${turn.id}/events`);
    setTimeout(gate, 30);
    const events = await streamed;
    expect(events.at(-1)?.event).toBe("done");
    const summaries = events.filter((event) => event.event === "activity").map((event) => JSON.parse(event.data).summary as string);
    expect(summaries).toEqual(expect.arrayContaining(["Investigating acme/widget", "Read src/auth.ts lines 1-3", "Report ready"]));

    const detail = (await (await fetch(`${base}/api/investigations/${investigation.id}`)).json()) as {
      turns: Array<{ status: string; lensTraceUrl: string | null; traceId: string }>;
    };
    expect(detail.turns[0].status).toBe("completed");
    expect(detail.turns[0].lensTraceUrl).toBe(`http://localhost:4318/ui/?trace=${lensSessionTraceId(investigation.id)}`);

    const exported = await fetch(`${base}/api/investigations/${investigation.id}/export.md`);
    expect(exported.headers.get("content-disposition")).toMatch(/attachment; filename="gitpeek-acme-widget-.*\.md"/);
    const markdown = await exported.text();
    expect(markdown).toContain("Auth is in login [[S1]](https://github.com/acme/widget/blob/");
    expect(markdown).toContain("#L1-L3)");
    expect(markdown).toContain("does not run repository code");
  });

  it("rejects invalid repositories and cross-site writes", async () => {
    const h = harness({ script: () => reply([report()]) });
    const base = await serve(h);

    const bad = await fetch(`${base}/api/investigations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoUrl: "https://gitlab.com/a/b", question: "hello?" }),
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("github.com");

    const crossSite = await fetch(`${base}/api/investigations`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: JSON.stringify({ repoUrl: "acme/widget", question: "hello?" }),
    });
    expect(crossSite.status).toBe(403);
    expect(h.store.listInvestigations()).toHaveLength(0);
  });

  it("cancels a running question over HTTP", async () => {
    const h = harness({
      script: (request) => new Promise((_resolve, reject) => request.signal.addEventListener("abort", () => reject(new Error("aborted")))),
    });
    const base = await serve(h);
    const created = (await (
      await fetch(`${base}/api/investigations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoUrl: "acme/widget", question: "slow question?" }),
      })
    ).json()) as { turn: { id: string } };
    while (h.gateway.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));

    const cancel = await fetch(`${base}/api/turns/${created.turn.id}/cancel`, { method: "POST" });
    expect(cancel.status).toBe(202);
    await h.runs.wait(created.turn.id);
    expect(h.store.getTurn(created.turn.id)?.status).toBe("cancelled");
    const again = await fetch(`${base}/api/turns/${created.turn.id}/cancel`, { method: "POST" });
    expect(again.status).toBe(409);
  });
});
