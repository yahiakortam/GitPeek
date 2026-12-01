import type { Source } from "../api.ts";

const KIND_LABEL: Record<string, string> = {
  file: "Code",
  directory: "Folder",
  repository: "Repository",
  issue: "Issue",
  pull_request: "Pull request",
  discussion: "Discussion",
  release: "Releases",
  comparison: "Release check",
};

function location(source: Source): string | null {
  if (source.kind === "file" && source.path) {
    const lines = /\blines? ([\d, ]+)$/.exec(source.title)?.[1];
    if (lines && lines.includes(",")) return `${source.path}:${lines.replace(/\s+/g, "")}`;
    const range = source.startLine ? `:${source.startLine}${source.endLine && source.endLine !== source.startLine ? `–${source.endLine}` : ""}` : "";
    return `${source.path}${range}`;
  }
  if (source.kind === "directory") return `${source.path ?? "/"}`;
  return null;
}

function Item({ source, active, onHover }: { source: Source; active: boolean; onHover: (ref: string | null) => void }) {
  const where = location(source);
  return (
    <li id={`source-${source.ref}`} className={active ? "active" : undefined} onMouseEnter={() => onHover(source.ref)} onMouseLeave={() => onHover(null)}>
      <a href={source.url} target="_blank" rel="noopener noreferrer" onFocus={() => onHover(source.ref)} onBlur={() => onHover(null)}>
        <span className="ref">{source.ref}</span>
        <span className="evidence-body">
          <span className="kind">{KIND_LABEL[source.kind] ?? source.kind}</span>
          {where ? <code className="path">{where}</code> : <span className="title">{source.title}</span>}
          {source.commitSha && <span className="sha">at {source.commitSha.slice(0, 7)}</span>}
        </span>
      </a>
    </li>
  );
}

export function EvidencePanel({
  sources,
  cited,
  activeRef,
  onHover,
}: {
  sources: Source[];
  cited: Set<string>;
  activeRef: string | null;
  onHover: (ref: string | null) => void;
}) {
  const used = sources.filter((source) => cited.has(source.ref));
  const other = sources.filter((source) => !cited.has(source.ref));
  const split = used.length > 0;
  return (
    <aside className="evidence" aria-label="Evidence retrieved in this investigation">
      <h2>{split ? "Cited evidence" : "Evidence"}</h2>
      {sources.length === 0 ? (
        <p className="muted">Files, issues and pull requests the agent reads appear here, each with an ID you can follow from the answer.</p>
      ) : (
        <>
          <ol className="evidence-list">
            {(split ? used : other).map((source) => (
              <Item key={source.ref} source={source} active={activeRef === source.ref} onHover={onHover} />
            ))}
          </ol>
          {split && other.length > 0 && (
            <details className="evidence-more" open={other.some((source) => source.ref === activeRef)}>
              <summary>Also retrieved, not cited ({other.length})</summary>
              <ol className="evidence-list">
                {other.map((source) => (
                  <Item key={source.ref} source={source} active={activeRef === source.ref} onHover={onHover} />
                ))}
              </ol>
            </details>
          )}
        </>
      )}
    </aside>
  );
}
