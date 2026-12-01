// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderMarkdown } from "./render.ts";

const sources = new Map([
  ["S14", { ref: "S14", turnId: "t", kind: "file", title: "lib.rs", url: "https://github.com/a/b/blob/sha/lib.rs#L151", path: "lib.rs", startLine: 151, endLine: null, commitSha: "sha", retrievedAt: "" }],
  ["S18", { ref: "S18", turnId: "t", kind: "file", title: "lib.rs", url: "https://github.com/a/b/blob/sha/lib.rs#L226", path: "lib.rs", startLine: 226, endLine: null, commitSha: "sha", retrievedAt: "" }],
]);

describe("answer rendering", () => {
  it("renders the real /health/ready answer with closed code blocks and citation chips outside code", () => {
    const answer = 'Defined in lib.rs:\n\n```rust\n.route("/health/ready", get(ready))\n``` [S14]\n\nIts handler checks readiness [S18, S99].\n\n`[S14]` in inline code stays literal.';
    const html = renderMarkdown(answer, sources, false);
    const doc = new DOMParser().parseFromString(html, "text/html");

    expect(doc.querySelectorAll("pre")).toHaveLength(1);
    expect(doc.querySelector("pre")!.textContent).not.toContain("cite");
    expect([...doc.querySelectorAll("a.cite")].map((link) => link.getAttribute("data-ref"))).toEqual(["S14", "S18"]);
    expect(doc.body.textContent).toContain("[S99]");
    expect(doc.querySelector("p code")!.textContent).toBe("[S14]");
    expect(html).not.toContain("&lt;a class");
  });

  it("does not let answer text inject markup or images", () => {
    const html = renderMarkdown('<img src="https://evil.example/x.png"> <script>alert(1)</script> [S14]', sources, false);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain('data-ref="S14"');
  });
});
