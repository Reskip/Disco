import { Ansi, type AnsiTextProps } from '../AnsiText';
import { textStyle } from './CollapsibleText';
import { FoldableLines } from './FoldableLines';

export function CollapsibleAnsiText({
  children,
  maxLines,
  className,
  style,
}: AnsiTextProps & { maxLines?: number }) {
  return (
    <FoldableLines
      text={children}
      maxLines={maxLines}
      className={className}
      contentStyle={textStyle(style, true)}
    >
      {(visible) => <Ansi>{visible}</Ansi>}
    </FoldableLines>
  );
}
