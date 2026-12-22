import { HOME_GUIDE_VERSION } from '@disco/core/types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { HomeGuide } from './HomeGuide';
import { request } from './homeLayout';

vi.mock('./homeLayout', () => ({ request: vi.fn() }));
const api = vi.mocked(request);
const unread = { version: HOME_GUIDE_VERSION, completed: false };
const read = { ...unread, completed: true };

beforeEach(() => {
  api.mockReset();
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  // jsdom does not implement modal presentation.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});

function view(active = true) {
  return (
    <>
      <button type="button" data-home-guide="knowledge">
        知识库
      </button>
      <button type="button" data-home-guide="agents">
        新建智能体
      </button>
      <button type="button" data-home-guide="edit">
        编辑主页
      </button>
      <HomeGuide active={active} user="reader" mobile={false} />
    </>
  );
}
const next = () => fireEvent.click(screen.getByRole('button', { name: '下一步' }));

it('dismisses for this visit only and obeys the server on subsequent visits', async () => {
  api.mockResolvedValueOnce(unread).mockResolvedValueOnce(read);
  const first = render(view(false));
  expect(api).not.toHaveBeenCalled();
  first.rerender(view());
  await screen.findByText(/知识图谱/);
  next();
  fireEvent.click(screen.getByRole('button', { name: '关闭引导' }));
  first.rerender(view(false));
  first.rerender(view());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
  first.unmount();
  render(view());
  await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api.mock.calls.every((args) => args[1] === '/guide' && args[3] === 'GET')).toBe(true);
});

it('only acknowledges the final step and leaves a failed save available to retry', async () => {
  api.mockResolvedValueOnce(unread).mockRejectedValueOnce(new Error()).mockResolvedValueOnce(read);
  render(view());
  await screen.findByText(/知识图谱/);
  next();
  expect(screen.getByText('智能体进化能力升级')).toBeVisible();
  next();
  expect(screen.getByText(/桌面看板/)).toBeVisible();
  expect(api).toHaveBeenCalledTimes(1);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
  });
  expect(screen.getByRole('alert')).toBeVisible();
  expect(api).toHaveBeenLastCalledWith('reader', '/guide/complete', {
    version: HOME_GUIDE_VERSION,
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api).toHaveBeenCalledTimes(3);
});
