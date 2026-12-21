import type React from 'react';
import { FoldableLines } from './FoldableLines';

export interface CollapsibleTextProps {
  children: string;
  maxLines?: number;
  /** Kept for existing callers. Whitespace is always preserved. */
  preserveWhitespace?: boolean;
  className?: string;
  style?: React.CSSProperties;
  code?: boolean;
}

export function textStyle(style?: React.CSSProperties, code = false): React.CSSProperties {
  return {
    ...style,
    whiteSpace: 'pre-wrap',
    wordWrap: 'break-word',
    margin: 0,
    ...(code && {
      fontFamily: 'Monaco, Menlo, Ubuntu Mono, Consolas, source-code-pro, monospace',
    }),
  };
}

export function CollapsibleText({
  children,
  maxLines,
  className,
  style,
  code,
}: CollapsibleTextProps) {
  return (
    <FoldableLines
      text={children}
      maxLines={maxLines}
      className={className}
      contentStyle={textStyle(style, code)}
    >
      {(visible) => visible}
    </FoldableLines>
  );
}
