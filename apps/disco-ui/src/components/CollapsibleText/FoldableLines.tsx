import { theme } from 'antd';
import { type CSSProperties, type ReactNode, useId, useState } from 'react';
import { TEXT_TRUNCATION } from '../../constants/ui';
import { useLocale } from '../../contexts/LocaleContext';

interface FoldableLinesProps {
  text: string;
  maxLines?: number;
  defaultExpanded?: boolean;
  className?: string;
  style?: CSSProperties;
  contentStyle?: CSSProperties;
  extendBoundary?: (lines: string[], limit: number) => number;
  children: (visible: string) => ReactNode;
}

export function FoldableLines({
  text,
  maxLines = TEXT_TRUNCATION.DEFAULT_LINES,
  defaultExpanded = false,
  className,
  style,
  contentStyle,
  extendBoundary,
  children,
}: FoldableLinesProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const contentId = useId();
  const lines = text.split('\n');
  // Avoid a separate control for a short overflow.
  const cutoff =
    lines.length <= maxLines + 5 ? lines.length : (extendBoundary?.(lines, maxLines) ?? maxLines);
  const hidden = lines.length - cutoff;
  if (!hidden) {
    return (
      <div className={className} style={contentStyle ?? style}>
        {children(text)}
      </div>
    );
  }

  const visible = expanded ? text : lines.slice(0, cutoff).join('\n').replace(/\r$/, '');
  return (
    <div className={className} style={style}>
      <div id={contentId} style={contentStyle}>
        {children(visible)}
      </div>
      <LineToggle
        contentId={contentId}
        expanded={expanded}
        hidden={hidden}
        onClick={() => setExpanded((value) => !value)}
      />
    </div>
  );
}

function LineToggle({
  contentId,
  expanded,
  hidden,
  onClick,
}: {
  contentId: string;
  expanded: boolean;
  hidden: number;
  onClick: () => void;
}) {
  const { token } = theme.useToken();
  const { t } = useLocale();
  return (
    <div
      style={{
        marginTop: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
        fontSize: token.fontSizeSM,
      }}
    >
      {!expanded && (
        <div style={{ fontStyle: 'italic', color: token.colorTextTertiary }}>
          {t('hiddenLineCount', { count: hidden })}
        </div>
      )}
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={onClick}
        style={{
          fontSize: token.fontSizeSM,
          cursor: 'pointer',
          alignSelf: 'flex-start',
          color: token.colorLink,
          background: 'none',
          border: 'none',
          padding: 0,
        }}
      >
        {t(expanded ? 'showFewerLines' : 'showMoreLines')}
      </button>
    </div>
  );
}
