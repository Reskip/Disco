import type { DiscoClient } from '@disco-live/client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../contexts/LocaleContext';
import { ModelSelector } from './ModelSelector';

describe('ModelSelector (Codex)', () => {
  it('lets a mobile chat select a model without an editable search input', () => {
    const onChange = vi.fn();
    const { container } = render(
      <ModelSelector
        agentic_tool="codex"
        compact
        mobile
        value={{ mode: 'alias', model: 'gpt-5.6-sol', effort: 'high' }}
        onChange={onChange}
      />
    );

    const picker = screen.getByRole('combobox', { name: '选择模型' });
    expect(picker).toHaveAttribute('readonly');
    fireEvent.mouseDown(picker);
    fireEvent.click(container.ownerDocument.querySelector('[title="GPT-6 Astra"]')!);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      mode: 'alias',
      model: 'gpt-6-astra',
      effort: 'high',
    });
  });

  it('shows plain model names without descriptions or recommendation, account or default badges', () => {
    render(
      <LocaleProvider>
        <ModelSelector agentic_tool="codex" value={{ mode: 'alias', model: 'gpt-5.6-sol' }} />
      </LocaleProvider>
    );
    expect(screen.getByText('GPT-5.6 Sol')).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(screen.queryByText('默认')).not.toBeInTheDocument();
    expect(screen.queryByText('账号相关')).not.toBeInTheDocument();
    expect(screen.queryByText(/（推荐）|Recommended|account-dependent/)).not.toBeInTheDocument();
    expect(screen.queryByText(/旗舰|Frontier|workhorse/)).not.toBeInTheDocument();
  });

  const catalog = {
    source: 'dynamic',
    default: 'new-model',
    models: [
      {
        id: 'new-model',
        displayName: 'New model',
        description: 'A provider supplied English description',
        hidden: false,
        isDefault: true,
        defaultReasoningEffort: 'medium',
      },
      { id: 'old-hidden', displayName: 'Hidden', hidden: true, isDefault: false },
    ],
  };
  it('waits for initial discovery before showing selectable fallback models', async () => {
    let finish!: (value: typeof catalog) => void;
    const find = vi.fn(() => new Promise<typeof catalog>((resolve) => (finish = resolve)));
    const client = { service: () => ({ find }) } as unknown as DiscoClient;
    render(
      <ModelSelector
        agentic_tool="codex"
        client={client}
        value={{ mode: 'alias', model: 'gpt-6-astra' }}
      />
    );
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(screen.getByText('正在获取模型列表…')).toBeInTheDocument();
    expect(screen.queryByText('GPT-5.6 Sol')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '刷新列表' })).not.toBeInTheDocument();
    await waitFor(() => expect(find).toHaveBeenCalledOnce());
    await act(async () => finish(catalog));
    expect(await screen.findByText('New model')).toBeInTheDocument();
    expect(screen.queryByText('GPT-5.6 Sol')).not.toBeInTheDocument();
  });
  it('loads new models, preserves an absent default and replaces it only on an explicit click', async () => {
    const find = vi.fn().mockResolvedValue(catalog);
    const onChange = vi.fn();
    const client = { service: () => ({ find }) } as unknown as DiscoClient;
    render(
      <ModelSelector
        agentic_tool="codex"
        compact
        client={client}
        onChange={onChange}
        value={{ mode: 'alias', model: 'removed-model' }}
      />
    );
    expect(await screen.findByText(/原设置已保留/)).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText('removed-model')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '更换为 New model' }));
    expect(onChange).toHaveBeenCalledWith({ mode: 'alias', model: 'new-model', effort: 'medium' });
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(screen.getAllByText('New model').length).toBeGreaterThan(0);
    expect(screen.queryByText('A provider supplied English description')).not.toBeInTheDocument();
    expect(screen.queryByText('Hidden')).not.toBeInTheDocument();
    expect(screen.queryByText('GPT-5.6 Sol')).not.toBeInTheDocument();
  });
  it('does not classify discovery failure or an exact ID as an unavailable selection', async () => {
    const find = vi.fn().mockRejectedValue(new Error('offline'));
    const onChange = vi.fn();
    const client = { service: () => ({ find }) } as unknown as DiscoClient;
    render(
      <ModelSelector
        agentic_tool="codex"
        client={client}
        onChange={onChange}
        value={{ mode: 'exact', model: 'my-pinned-model' }}
      />
    );
    await waitFor(() => expect(screen.getByText(/暂时无法更新模型列表/)).toBeInTheDocument());
    expect(screen.queryByText(/已不再提供/)).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });
});
