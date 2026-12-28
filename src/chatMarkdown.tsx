import { memo, useMemo, type ReactNode } from "react";
import {
  parseMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
  type MarkdownLocalMedia,
} from "./markdownParser";

type ChatMarkdownProps = {
  text: string;
  className?: string;
  onOpenMedia?: (media: MarkdownLocalMedia) => void;
};

type RenderContext = Pick<ChatMarkdownProps, "onOpenMedia">;

function renderInline(nodes: MarkdownInline[], keyPrefix = "i", context: RenderContext = {}): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.kind) {
      case "text":
        return <span key={key}>{node.text}</span>;
      case "strong":
        return <strong key={key}>{renderInline(node.children, key, context)}</strong>;
      case "em":
        return <em key={key}>{renderInline(node.children, key, context)}</em>;
      case "del":
        return <del key={key}>{renderInline(node.children, key, context)}</del>;
      case "code":
        return <code key={key} className="md-inline-code">{node.text}</code>;
      case "link":
        if (node.localMedia) {
          const media = node.localMedia;
          const label = renderInline(node.children, key, context);
          return context.onOpenMedia
            ? (
              <button
                key={key}
                type="button"
                className="md-media-link"
                title={media.path}
                onClick={() => context.onOpenMedia?.(media)}
              >
                {label}
              </button>
            )
            : <span key={key} className="md-media-link" title={media.path}>{label}</span>;
        }
        return (
          <a key={key} href={node.href} target="_blank" rel="noreferrer noopener">
            {renderInline(node.children, key, context)}
          </a>
        );
      case "break":
        return <br key={key} />;
    }
  });
}

function renderBlocks(blocks: MarkdownBlock[], keyPrefix = "b", context: RenderContext = {}): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.kind) {
      case "paragraph":
        return <p key={key}>{renderInline(block.children, key, context)}</p>;
      case "heading": {
        const Heading = `h${Math.min(6, Math.max(1, block.level))}` as "h1";
        return <Heading key={key}>{renderInline(block.children, key, context)}</Heading>;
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
              <li key={`${key}-${itemIndex}`}>{renderBlocks(item, `${key}-${itemIndex}`, context)}</li>
            ))}
          </List>
        );
      }
      case "blockquote":
        return <blockquote key={key}>{renderBlocks(block.blocks, key, context)}</blockquote>;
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
                      {renderInline(cell, `${key}-h-${cellIndex}`, context)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIndex) => (
                  <tr key={`${key}-r-${rowIndex}`}>
                    {row.map((cell, cellIndex) => (
                      <td key={`${key}-r-${rowIndex}-${cellIndex}`} style={{ textAlign: block.aligns[cellIndex] ?? "left" }}>
                        {renderInline(cell, `${key}-r-${rowIndex}-${cellIndex}`, context)}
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
function ChatMarkdownImpl({ text, className, onOpenMedia }: ChatMarkdownProps) {
  const blocks = useMemo(() => {
    try {
      return parseMarkdown(text);
    } catch {
      return null;
    }
  }, [text]);
  if (!blocks) return <pre className={`v2-text ${className ?? ""}`.trim()}>{text}</pre>;
  const context: RenderContext = onOpenMedia ? { onOpenMedia } : {};
  return <div className={`v2-markdown ${className ?? ""}`.trim()}>{renderBlocks(blocks, "b", context)}</div>;
}

export const ChatMarkdown = memo(ChatMarkdownImpl);
