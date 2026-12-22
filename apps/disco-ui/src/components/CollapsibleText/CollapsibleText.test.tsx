import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { CollapsibleAnsiText } from './CollapsibleAnsiText';
import { CollapsibleMarkdown } from './CollapsibleMarkdown';
import { CollapsibleText } from './CollapsibleText';

vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => (
    <pre data-testid="markdown">{content}</pre>
  ),
}));

const tail = ['three', 'four', 'five', 'six', 'seven', 'eight'];

describe('collapsing long messages', () => {
  it.each([
    ['plain', CollapsibleText],
    ['ANSI', CollapsibleAnsiText],
    ['Markdown', CollapsibleMarkdown],
  ] as const)('preserves whitespace and focus when toggling %s', (_, Component) => {
    const lines = ['one', '  two', ...tail];
    const { rerender } = render(<Component maxLines={2}>{lines.slice(0, 7).join('\n')}</Component>);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/seven/)).toBeVisible();

    rerender(<Component maxLines={2}>{lines.join('\n')}</Component>);
    const button = screen.getByRole('button', { name: 'show more' });
    const target = document.getElementById(button.getAttribute('aria-controls') ?? '');
    expect(target?.textContent).toBe('one\n  two');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/6 more lines/)).toBeVisible();
    button.focus();
    fireEvent.click(button);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(target?.textContent).toBe(lines.join('\n'));
    fireEvent.click(screen.getByRole('button', { name: 'show less' }));
    expect(target?.textContent).toBe('one\n  two');
  });

  it.each(['```', '~~~', '````'])('includes the closing %s fence in the visible count', (fence) => {
    const block = ['intro', `${fence}ts`, 'const n = 1;', fence[0] === '~' ? '```' : '~~~', fence];
    render(
      <CollapsibleMarkdown maxLines={3}>{[...block, ...tail].join('\r\n')}</CollapsibleMarkdown>
    );
    expect(screen.getByTestId('markdown').textContent).toBe(block.join('\r\n'));
    expect(screen.getByText(/6 more lines/)).toBeVisible();
  });

  it('does not start a new fenced block beyond the cutoff', () => {
    const text = ['one', 'two', '```', 'test', '```', ...tail].join('\n');
    render(<CollapsibleMarkdown maxLines={2}>{text}</CollapsibleMarkdown>);
    expect(screen.getByTestId('markdown').textContent).toBe('one\ntwo');
  });

  it('never reports hidden text when a streaming fence fills the remaining content', () => {
    const text = ['one', '````', '```', ...tail].join('\n');
    const { rerender } = render(
      <CollapsibleMarkdown maxLines={2} isStreaming>
        {text}
      </CollapsibleMarkdown>
    );
    expect(screen.getByTestId('markdown').textContent).toBe(text);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<CollapsibleMarkdown maxLines={2}>{`${text}\n\`\`\`\``}</CollapsibleMarkdown>);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('honors default expansion and the Chinese locale', () => {
    const text = ['one', 'two', ...tail].join('\n');
    render(
      <LocaleProvider>
        <CollapsibleMarkdown maxLines={2} defaultExpanded>
          {text}
        </CollapsibleMarkdown>
      </LocaleProvider>
    );
    expect(screen.getByTestId('markdown').textContent).toBe(text);
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.getByRole('button', { name: '展开' })).toBeVisible();
    expect(screen.getByText('还有 6 行')).toBeVisible();
  });

  it('renders ANSI colors separately from the folding rule', () => {
    render(
      <CollapsibleAnsiText maxLines={2}>
        {['\x1b[31mcolored\x1b[0m', 'two', ...tail].join('\n')}
      </CollapsibleAnsiText>
    );
    expect(screen.getByText('colored').style.color).toBeTruthy();
    expect(screen.queryByText(/eight/)).toBeNull();
  });
});
