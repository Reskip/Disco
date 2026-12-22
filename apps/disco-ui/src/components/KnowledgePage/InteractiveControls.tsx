import { Button, Flex, theme } from 'antd';
import type { Of } from './interactiveBlocks';
export function Choices({
  label,
  items,
  pick,
  set,
  disabled,
  sequence,
}: {
  label: string;
  items: string[];
  pick: number;
  set: (i: number) => void;
  disabled?: number;
  sequence?: boolean;
}) {
  const { token: t } = theme.useToken();
  return (
    <Flex
      wrap
      gap={2}
      role="group"
      className={sequence ? 'ki-sequence' : undefined}
      aria-label={label}
      style={
        sequence
          ? undefined
          : { padding: 3, background: t.colorFillTertiary, borderRadius: t.borderRadiusLG }
      }
    >
      {items.map((name, i) => (
        <Button
          key={name}
          type="text"
          aria-pressed={pick === i}
          aria-current={sequence && pick === i ? 'step' : undefined}
          onClick={() => set(i)}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
            if (sequence) keys.push('ArrowUp', 'ArrowDown');
            if (!keys.includes(event.key)) return;
            const group = event.currentTarget.parentElement;
            if (!group) return;
            const options = Array.from(group.querySelectorAll<HTMLElement>('button:enabled'));
            const index = options.indexOf(event.currentTarget);
            const last = options.length - 1;
            const back = Math.max(0, index - 1);
            const ahead = Math.min(last, index + 1);
            const next = [back, ahead, 0, last, back, ahead][keys.indexOf(event.key)];
            event.preventDefault();
            options[next]?.focus();
            options[next]?.click();
          }}
          disabled={disabled === i}
          style={{
            height: 'auto',
            minHeight: t.controlHeight,
            flex: sequence ? '1 1 0' : '1 0 auto',
            whiteSpace: 'normal',
            overflowWrap: 'anywhere',
            maxWidth: '100%',
            minWidth: 0,
            paddingInline: sequence ? t.paddingXS : t.paddingSM,
            ...(pick === i
              ? { background: t.colorPrimaryBg, color: t.colorPrimaryText, fontWeight: 600 }
              : {}),
          }}
        >
          {sequence && (
            <span
              aria-hidden="true"
              className="ki-step-number"
              style={{ fontVariantNumeric: 'tabular-nums', fontWeight: 600 }}
            >
              {i + 1}
            </span>
          )}
          {sequence ? <span className="ki-step-title">{name}</span> : name}
        </Button>
      ))}
    </Flex>
  );
}

export function DataTable({ block: b }: { block: Of<'table'> }) {
  // Cell values are read-only snapshots. A local row index distinguishes equal rows.
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: Focus makes horizontal overflow keyboard-scrollable.
    <section className="ki-table" aria-label={b.caption || '数据表'} tabIndex={0}>
      <table aria-label={b.caption}>
        <thead>
          <tr>
            {b.columns.map((name, i) => (
              <th scope="col" key={JSON.stringify([name, i])}>
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {b.rows.map((row, i) => (
            <tr key={JSON.stringify([row, i])}>
              {row.map((value, j) => (
                <td key={JSON.stringify([b.columns[j], j])}>{value}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

// Matrix arithmetic is a reader-supplied thought experiment. Keep the source
// intensity and the user's inputs independent, sharing only the live bandwidth.
