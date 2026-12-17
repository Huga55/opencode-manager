import { useMemo, type ReactNode } from "react";
import {
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
} from "./markdownParser";

function renderInline(nodes: MarkdownInline[], keyPrefix = "i"): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.kind) {
      case "text":
        return <span key={key}>{node.text}</span>;
      case "strong":
        return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case "del":
        return <del key={key}>{renderInline(node.children, key)}</del>;
      case "code":
        return <code key={key} className="md-inline-code">{node.text}</code>;
      case "link":
        return (
          <a key={key} href={node.href} target="_blank" rel="noreferrer noopener">
            {renderInline(node.children, key)}
          </a>
        );
      case "break":
        return <br key={key} />;
    }
  });
}

function renderBlocks(blocks: MarkdownBlock[], keyPrefix = "b"): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.kind) {
      case "paragraph":
        return <p key={key}>{renderInline(block.children, key)}</p>;
      case "heading": {
        const Heading = `h${Math.min(6, Math.max(1, block.level))}` as "h1";
        return <Heading key={key}>{renderInline(block.children, key)}</Heading>;
      }
      case "code":
        return (
          <div key={key} className="md-code-block">
            {block.language && <div className="md-code-head">{block.language}</div>}
            <pre><code>{block.text}</code></pre>
          </div>
        );
      case "list": {
        const List = block.ordered ? "ol" : "ul";
        return (
          <List key={key} start={block.ordered && block.start !== 1 ? block.start : undefined}>
            {block.items.map((item, itemIndex) => (
              <li key={`${key}-${itemIndex}`}>{renderBlocks(item, `${key}-${itemIndex}`)}</li>
            ))}
          </List>
        );
      }
      case "blockquote":
        return <blockquote key={key}>{renderBlocks(block.blocks, key)}</blockquote>;
      case "rule":
        return <hr key={key} />;
      case "table":
        return (
          <div key={key} className="md-table-wrap">
            <table>
              <thead>
                <tr>
                  {block.headers.map((cell, cellIndex) => (
                    <th key={`${key}-h-${cellIndex}`} style={{ textAlign: block.aligns[cellIndex] ?? "left" }}>
                      {renderInline(cell, `${key}-h-${cellIndex}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={`${key}-r-${rowIndex}`}>
                    {row.map((cell, cellIndex) => (
                      <td key={`${key}-r-${rowIndex}-${cellIndex}`} style={{ textAlign: block.aligns[cellIndex] ?? "left" }}>
                        {renderInline(cell, `${key}-r-${rowIndex}-${cellIndex}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

/**
 * Render assistant text as safe Markdown. Parsing errors (or any unexpected AST issue) fall back
 * to the raw preformatted text, so partial streaming output and error-like text never disappear.
 */
export function ChatMarkdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => {
    try {
      return parseMarkdown(text);
    } catch {
      return null;
    }
  }, [text]);
  if (!blocks) return <pre className={`v2-text ${className ?? ""}`.trim()}>{text}</pre>;
  return <div className={`v2-markdown ${className ?? ""}`.trim()}>{renderBlocks(blocks)}</div>;
}
