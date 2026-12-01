import { useMemo } from "react";
import type { Source } from "../api.ts";
import { renderMarkdown } from "../render.ts";

export function Markdown({ text, sources, inline = false }: { text: string; sources: Map<string, Source>; inline?: boolean }) {
  const html = useMemo(() => renderMarkdown(text, sources, inline), [text, sources, inline]);
  return inline ? <span className="md" dangerouslySetInnerHTML={{ __html: html }} /> : <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}
