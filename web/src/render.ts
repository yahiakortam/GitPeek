import DOMPurify from "dompurify";
import { marked } from "marked";
import type { Source } from "./api.ts";

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

const GROUP = /\[\s*(S\d+(?:\s*[,;]\s*S\d+)+)\s*\]/g;
const CITATION = /\[(S\d+)\]/g;

/** Splits [S1, S3] into [S1][S3] and moves citations that trail a closing code fence onto their own line. */
export function prepareMarkdown(text: string): string {
  return text
    .replace(GROUP, (_match, group: string) =>
      group
        .split(/[,;]/)
        .map((ref) => `[${ref.trim()}]`)
        .join(""),
    )
    .replace(/^([ \t]*`{3,})[ \t]+((?:\[S\d+\][ \t]*)+)$/gm, "$1\n\n$2");
}

/** Replaces [S#] in text nodes with citation links, leaving code, pre and existing links untouched. */
function linkCitations(root: HTMLElement, sources: Map<string, Source>): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if ((node as Text).parentElement?.closest("code, pre, a")) continue;
    if (/\[S\d+\]/.test(node.nodeValue ?? "")) targets.push(node as Text);
  }
  for (const node of targets) {
    const text = node.nodeValue ?? "";
    const fragment = document.createDocumentFragment();
    let last = 0;
    for (const match of text.matchAll(CITATION)) {
      const source = sources.get(match[1]);
      if (!source) continue;
      fragment.append(text.slice(last, match.index));
      const link = document.createElement("a");
      link.className = "cite";
      link.dataset.ref = match[1];
      link.href = source.url;
      link.title = source.title;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = match[1];
      fragment.append(link);
      last = (match.index ?? 0) + match[0].length;
    }
    fragment.append(text.slice(last));
    node.replaceWith(fragment);
  }
}

export function renderMarkdown(text: string, sources: Map<string, Source>, inline: boolean): string {
  const prepared = prepareMarkdown(text);
  const rendered = inline ? marked.parseInline(prepared, { async: false }) : marked.parse(prepared, { async: false, gfm: true });
  const safe = DOMPurify.sanitize(rendered as string, { FORBID_TAGS: ["style", "form", "input", "img"] });
  const container = document.createElement("div");
  container.innerHTML = safe;
  linkCitations(container, sources);
  return container.innerHTML;
}
