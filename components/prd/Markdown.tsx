"use client";

import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders model/Markdown text as formatted HTML.
 *
 * SECURITY: raw HTML in the source is NOT rendered — `react-markdown` ignores
 * embedded HTML unless `rehype-raw` is added (it is not), so assistant output
 * cannot inject markup. `remark-gfm` adds GitHub-flavoured extensions the PRD
 * output relies on: tables, task lists, strikethrough, and autolinks.
 *
 * Links open in a new tab with `rel="noreferrer"` so a generated link can't
 * reach back into the app via `window.opener`.
 */
export function Markdown({ children }: { children: string }) {
  return (
    <div className="markdown-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, ...props }) => (
            <a {...props} target="_blank" rel="noreferrer" />
          ),
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
