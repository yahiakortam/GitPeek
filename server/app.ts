import { existsSync } from "node:fs";
import { join } from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { type Config, lensSessionTraceId, lensTraceUrl } from "./config.ts";
import { exportMarkdown } from "./export.ts";
import type { GitHubClient } from "./github/client.ts";
import { InvalidRepoError, parseRepoUrl } from "./github/repoUrl.ts";
import type { ModelGateway } from "./llm/litellm.ts";
import { BusyError, type RunManager } from "./runs.ts";
import type { Store } from "./store.ts";
import type { Telemetry } from "./telemetry/tracing.ts";

export interface AppDeps {
  config: Config;
  store: Store;
  runs: RunManager;
  github: GitHubClient;
  gateway: ModelGateway;
  telemetry: Telemetry;
  staticDir?: string;
}

const question = z.string().trim().min(3, "Ask a question of at least 3 characters").max(2000);
const model = z.string().trim().regex(/^[A-Za-z0-9._:/@-]{1,128}$/, "Invalid model name").optional();
const createBody = z.object({ repoUrl: z.string().max(300), question, model }).strict();
const followUpBody = z.object({ question, model }).strict();

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function createApp(deps: AppDeps): express.Express {
  const { config, store, runs } = deps;
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.get("origin");
      const host = req.get("host");
      if (origin && host && originHost(origin) !== host) {
        res.status(403).json({ error: "Cross-site requests are not allowed" });
        return;
      }
    }
    next();
  });

  const investigationTraceUrl = (investigationId: string) =>
    deps.telemetry.enabled ? lensTraceUrl(config, lensSessionTraceId(investigationId)) : null;
  let modelCache: { at: number; models: string[] } | null = null;

  app.get("/api/status", (_req, res) => {
    res.json({
      defaultModel: config.GITPEEK_MODEL,
      gateway: { baseUrl: config.LITELLM_BASE_URL, keyConfigured: Boolean(config.LITELLM_API_KEY) },
      github: {
        tokenConfigured: deps.github.authenticated,
        rateLimit: deps.github.rateLimit,
      },
      telemetry: { ...deps.telemetry.status, enabled: deps.telemetry.enabled, lensUrl: config.LENS_PUBLIC_URL },
      limits: {
        modelCalls: config.GITPEEK_MAX_MODEL_CALLS,
        toolCalls: config.GITPEEK_MAX_TOOL_CALLS,
        turnTimeoutMs: config.GITPEEK_TURN_TIMEOUT_MS,
      },
    });
  });

  app.get("/api/models", async (_req, res, next) => {
    try {
      if (!modelCache || Date.now() - modelCache.at > 60_000) {
        modelCache = { at: Date.now(), models: await deps.gateway.listModels(AbortSignal.timeout(10_000)) };
      }
      res.json({ models: modelCache.models, defaultModel: config.GITPEEK_MODEL });
    } catch (error) {
      next(new HttpError(502, (error as Error).message));
    }
  });

  app.get("/api/investigations", (_req, res) => {
    res.json({ investigations: store.listInvestigations() });
  });

  app.post("/api/investigations", (req, res) => {
    const body = parse(createBody, req.body);
    let ref;
    try {
      ref = parseRepoUrl(body.repoUrl);
    } catch (error) {
      if (error instanceof InvalidRepoError) throw new HttpError(400, error.message);
      throw error;
    }
    runs.ensureCapacity();
    const investigation = store.createInvestigation({ owner: ref.owner, repo: ref.repo, title: body.question });
    const turn = store.createTurn(investigation.id, body.question);
    runs.start(turn, body.model ?? config.GITPEEK_MODEL);
    res.status(201).json({ investigation, turn });
  });

  app.get("/api/investigations/:id", (req, res) => {
    const investigation = store.getInvestigation(String(req.params.id));
    if (!investigation) throw new HttpError(404, "Investigation not found");
    const turns = store.listTurns(investigation.id).map((turn) => ({
      ...turn,
      running: runs.isRunning(turn.id),
      lensTraceUrl: turn.traceId ? investigationTraceUrl(investigation.id) : null,
    }));
    res.json({ investigation, turns, sources: store.listSources(investigation.id) });
  });

  app.delete("/api/investigations/:id", (req, res) => {
    const id = String(req.params.id);
    if (store.activeTurn(id)) throw new HttpError(409, "Cancel the running question before deleting this investigation");
    if (!store.deleteInvestigation(id)) throw new HttpError(404, "Investigation not found");
    res.status(204).end();
  });

  app.post("/api/investigations/:id/turns", (req, res) => {
    const body = parse(followUpBody, req.body);
    const investigation = store.getInvestigation(String(req.params.id));
    if (!investigation) throw new HttpError(404, "Investigation not found");
    if (store.activeTurn(investigation.id)) {
      throw new HttpError(409, "A question is already running in this investigation. Wait for it or cancel it first");
    }
    runs.ensureCapacity();
    const turn = store.createTurn(investigation.id, body.question);
    runs.start(turn, body.model ?? config.GITPEEK_MODEL);
    res.status(201).json({ turn });
  });

  app.post("/api/turns/:id/cancel", (req, res) => {
    const turn = store.getTurn(String(req.params.id));
    if (!turn) throw new HttpError(404, "Question not found");
    const cancelled = runs.cancel(turn.id);
    res.status(cancelled ? 202 : 409).json({ cancelled, status: turn.status });
  });

  app.get("/api/turns/:id/events", (req, res) => {
    const turn = store.getTurn(String(req.params.id));
    if (!turn) throw new HttpError(404, "Question not found");
    const after = Number(req.get("last-event-id") ?? req.query.after ?? 0) || 0;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    let lastSent = after;
    const send = (event: { id: number }) => {
      if (event.id <= lastSent) return;
      lastSent = event.id;
      res.write(`id: ${event.id}\nevent: activity\ndata: ${JSON.stringify(event)}\n\n`);
    };
    const finish = () => {
      res.write(`event: done\ndata: {}\n\n`);
      res.end();
    };
    const unsubscribe = runs.subscribe(turn.id, send, () => {
      for (const event of store.listEvents(turn.id, lastSent)) send(event);
      unsubscribe();
      clearInterval(keepAlive);
      finish();
    });
    for (const event of store.listEvents(turn.id, after)) send(event);
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    if (!runs.isRunning(turn.id)) {
      unsubscribe();
      clearInterval(keepAlive);
      finish();
      return;
    }
    req.on("close", () => {
      unsubscribe();
      clearInterval(keepAlive);
    });
  });

  app.get("/api/investigations/:id/export.md", (req, res) => {
    const investigation = store.getInvestigation(String(req.params.id));
    if (!investigation) throw new HttpError(404, "Investigation not found");
    const markdown = exportMarkdown(investigation, store.listTurns(investigation.id), store.listSources(investigation.id), investigationTraceUrl(investigation.id));
    const name = `gitpeek-${investigation.owner}-${investigation.repo}-${investigation.id.slice(0, 8)}.md`.replace(/[^A-Za-z0-9._-]/g, "_");
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.send(markdown);
  });

  app.use("/api", (_req, _res, next) => next(new HttpError(404, "Not found")));

  if (deps.staticDir && existsSync(deps.staticDir)) {
    app.use(express.static(deps.staticDir, { index: false, maxAge: "1h" }));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(join(deps.staticDir!, "index.html"));
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    if (error instanceof BusyError) {
      res.status(429).json({ error: error.message });
      return;
    }
    if (error instanceof SyntaxError) {
      res.status(400).json({ error: "Request body must be valid JSON" });
      return;
    }
    console.error("Unhandled request error", error);
    res.status(500).json({ error: "Internal error" });
  });

  return app;
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, result.error.issues.map((issue) => issue.message).join("; "));
  }
  return result.data;
}
