import { useEffect, useRef, useState } from "react";
import { api, type ActivityEvent, type Claim, type Report, type Source, type Turn } from "../api.ts";
import { Markdown } from "./Markdown.tsx";

const STATUS_LABEL: Record<Turn["status"], string> = {
  queued: "Queued",
  running: "Investigating",
  completed: "Answered",
  partial: "Partial answer",
  cancelled: "Cancelled",
  failed: "Failed",
};

export function useActivity(turn: Turn, onDone: () => void, onEvidence: () => void): { events: ActivityEvent[]; live: boolean } {
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [live, setLive] = useState(turn.running);
  const done = useRef(onDone);
  done.current = onDone;
  const evidence = useRef(onEvidence);
  evidence.current = onEvidence;

  useEffect(() => {
    setEvents([]);
    const wasActive = turn.running || turn.status === "running" || turn.status === "queued";
    const source = new EventSource(`/api/turns/${encodeURIComponent(turn.id)}/events`);
    setLive(wasActive);
    source.addEventListener("activity", (message) => {
      const event = JSON.parse((message as MessageEvent).data) as ActivityEvent;
      setEvents((current) => (current.some((item) => item.id === event.id) ? current : [...current, event]));
      if (wasActive && (event.kind === "tool" || event.kind === "pinned")) evidence.current();
    });
    source.addEventListener("done", () => {
      source.close();
      setLive(false);
      if (wasActive) done.current();
    });
    source.onerror = () => {
      if (source.readyState === EventSource.CLOSED) setLive(false);
    };
    return () => source.close();
  }, [turn.id]);

  return { events, live };
}

function Activity({ events, live, open }: { events: ActivityEvent[]; live: boolean; open: boolean }) {
  const visible = events.filter((event) => event.kind !== "model");
  const listRef = useRef<HTMLOListElement>(null);
  useEffect(() => {
    if (live && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [visible.length, live]);
  if (visible.length === 0) {
    return live ? <p className="activity-empty">Starting…</p> : null;
  }
  const list = (
    <ol className="activity" ref={listRef} aria-live={live ? "polite" : "off"}>
      {visible.map((event) => (
        <li key={event.id} className={`activity-item kind-${event.kind}`}>
          <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
          <span>{event.summary}</span>
        </li>
      ))}
    </ol>
  );
  if (live) return list;
  return (
    <details className="activity-details" open={open}>
      <summary>Activity ({visible.length} steps)</summary>
      {list}
    </details>
  );
}

function Claims({ title, note, claims, tone, sources }: { title: string; note?: string; claims: Claim[]; tone: string; sources: Map<string, Source> }) {
  if (claims.length === 0) return null;
  return (
    <section className={`claims tone-${tone}`}>
      <h4>{title}</h4>
      {note && <p className="claims-note">{note}</p>}
      <ul>
        {claims.map((claim, index) => (
          <li key={index}>
            <Markdown inline text={`${claim.text} ${claim.sources.map((ref) => `[${ref}]`).join(" ")}`} sources={sources} />
            {claim.quote && <q className="quote">{claim.quote}</q>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Plain({ title, items, tone, ordered = false }: { title: string; items: string[]; tone: string; ordered?: boolean }) {
  if (items.length === 0) return null;
  const List = ordered ? "ol" : "ul";
  return (
    <section className={`claims tone-${tone}`}>
      <h4>{title}</h4>
      <List>
        {items.map((item, index) => (
          <li key={index}>{item}</li>
        ))}
      </List>
    </section>
  );
}

function ReportView({ report, sources }: { report: Report; sources: Map<string, Source> }) {
  return (
    <div className="report">
      <Markdown text={report.answer} sources={sources} />
      <p className="claims-note">Citations link to the sources GitPeek retrieved. Individual sentences are not checked against them.</p>
      <Claims
        title="Claims with quoted evidence"
        note="GitPeek confirmed each quote appears in the cited source. Whether the quote supports the claim is for you to judge."
        claims={report.quotedClaims}
        tone="verified"
        sources={sources}
      />
      <Claims title="Inferred or unconfirmed" claims={report.inferences} tone="inferred" sources={sources} />
      <Plain title="Still unresolved" items={report.unresolved} tone="unresolved" />
      <Plain title="To reproduce later (GitPeek did not run these)" items={report.reproductionSteps} tone="steps" ordered />
      <Plain title="What this investigation did not cover" items={report.coverageNotes} tone="coverage" />
      {report.removedCitations.length > 0 && (
        <p className="note">GitPeek removed citations to sources the model never retrieved: {report.removedCitations.join(", ")}.</p>
      )}
    </div>
  );
}

function formatUsage(turn: Turn): string {
  const usage = turn.usage;
  const parts = [`${usage.modelCalls} model ${usage.modelCalls === 1 ? "call" : "calls"}`, `${usage.toolCalls} tool ${usage.toolCalls === 1 ? "call" : "calls"}`];
  parts.push(
    usage.inputTokens === null && usage.outputTokens === null
      ? "tokens not reported"
      : `${(usage.inputTokens ?? 0).toLocaleString()} in / ${(usage.outputTokens ?? 0).toLocaleString()} out tokens`,
  );
  parts.push(usage.costUsd === null ? "cost not reported" : `$${usage.costUsd.toFixed(4)}`);
  if (usage.model) parts.push(usage.model);
  return parts.join(", ");
}

export function TurnView({
  turn,
  sources,
  onChanged,
  onEvidence,
}: {
  turn: Turn;
  sources: Map<string, Source>;
  onChanged: () => void;
  onEvidence: () => void;
}) {
  const { events, live } = useActivity(turn, onChanged, onEvidence);
  const [cancelling, setCancelling] = useState(false);
  const [copied, setCopied] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const active = turn.status === "running" || turn.status === "queued" || live;

  const cancel = async () => {
    setCancelling(true);
    setCancelError(null);
    try {
      await api.cancel(turn.id);
    } catch (error) {
      setCancelError((error as Error).message);
      setCancelling(false);
    }
  };

  const copyTrace = async () => {
    if (!turn.traceId) return;
    await navigator.clipboard?.writeText(turn.traceId).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <article className={`turn status-${turn.status}`} aria-busy={active}>
      <header className="turn-head">
        <h3 className="question">{turn.question}</h3>
        <span className={`badge badge-${active ? "running" : turn.status}`}>{active ? "Investigating" : STATUS_LABEL[turn.status]}</span>
      </header>

      <Activity events={events} live={active} open={false} />

      {active && (
        <div className="turn-actions">
          <button type="button" className="button secondary" onClick={cancel} disabled={cancelling}>
            {cancelling ? "Cancelling…" : "Cancel"}
          </button>
          {cancelError && <span className="error-text">{cancelError}</span>}
        </div>
      )}

      {!active && turn.status === "failed" && (
        <div className="callout error" role="alert">
          <strong>This question could not be answered.</strong> {turn.error}
        </div>
      )}
      {!active && turn.status === "cancelled" && <p className="note">You cancelled this question. Evidence gathered before cancelling is listed below.</p>}
      {!active && turn.report && <ReportView report={turn.report} sources={sources} />}

      {!active && (
        <footer className="turn-foot">
          <span className="usage">{formatUsage(turn)}</span>
          {turn.traceId && (
            <span className="trace">
              {turn.lensTraceUrl && (
                <a href={turn.lensTraceUrl} target="_blank" rel="noopener noreferrer">
                  Open trace in Lens
                </a>
              )}
              <button
                type="button"
                className="link"
                onClick={copyTrace}
                aria-label="Copy this question's OpenTelemetry trace ID"
                title="This question's own trace ID. Lens shows it as lens.original_trace_id inside the investigation's trace."
              >
                {copied ? "Copied" : `Run ${turn.traceId.slice(0, 8)}…`}
              </button>
            </span>
          )}
        </footer>
      )}
    </article>
  );
}
