export type TurnStatus = "queued" | "running" | "completed" | "partial" | "cancelled" | "failed";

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
  running: boolean;
  lensTraceUrl: string | null;
}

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

export interface InvestigationSummary extends Investigation {
  turnCount: number;
  lastStatus: TurnStatus | null;
}

export interface Source {
  ref: string;
  turnId: string;
  kind: string;
  title: string;
  url: string;
  path: string | null;
  startLine: number | null;
  endLine: number | null;
  commitSha: string | null;
  retrievedAt: string;
}

export interface ActivityEvent {
  id: number;
  turnId: string;
  at: string;
  kind: string;
  summary: string;
  detail: Record<string, unknown> | null;
}

export interface Detail {
  investigation: Investigation;
  turns: Turn[];
  sources: Source[];
}

export interface Status {
  defaultModel: string;
  gateway: { baseUrl: string; keyConfigured: boolean };
  github: { tokenConfigured: boolean; rateLimit: { remaining?: number; limit?: number; resetAt?: string } };
  telemetry: { enabled: boolean; state: string; reason?: string; lastError?: string; lastExportAt?: string; lensUrl: string };
  limits: { modelCalls: number; toolCalls: number; turnTimeoutMs: number };
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: init?.body ? { "Content-Type": "application/json" } : undefined,
    });
  } catch {
    throw new ApiError(0, "GitPeek's server is not reachable. Check that it is still running.");
  }
  if (response.status === 204) return undefined as T;
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new ApiError(response.status, body.error ?? `Request failed with HTTP ${response.status}`);
  return body as T;
}

export const api = {
  status: () => request<Status>("/api/status"),
  models: () => request<{ models: string[]; defaultModel: string }>("/api/models"),
  list: () => request<{ investigations: InvestigationSummary[] }>("/api/investigations"),
  get: (id: string) => request<Detail>(`/api/investigations/${encodeURIComponent(id)}`),
  create: (repoUrl: string, question: string, model?: string) =>
    request<{ investigation: Investigation; turn: Turn }>("/api/investigations", {
      method: "POST",
      body: JSON.stringify({ repoUrl, question, model }),
    }),
  followUp: (id: string, question: string, model?: string) =>
    request<{ turn: Turn }>(`/api/investigations/${encodeURIComponent(id)}/turns`, {
      method: "POST",
      body: JSON.stringify({ question, model }),
    }),
  cancel: (turnId: string) => request<{ cancelled: boolean }>(`/api/turns/${encodeURIComponent(turnId)}/cancel`, { method: "POST" }),
  remove: (id: string) => request<void>(`/api/investigations/${encodeURIComponent(id)}`, { method: "DELETE" }),
  exportUrl: (id: string) => `/api/investigations/${encodeURIComponent(id)}/export.md`,
};
