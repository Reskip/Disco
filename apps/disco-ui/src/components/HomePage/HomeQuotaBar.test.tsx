import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearViewOwner, setViewOwner } from '../../utils/viewCache';
import { HomeQuotaBar } from './HomeQuotaBar';

const ready = { status: 'ready', remainingPercent: 17, resetsAt: '2026-09-19T08:10:00.000Z' };
const client = (find: () => Promise<unknown>) => ({ service: () => ({ find }) }) as never;
beforeEach(() => {
  vi.setSystemTime(new Date('2026-09-16T08:00:00Z'));
});
afterEach(() => {
  clearViewOwner();
  vi.useRealTimers();
});

describe('home primary quota strip', () => {
  it('renders the approved single quota with a Beijing reset time and no extra controls', async () => {
    render(<HomeQuotaBar client={client(async () => ready)} connected currentUserId="user-a" />);
    await screen.findByText('17');
    expect(screen.getByText('9 月 19 日 16:10 重置')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Pro|Spark|7 天周期|更新于|宿主机|可用额度重置/)
    ).not.toBeInTheDocument();
  });
  it('does not turn a missing value into 0% or block other home content', async () => {
    const result = { status: 'unavailable', remainingPercent: null, resetsAt: null };
    render(
      <>
        <HomeQuotaBar client={client(async () => result)} connected currentUserId="user-a" />
        <p>首页内容</p>
      </>
    );
    expect(screen.getByText('首页内容')).toBeInTheDocument();
    await screen.findByText('暂无数据');
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });
  it('ignores a late reply after the client or account changes', async () => {
    let resolveOld!: (result: unknown) => void;
    const old = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const { rerender } = render(
      <HomeQuotaBar client={client(() => old)} connected currentUserId="a" />
    );
    rerender(
      <HomeQuotaBar
        client={client(async () => ({ ...ready, remainingPercent: 42 }))}
        connected
        currentUserId="b"
      />
    );
    await screen.findByText('42');
    await act(async () => resolveOld(ready));
    expect(screen.queryByText('17')).not.toBeInTheDocument();
  });
  it('retains a valid value during failed and unavailable minute refreshes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-19T08:07:30Z'));
    const find = vi
      .fn()
      .mockResolvedValueOnce(ready)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ status: 'unavailable', remainingPercent: null, resetsAt: null });
    render(<HomeQuotaBar client={client(find)} connected currentUserId="user-a" />);
    await act(async () => {});
    expect(screen.getByText('17')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(find).toHaveBeenCalledTimes(2);
    expect(screen.getByText('17')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByText('17')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText('暂无数据')).toBeInTheDocument();
    expect(screen.queryByText('17')).not.toBeInTheDocument();
  });
  it('restores before first paint and keeps the strip through reconnect until fresh data wins', async () => {
    setViewOwner('daemon', 'tenant', 'user-a');
    const first = render(
      <HomeQuotaBar client={client(async () => ready)} connected currentUserId="user-a" />
    );
    await screen.findByText('17');
    first.unmount();
    let resolve!: (quota: unknown) => void;
    const deferred = client(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const page = (connected: boolean) => (
      <HomeQuotaBar client={deferred} connected={connected} currentUserId="user-a" />
    );
    const { rerender, container } = render(page(false));
    const bar = container.querySelector('.ant-progress');
    expect(bar).toBeInTheDocument();
    expect(screen.getByText('17')).toBeInTheDocument();
    rerender(page(true));
    expect(container.querySelector('.ant-progress')).toBe(bar);
    expect(container.querySelector('.ant-skeleton')).toBeNull();
    await act(async () => resolve({ ...ready, remainingPercent: 0 }));
    expect(screen.getByText('0')).toBeInTheDocument();
    expect(screen.queryByText('17')).toBeNull();
    setViewOwner('daemon', 'tenant', 'user-b');
    rerender(<HomeQuotaBar client={deferred} connected currentUserId="user-b" />);
    expect(screen.queryByText('0')).toBeNull();
  });
});
