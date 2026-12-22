import type React from 'react';
import { MarkdownRenderer } from '../MarkdownRenderer';
import { FoldableLines } from './FoldableLines';

interface CollapsibleMarkdownProps {
  children: string;
  maxLines?: number;
  className?: string;
  style?: React.CSSProperties;
  defaultExpanded?: boolean;
  /**
   * If true, uses Streamdown for incomplete markdown handling
   */
  isStreaming?: boolean;
  preserveLineBreaks?: boolean;
}

// Only extend a fence that started within the preview. Include its actual closing line.
function markdownBoundary(lines: string[], limit: number): number {
  let open = '';
  for (let i = 0; i < lines.length && (i < limit || open); i++) {
    const match = /^\s*(`{3,}|~{3,})(.*)/.exec(lines[i]);
    if (!match) continue;
    const [, marker, tail] = match;
    if (!open) {
      if (marker[0] !== '`' || !tail.includes('`')) open = marker;
    } else if (marker.startsWith(open) && !tail.trim()) {
      open = '';
      if (i + 1 >= limit) return i + 1;
    }
  }
  return open ? lines.length : limit;
}

export function CollapsibleMarkdown({
  children,
  maxLines,
  className,
  style,
  defaultExpanded,
  isStreaming = false,
  preserveLineBreaks = false,
}: CollapsibleMarkdownProps) {
  return (
    <FoldableLines
      text={children}
      maxLines={maxLines}
      className={className}
      style={style}
      defaultExpanded={defaultExpanded}
      extendBoundary={markdownBoundary}
    >
      {(content) => (
        <MarkdownRenderer
          content={content}
          isStreaming={isStreaming}
          preserveLineBreaks={preserveLineBreaks}
        />
      )}
    </FoldableLines>
  );
}
