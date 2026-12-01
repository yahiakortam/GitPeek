import DOMPurify from "dompurify";
import { marked } from "marked";
import { useMemo } from "react";
import type { Source } from "../api.ts";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

export function citationHtml(text: string, sources: Map<string, Source>): string {
  const split = text.replace(/\[\s*(S\d+(?:\s*[,;]\s*S\d+)+)\s*\]/g, (_match, group: string) =>
    group
      .split(/[,;]/)
      .map((ref) => `[${ref.trim()}]`)
      .join(""),
  );
  return split.replace(/\[(S\d+)\]/g, (match, ref: string) => {
    const source = sources.get(ref);
    if (!source) return match;
    return `<a class="cite" data-ref="${ref}" href="${escapeAttr(source.url)}" title="${escapeAttr(source.title)}">${ref}</a>`;
  });
}

export function Markdown({ text, sources, inline = false }: { text: string; sources: Map<string, Source>; inline?: boolean }) {
  const html = useMemo(() => {
    const withCitations = citationHtml(text, sources);
    const rendered = inline ? marked.parseInline(withCitations, { async: false }) : marked.parse(withCitations, { async: false, gfm: true });
    return DOMPurify.sanitize(rendered as string, { ADD_ATTR: ["target"], FORBID_TAGS: ["style", "form", "input", "img"] });
  }, [text, sources, inline]);
  return inline ? <span className="md" dangerouslySetInnerHTML={{ __html: html }} /> : <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
}
