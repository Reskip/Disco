import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceActivityCalendar } from './VoiceActivityCalendar';
import { voiceShanghaiDate } from './VoiceDailySummaryCard';
import { voiceApi } from './voiceApi';

vi.mock('./voiceApi', async (original) => {
  const actual = await original<typeof import('./voiceApi')>();
  return { ...actual, voiceApi: { ...actual.voiceApi, activity: vi.fn() } };
});
const today = voiceShanghaiDate();
const weekAgo = voiceShanghaiDate(new Date(Date.now() - 7 * 86400000));
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(voiceApi.activity).mockResolvedValue({
    items: [
      { date: today, count: 7 },
      { date: weekAgo, count: 2 },
    ],
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('conversation activity date picker', () => {
  it('shows visible calendar dates with full accessible dates and real sentence counts', async () => {
    render(<VoiceActivityCalendar date={today} refreshKey={0} onChange={vi.fn()} />);
    const selected = await screen.findByRole('button', {
      name: new RegExp(`^${today} .*7句谈话$`, 'u'),
    });
    expect(selected).toHaveAttribute('aria-pressed', 'true');
    expect(selected).toHaveTextContent(String(Number(today.slice(8))));
    expect(selected).toHaveStyle({ width: '100%', height: '32px' });
    expect(screen.getByLabelText('近12周谈话日期').firstElementChild).toHaveStyle({
      width: '100%',
      minWidth: '456px',
      gridTemplateColumns: '24px repeat(12, minmax(32px, 1fr))',
    });
    expect(screen.queryByText(/句谈话|滑动|近 12 周|^少$|^多$/u)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button').filter((button) => button.tabIndex === 0)).toHaveLength(1);
    const [from, to] = vi.mocked(voiceApi.activity).mock.calls[0];
    expect(to).toBe(today);
    expect((new Date(to).valueOf() - new Date(from).valueOf()) / 86400000).toBeGreaterThanOrEqual(
      77
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
  it('selects a date by touch/click and supports arrow-key navigation without hover', async () => {
    const change = vi.fn();
    render(<VoiceActivityCalendar date={today} refreshKey={0} onChange={change} />);
    const current = await screen.findByRole('button', {
      name: new RegExp(`^${today} .*7句谈话$`, 'u'),
    });
    act(() => current.focus());
    fireEvent.keyDown(current, { key: 'ArrowLeft' });
    const previous = screen.getByRole('button', {
      name: new RegExp(`^${weekAgo} .*2句谈话$`, 'u'),
    });
    expect(previous).toHaveFocus();
    fireEvent.click(previous);
    expect(change).toHaveBeenCalledWith(weekAgo);
  });
  it('keeps dates selectable if activity counts temporarily cannot be read', async () => {
    vi.mocked(voiceApi.activity).mockRejectedValue(new Error('unavailable'));
    const change = vi.fn();
    render(<VoiceActivityCalendar date={today} refreshKey={0} onChange={change} />);
    await screen.findByRole('button', { name: new RegExp(`^${today} .*谈话量未读取$`, 'u') });
    expect(screen.queryByText('暂时无法读取谈话量')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${weekAgo} `, 'u') }));
    await waitFor(() => expect(change).toHaveBeenCalledWith(weekAgo));
  });

  it('reveals the selected day after initial layout, date changes and container resizing without moving the page', async () => {
    let frame: FrameRequestCallback = () => undefined;
    let resized = () => undefined;
    const disconnect = vi.fn();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frame = callback;
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = disconnect;
      }
    );
    const pageScroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    const { rerender, unmount } = render(
      <VoiceActivityCalendar date={today} refreshKey={0} onChange={vi.fn()} />
    );
    const container = screen.getByLabelText('近12周谈话日期');
    const selected = await screen.findByRole('button', {
      name: new RegExp(`^${today} .*7句谈话$`, 'u'),
    });
    let width = 0;
    Object.defineProperty(container, 'clientWidth', { get: () => width });
    vi.spyOn(container, 'getBoundingClientRect').mockImplementation(() => ({
      left: 0,
      right: width,
      width,
      top: 600,
      bottom: 900,
      height: 300,
      x: 0,
      y: 600,
      toJSON: () => ({}),
    }));
    let itemLeft = 440;
    vi.spyOn(selected, 'getBoundingClientRect').mockImplementation(() => ({
      left: itemLeft,
      right: itemLeft + 32,
      width: 32,
      top: 760,
      bottom: 792,
      height: 32,
      x: itemLeft,
      y: 760,
      toJSON: () => ({}),
    }));
    act(() => frame(0));
    expect(container.scrollLeft).toBe(0);
    width = 180;
    act(() => {
      resized();
      frame(1);
    });
    expect(container.scrollLeft).toBe(296);
    width = 140;
    itemLeft = 144;
    act(() => {
      resized();
      frame(2);
    });
    expect(container.scrollLeft).toBe(336);
    const previous = screen.getByRole('button', { name: new RegExp(`^${weekAgo} `, 'u') });
    vi.spyOn(previous, 'getBoundingClientRect').mockReturnValue({
      left: -16,
      right: 16,
      width: 32,
      top: 760,
      bottom: 792,
      height: 32,
      x: -16,
      y: 760,
      toJSON: () => ({}),
    });
    rerender(<VoiceActivityCalendar date={weekAgo} refreshKey={0} onChange={vi.fn()} />);
    act(() => frame(3));
    expect(container.scrollLeft).toBe(316);
    expect(pageScroll).not.toHaveBeenCalled();
    unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
