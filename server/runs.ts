import { EventEmitter } from "node:events";
import { runTurn, type AgentDeps } from "./agent/agent.ts";
import type { ActivityEvent, Store, Turn } from "./store.ts";

export class BusyError extends Error {}

export class RunManager {
  readonly bus = new EventEmitter();
  private readonly active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private readonly deps: Omit<AgentDeps, "emit">;
  private readonly maxConcurrent: number;

  constructor(deps: Omit<AgentDeps, "emit">, maxConcurrent = 4) {
    this.deps = deps;
    this.maxConcurrent = maxConcurrent;
    this.bus.setMaxListeners(200);
  }

  get store(): Store {
    return this.deps.store;
  }

  emit = (turnId: string, kind: string, summary: string, detail?: Record<string, unknown>): void => {
    const event = this.deps.store.addEvent(turnId, kind, summary, detail ?? null);
    this.bus.emit(turnId, event);
  };

  ensureCapacity(): void {
    if (this.active.size >= this.maxConcurrent) {
      throw new BusyError(`GitPeek is already running ${this.active.size} questions. Wait for one to finish or cancel it.`);
    }
  }

  start(turn: Turn, model: string): void {
    this.ensureCapacity();
    const controller = new AbortController();
    const done = runTurn({ ...this.deps, emit: this.emit }, turn, { model, signal: controller.signal })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.store.updateTurn(turn.id, { status: "failed", error: message, finishedAt: new Date().toISOString() });
        this.emit(turn.id, "finished", `Failed: ${message}`, { status: "failed" });
      })
      .finally(() => {
        this.active.delete(turn.id);
        this.bus.emit(`${turn.id}:done`);
      });
    this.active.set(turn.id, { controller, done });
  }

  cancel(turnId: string): boolean {
    const run = this.active.get(turnId);
    if (!run) return false;
    this.emit(turnId, "cancelling", "Cancelling: stopping after the current step");
    run.controller.abort();
    return true;
  }

  isRunning(turnId: string): boolean {
    return this.active.has(turnId);
  }

  async wait(turnId: string): Promise<void> {
    await this.active.get(turnId)?.done;
  }

  async drain(): Promise<void> {
    for (const run of this.active.values()) run.controller.abort();
    await Promise.allSettled([...this.active.values()].map((run) => run.done));
  }

  subscribe(turnId: string, onEvent: (event: ActivityEvent) => void, onDone: () => void): () => void {
    const doneKey = `${turnId}:done`;
    this.bus.on(turnId, onEvent);
    this.bus.on(doneKey, onDone);
    return () => {
      this.bus.off(turnId, onEvent);
      this.bus.off(doneKey, onDone);
    };
  }
}
