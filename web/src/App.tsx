import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { api, type Detail, type InvestigationSummary, type Source, type Status } from "./api.ts";
import { EvidencePanel } from "./components/Evidence.tsx";
import { TurnView } from "./components/Turn.tsx";

const EXAMPLES = [
  "How does this project work?",
  "Where is authentication implemented?",
  "Which code handles retries when a request fails?",
  "Does a reported bug about this already have an issue or merged fix?",
];

function useRoute(): [string | null, (id: string | null) => void] {
  const read = () => {
    const match = /^#\/i\/([0-9a-f-]{36})$/.exec(window.location.hash);
    return match ? match[1] : null;
  };
  const [id, setId] = useState<string | null>(read);
  useEffect(() => {
    const onHash = () => setId(read());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const navigate = useCallback((next: string | null) => {
    window.location.hash = next ? `#/i/${next}` : "#/";
  }, []);
  return [id, navigate];
}

function relativeTime(iso: string): string {
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

function StatusNotices({ status, error }: { status: Status | null; error: string | null }) {
  if (error) return <div className="callout error" role="alert">{error}</div>;
  if (!status) return null;
  const notices: Array<{ tone: string; text: string }> = [];
  if (!status.gateway.keyConfigured) {
    notices.push({ tone: "error", text: "LITELLM_API_KEY is not set, so questions cannot reach the model gateway. Add it to .env and restart GitPeek." });
  }
  if (!status.telemetry.enabled) {
    notices.push({ tone: "info", text: `Lens tracing is off: ${status.telemetry.reason ?? "not configured"}. Investigations still work.` });
  } else if (status.telemetry.state === "error") {
    notices.push({ tone: "warn", text: `Lens did not accept the latest traces (${status.telemetry.lastError ?? "unknown error"}). Investigations still work; traces may be missing.` });
  }
  if (!status.github.tokenConfigured) {
    notices.push({ tone: "info", text: "No GitHub token: code and discussion search are off, and GitHub allows 60 API requests per hour. File reading still works." });
  }
  if (notices.length === 0) return null;
  return (
    <div className="notices">
      {notices.map((notice) => (
        <p key={notice.text} className={`callout ${notice.tone}`}>
          {notice.text}
        </p>
      ))}
    </div>
  );
}

function ModelPicker({ value, onChange, id }: { value: string; onChange: (value: string) => void; id: string }) {
  const [models, setModels] = useState<string[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    api.models().then((result) => setModels(result.models), (error: Error) => setFailed(error.message));
  }, []);
  if (models && models.length > 0) {
    const options = models.includes(value) ? models : [value, ...models];
    return (
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        {options.map((model) => (
          <option key={model} value={model}>
            {model}
          </option>
        ))}
      </select>
    );
  }
  return (
    <>
      <input id={id} value={value} onChange={(event) => onChange(event.target.value)} spellCheck={false} />
      {failed && <span className="hint">Could not list gateway models: {failed}</span>}
    </>
  );
}

function NewInvestigation({ status, onCreated }: { status: Status | null; onCreated: (id: string) => void }) {
  const [repoUrl, setRepoUrl] = useState("https://github.com/BerriAI/lens");
  const [question, setQuestion] = useState("");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (status && !model) setModel(status.defaultModel);
  }, [status, model]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { investigation } = await api.create(repoUrl, question, model || undefined);
      onCreated(investigation.id);
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  };

  return (
    <section className="start">
      <h1>Ask a question about any public GitHub repository</h1>
      <p className="lede">
        GitPeek reads the code, issues and pull requests, then answers with links to the exact lines and threads it used. It only reads: it never
        runs the project or posts anything.
      </p>
      <form className="start-form" onSubmit={submit}>
        <label htmlFor="repo">Repository</label>
        <input id="repo" value={repoUrl} onChange={(event) => setRepoUrl(event.target.value)} placeholder="https://github.com/owner/repository" required spellCheck={false} autoComplete="off" />
        <label htmlFor="question">Question</label>
        <textarea
          id="question"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="Where is authentication implemented?"
          rows={3}
          required
          minLength={3}
          maxLength={2000}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) event.currentTarget.form?.requestSubmit();
          }}
        />
        <div className="examples" role="group" aria-label="Example questions">
          {EXAMPLES.map((example) => (
            <button type="button" key={example} className="chip" onClick={() => setQuestion(example)}>
              {example}
            </button>
          ))}
        </div>
        <div className="form-row">
          <label htmlFor="model">Model</label>
          <ModelPicker id="model" value={model} onChange={setModel} />
          <button type="submit" className="button primary" disabled={busy || question.trim().length < 3}>
            {busy ? "Starting…" : "Investigate"}
          </button>
        </div>
        {error && (
          <p className="callout error" role="alert">
            {error}
          </p>
        )}
      </form>
    </section>
  );
}

function FollowUp({ detail, status, onAsked }: { detail: Detail; status: Status | null; onAsked: () => void }) {
  const [question, setQuestion] = useState("");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = detail.turns.some((turn) => turn.running || turn.status === "running" || turn.status === "queued");
  useEffect(() => {
    if (status && !model) setModel(status.defaultModel);
  }, [status, model]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.followUp(detail.investigation.id, question, model || undefined);
      setQuestion("");
      onAsked();
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="follow-up" onSubmit={submit}>
      <label htmlFor="follow-up" className="visually-hidden">
        Ask a follow-up question
      </label>
      <textarea
        id="follow-up"
        value={question}
        onChange={(event) => setQuestion(event.target.value)}
        placeholder={running ? "Wait for the current question to finish, or cancel it" : "Ask a follow-up. GitPeek remembers the answers and evidence above."}
        rows={2}
        disabled={running}
        maxLength={2000}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) event.currentTarget.form?.requestSubmit();
        }}
      />
      <div className="form-row">
        <label htmlFor="follow-model">Model</label>
        <ModelPicker id="follow-model" value={model} onChange={setModel} />
        <button type="submit" className="button primary" disabled={busy || running || question.trim().length < 3}>
          {busy ? "Sending…" : "Ask follow-up"}
        </button>
      </div>
      {error && (
        <p className="callout error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function InvestigationView({ id, status, onListChanged, onDeleted }: { id: string; status: Status | null; onListChanged: () => void; onDeleted: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeRef, setActiveRef] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setDetail(await api.get(id));
      setError(null);
    } catch (caught) {
      setError((caught as Error).message);
    }
  }, [id]);

  useEffect(() => {
    setDetail(null);
    void load();
  }, [load]);

  const refresh = useCallback(() => {
    void load();
    onListChanged();
  }, [load, onListChanged]);

  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshEvidence = useCallback(() => {
    if (pending.current) return;
    pending.current = setTimeout(() => {
      pending.current = null;
      void load();
    }, 500);
  }, [load]);
  useEffect(() => () => {
    if (pending.current) clearTimeout(pending.current);
  }, []);

  const anyRunning = detail?.turns.some((turn) => turn.running) ?? false;
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [anyRunning, load]);

  const cited = useMemo(() => {
    const refs = new Set<string>();
    for (const turn of detail?.turns ?? []) {
      const report = turn.report;
      if (!report) continue;
      const texts = [report.answer, ...report.verifiedFacts.map((fact) => fact.text), ...report.inferences.map((item) => item.text)];
      for (const text of texts) for (const match of text.matchAll(/\[(S\d+)\]/g)) refs.add(match[1]);
      for (const claim of [...report.verifiedFacts, ...report.inferences]) for (const ref of claim.sources) refs.add(ref);
    }
    return refs;
  }, [detail?.turns]);

  const sourceMap = useMemo(() => new Map<string, Source>((detail?.sources ?? []).map((source) => [source.ref, source])), [detail?.sources]);

  if (error) {
    return (
      <div className="callout error" role="alert">
        {error}
      </div>
    );
  }
  if (!detail) return <p className="loading">Loading investigation…</p>;

  const { investigation } = detail;
  const repoUrl = `https://github.com/${investigation.owner}/${investigation.repo}`;
  const remove = async () => {
    if (!window.confirm(`Delete this investigation of ${investigation.owner}/${investigation.repo}? Its answers and evidence list will be removed from GitPeek. Lens traces are not deleted.`)) return;
    try {
      await api.remove(investigation.id);
      onDeleted();
    } catch (caught) {
      window.alert((caught as Error).message);
    }
  };

  const onCiteHover = (event: React.MouseEvent | React.FocusEvent) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>("[data-ref]");
    setActiveRef(target?.dataset.ref ?? null);
    if (target?.dataset.ref) document.getElementById(`source-${target.dataset.ref}`)?.scrollIntoView({ block: "nearest" });
  };

  return (
    <div className="investigation">
      <div className="conversation" onMouseOver={onCiteHover} onFocus={onCiteHover}>
        <header className="inv-head">
          <div>
            <h2>
              <a href={repoUrl} target="_blank" rel="noopener noreferrer">
                {investigation.owner}/{investigation.repo}
              </a>
            </h2>
            <p className="pin">
              {investigation.commitSha ? (
                <>
                  Pinned to{" "}
                  <a href={`${repoUrl}/tree/${investigation.commitSha}`} target="_blank" rel="noopener noreferrer">
                    <code>{investigation.defaultBranch}@{investigation.commitSha.slice(0, 7)}</code>
                  </a>
                  . Every answer in this investigation reads that commit.
                </>
              ) : (
                "Resolving the commit to investigate…"
              )}
            </p>
          </div>
          <div className="inv-actions">
            <a className="button secondary" href={api.exportUrl(investigation.id)} download>
              Export Markdown
            </a>
            <button type="button" className="button ghost" onClick={remove}>
              Delete
            </button>
          </div>
        </header>
        {detail.turns.map((turn) => (
          <TurnView key={turn.id} turn={turn} sources={sourceMap} onChanged={refresh} onEvidence={refreshEvidence} />
        ))}
        <FollowUp
          detail={detail}
          status={status}
          onAsked={() => {
            refresh();
            setTimeout(() => bottom.current?.scrollIntoView({ behavior: "smooth" }), 300);
          }}
        />
        <div ref={bottom} />
      </div>
      <EvidencePanel sources={detail.sources} cited={cited} activeRef={activeRef} onHover={setActiveRef} />
    </div>
  );
}

export function App() {
  const [id, navigate] = useRoute();
  const [list, setList] = useState<InvestigationSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(false);

  const loadList = useCallback(async () => {
    try {
      setList((await api.list()).investigations);
      setListError(null);
    } catch (error) {
      setListError((error as Error).message);
    }
  }, []);

  useEffect(() => {
    void loadList();
    const loadStatus = () =>
      api.status().then(
        (value) => {
          setStatus(value);
          setStatusError(null);
        },
        (error: Error) => setStatusError(error.message),
      );
    void loadStatus();
    const timer = setInterval(loadStatus, 15000);
    return () => clearInterval(timer);
  }, [loadList]);

  useEffect(() => setDrawer(false), [id]);

  return (
    <div className="shell">
      <a href="#main" className="skip">
        Skip to content
      </a>
      <header className="topbar">
        <button type="button" className="menu" aria-expanded={drawer} aria-controls="history" onClick={() => setDrawer((open) => !open)}>
          History
        </button>
        <a href="#/" className="brand" aria-label="GitPeek home">
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <rect width="32" height="32" rx="7" />
            <circle cx="14" cy="14" r="6.5" />
            <path d="M19 19l6 6" />
          </svg>
          GitPeek
        </a>
        {status && (
          <span className="topbar-status">
            {status.telemetry.enabled ? (
              <a href={`${status.telemetry.lensUrl.replace(/\/+$/, "")}/ui/`} target="_blank" rel="noopener noreferrer">
                Lens {status.telemetry.state === "error" ? "unreachable" : "connected"}
              </a>
            ) : (
              "Lens off"
            )}
          </span>
        )}
      </header>
      <nav id="history" className={`history ${drawer ? "open" : ""}`} aria-label="Investigation history">
        <a href="#/" className="button primary new">
          New investigation
        </a>
        {listError && <p className="callout error">{listError}</p>}
        {list === null && !listError && <p className="muted">Loading history…</p>}
        {list?.length === 0 && <p className="muted">Your investigations are saved here so you can come back to them.</p>}
        <ul>
          {list?.map((item) => (
            <li key={item.id}>
              <a href={`#/i/${item.id}`} aria-current={item.id === id ? "page" : undefined}>
                <span className="h-repo">
                  {item.owner}/{item.repo}
                </span>
                <span className="h-title">{item.title}</span>
                <span className="h-meta">
                  <span className={`dot dot-${item.lastStatus ?? "none"}`} aria-hidden="true" />
                  {item.turnCount} {item.turnCount === 1 ? "question" : "questions"}, {relativeTime(item.updatedAt)}
                </span>
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" className="main" tabIndex={-1}>
        <StatusNotices status={status} error={statusError} />
        {id ? (
          <InvestigationView key={id} id={id} status={status} onListChanged={loadList} onDeleted={() => { void loadList(); navigate(null); }} />
        ) : (
          <NewInvestigation status={status} onCreated={(newId) => { void loadList(); navigate(newId); }} />
        )}
      </main>
    </div>
  );
}
