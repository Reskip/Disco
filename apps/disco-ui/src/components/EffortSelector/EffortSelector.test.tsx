import type { DiscoClient } from '@disco-live/client';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { EffortSelector } from './EffortSelector';

describe('EffortSelector', () => {
  it('keeps max and ultra distinct in the Chinese composer and menu', () => {
    const onChange = vi.fn();
    render(
      <LocaleProvider>
        <EffortSelector compact plain value="max" levels={['max', 'ultra']} onChange={onChange} />
      </LocaleProvider>
    );
    expect(screen.getByRole('combobox').parentElement).toHaveTextContent('max');
    fireEvent.mouseDown(screen.getByRole('combobox'));
    const list = within(screen.getByRole('listbox'));
    expect(list.getByText('max')).toBeInTheDocument();
    fireEvent.click(list.getByText('ultra'));
    expect(onChange.mock.calls.at(-1)?.[0]).toBe('ultra');
  });

  it('shows all six supported levels in one grid and exposes the selection', () => {
    const onChange = vi.fn();
    render(
      <LocaleProvider>
        <EffortSelector
          grid
          value="max"
          levels={['low', 'medium', 'high', 'xhigh', 'max', 'ultra']}
          onChange={onChange}
        />
      </LocaleProvider>
    );
    const grid = within(screen.getByRole('group'));
    expect(grid.getAllByRole('button')).toHaveLength(6);
    expect(grid.getByRole('button', { name: 'max' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(grid.getByRole('button', { name: 'ultra' }));
    expect(onChange).toHaveBeenCalledWith('ultra');
  });

  it('offers ultra but hides persistent in a legacy Codex catalog', async () => {
    const find = vi.fn().mockResolvedValue({
      source: 'dynamic',
      default: 'gpt-6.3-astra',
      models: [
        {
          id: 'gpt-6.3-astra',
          supportedReasoningEfforts: ['medium', 'ultra', 'persistent'],
          defaultReasoningEffort: 'medium',
        },
      ],
    });
    const client = { service: () => ({ find }) } as unknown as DiscoClient;
    const onChange = vi.fn();
    render(<EffortSelector client={client} codexModel="gpt-6.3-astra" onChange={onChange} />);
    await screen.findByText('Medium effort');
    fireEvent.mouseDown(screen.getByRole('combobox'));
    const list = within(screen.getByRole('listbox'));
    expect(list.getByText('ultra')).toBeInTheDocument();
    expect(list.queryByText(/persistent/i)).toBeNull();
    fireEvent.click(list.getByText('ultra'));
    expect(onChange.mock.calls.at(-1)?.[0]).toBe('ultra');
  });

  it('keeps a retired stored mode out of both the list and the grid', () => {
    const props = {
      value: 'persistent',
      levels: ['max', 'ultra', 'persistent'],
      onChange: vi.fn(),
    } as const;
    const { rerender } = render(<EffortSelector {...props} />);
    expect(screen.getByText('Choose again')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(screen.getByRole('listbox')).not.toHaveTextContent(/persistent/i);
    rerender(<EffortSelector {...props} grid />);
    expect(screen.getByRole('button', { name: 'ultra' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: /persistent/i })).toBeNull();
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it('shows inherited when unset and only offers supported levels', () => {
    render(
      <EffortSelector
        allowInherited
        levels={['low', 'medium', 'high', 'xhigh']}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByText('Inherited')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    const listbox = screen.getByRole('listbox');
    expect(within(listbox).getByText('X-High')).toBeInTheDocument();
    expect(within(listbox).queryByText('Maximum')).not.toBeInTheDocument();
    expect(within(listbox).queryByText(/default/i)).not.toBeInTheDocument();
  });

  it('uses the caller-provided fallback instead of owning a default', () => {
    render(<EffortSelector fallbackValue="medium" levels={['low', 'medium', 'high']} />);
    expect(screen.getByRole('combobox').parentElement).toHaveTextContent('Medium effort');
  });

  it('clears an explicit override back to inherited', () => {
    const onChange = vi.fn();
    const { container } = render(
      <EffortSelector
        value="medium"
        allowInherited
        levels={['low', 'medium', 'high', 'xhigh']}
        onChange={onChange}
      />
    );

    const select = container.querySelector('.ant-select') as Element;
    fireEvent.mouseEnter(select);
    fireEvent.mouseDown(container.querySelector('.ant-select-clear') as Element);
    expect(onChange.mock.calls.at(-1)?.[0]).toBeUndefined();
  });

  it('keeps an unsupported saved effort until the user explicitly replaces it', async () => {
    const find = vi.fn().mockResolvedValue({
      source: 'dynamic',
      default: 'new-model',
      models: [
        {
          id: 'new-model',
          displayName: 'New model',
          hidden: false,
          isDefault: true,
          supportedReasoningEfforts: ['medium', 'high'],
          defaultReasoningEffort: 'medium',
        },
      ],
    });
    const client = { service: () => ({ find }) } as unknown as DiscoClient;
    const onChange = vi.fn();
    const { container } = render(
      <EffortSelector client={client} codexModel="new-model" value="max" onChange={onChange} />
    );
    expect(await screen.findByText(/原设置已保留/)).toBeInTheDocument();
    expect(screen.getByRole('combobox').parentElement).toHaveTextContent('max effort');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(
      container.ownerDocument.querySelector('.ant-select-item-option-disabled')
    ).toHaveTextContent('max');
    fireEvent.click(screen.getByRole('button', { name: '更换为 medium' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('medium');
  });
});
