import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { BackgroundModelDialog } from './BackgroundModelDialog';

const note = {
  job: 'memory',
  revision: 'id',
  active: 'gpt-6.2-astra',
  label: '智能体记忆复盘',
  failed: ['gpt-6.3-astra'],
  effort: 'max',
  options: ['gpt-6.2-sol'],
};
it('keeps a default only on explicit acknowledgement and does not repeat it', async () => {
  const patch = vi.fn().mockResolvedValue({ saved: true });
  const find = vi.fn().mockResolvedValue([note]);
  const client = { service: () => ({ find, patch }) } as never;
  render(<BackgroundModelDialog client={client} />);
  await screen.findByText('已切换备用模型');
  expect(patch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('保留当前模型'));
  await waitFor(() => expect(find).toHaveBeenCalledTimes(2));
  expect(patch).toHaveBeenCalledWith('memory', { model: 'gpt-6.2-astra', revision: 'id' });
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('leaves the notice pending when deferred', async () => {
  const patch = vi.fn();
  const find = vi.fn().mockResolvedValue([note]);
  render(<BackgroundModelDialog client={{ service: () => ({ find, patch }) } as never} />);
  fireEvent.click(await screen.findByText('稍后处理'));
  await waitFor(() => expect(find).toHaveBeenCalledTimes(2));
  expect(patch).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('saves the model selected by the administrator with the matching revision', async () => {
  const patch = vi.fn().mockResolvedValue({ saved: true });
  const find = vi.fn().mockResolvedValue([note]);
  render(<BackgroundModelDialog client={{ service: () => ({ find, patch }) } as never} />);
  fireEvent.mouseDown(await screen.findByRole('combobox'));
  fireEvent.click(
    await screen.findByText('gpt-6.2-sol', { selector: '.ant-select-item-option-content' })
  );
  fireEvent.click(await screen.findByText('保存更改'));
  await waitFor(() => expect(find).toHaveBeenCalledTimes(2));
  expect(patch).toHaveBeenCalledWith('memory', { model: 'gpt-6.2-sol', revision: 'id' });
  expect(screen.queryByRole('dialog')).toBeNull();
});
