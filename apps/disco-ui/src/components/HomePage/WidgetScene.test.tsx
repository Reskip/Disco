import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearViewOwner, peekView, setViewOwner } from '../../utils/viewCache';
import { blankCard } from './homeLayout';
import { PreviewMode, WidgetScene } from './WidgetScene';

vi.mock('../../config/daemon', () => ({ getDaemonUrl: () => 'https://example.org' }));
const card = { ...blankCard([]), name: '预览', ui: 'return "test"', view: { props: {} } };
let intersection: (batch: { isIntersecting: boolean }[]) => void;
let resize: () => void;
let worker: (event: { data: object }) => void;
let frame: (event: { data: object }) => void;
const posted = vi.fn();
const connect = () => {
  const iframe = screen.getByTitle('预览') as HTMLIFrameElement;
  vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});
  fireEvent.load(iframe);
  act(() => {
    frame({ data: { size: true, width: 480, height: 210 } });
    worker({ data: { loaded: true } });
    worker({ data: { html: '<button>test</button>' } });
  });
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: typeof intersection) {
        intersection = cb;
      }
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: typeof resize) {
        resize = cb;
      }
      observe() {}
      disconnect() {}
    }
  );
  vi.stubGlobal(
    'Worker',
    class {
      set onmessage(cb: typeof worker) {
        worker = cb;
      }
      postMessage() {}
      terminate() {}
    }
  );
  vi.stubGlobal(
    'MessageChannel',
    class {
      port1 = {
        set onmessage(cb: typeof frame) {
          frame = cb;
        },
        postMessage: posted,
        close() {},
      };
      port2 = {};
    }
  );
});
afterEach(() => {
  cleanup();
  clearViewOwner();
  posted.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
describe('widget frame lifecycle', () => {
  it('starts on opening the editor even if no intersection arrives and waits for a measured frame', () => {
    const feedback = vi.fn();
    const view = (hidden: boolean) => (
      <div hidden={hidden}>
        <PreviewMode.Provider value="dark">
          <WidgetScene card={card} feedback={feedback} />
        </PreviewMode.Provider>
      </div>
    );
    const { rerender } = render(view(true));
    expect(screen.getByTitle('预览').getAttribute('src')).toBeNull();
    act(() => vi.advanceTimersByTime(20000));
    rerender(view(false));
    act(() => resize());
    expect(screen.getByTitle('预览').getAttribute('src')).toContain('/widget-scene.html');
    connect();
    expect(feedback).toHaveBeenLastCalledWith({ issue: 'pending', controls: 0 });
    act(() => frame({ data: { issue: 'ready', controls: 4 } }));
    act(() => vi.advanceTimersByTime(30000));
    expect(feedback).toHaveBeenLastCalledWith({ issue: 'ready', controls: 4 });
    expect(screen.queryByText('重新加载控件')).toBeNull();
  });
  it('uses the newest observation when the browser reports hidden and visible together on the home page', () => {
    render(<WidgetScene card={card} />);
    expect(screen.getByTitle('预览').getAttribute('src')).toBeNull();
    act(() => intersection([{ isIntersecting: false }, { isIntersecting: true }]));
    expect(screen.getByTitle('预览').getAttribute('src')).toContain('/widget-scene.html');
  });
  it('displays the first frame while a cold browser loads the worker, never in the editor', () => {
    setViewOwner('daemon', 'tenant', 'A');
    const firstFrame = { html: '<output>0</output>', dark: true };
    const cold = render(<WidgetScene card={{ ...card, firstFrame }} />);
    act(() => intersection([{ isIntersecting: true }]));
    connect();
    expect(posted.mock.calls[0][0]).toMatchObject({ placeholder: true, html: firstFrame.html });
    expect(posted.mock.calls[1][0]).toMatchObject({ html: '<button>test</button>' });
    cold.unmount();
    posted.mockClear();
    render(
      <PreviewMode.Provider value="dark">
        <WidgetScene card={{ ...card, firstFrame }} />
      </PreviewMode.Provider>
    );
    connect();
    expect(posted.mock.calls[0][0]).not.toHaveProperty('placeholder');
  });
  it('restores a measured frame through the sandbox, retaining the iframe and isolating accounts', () => {
    setViewOwner('daemon', 'tenant', 'A');
    const live = render(<WidgetScene card={card} />);
    act(() => intersection([{ isIntersecting: true }]));
    connect();
    const cached = '<button>last display</button>';
    act(() => frame({ data: { issue: 'ready', controls: 1, html: cached } }));
    const key = 'home:scene:1:' + card.id + ':dark';
    expect(peekView(key)).toBe(cached);
    live.unmount();
    posted.mockClear();
    const { rerender } = render(<WidgetScene card={{ ...card, ui: undefined, view: undefined }} />);
    act(() => intersection([{ isIntersecting: true }]));
    const iframe = screen.getByTitle('预览') as HTMLIFrameElement;
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});
    fireEvent.load(iframe);
    act(() => frame({ data: { size: true, width: 480, height: 210 } }));
    expect(posted).toHaveBeenCalledWith(
      expect.objectContaining({ html: cached, placeholder: true })
    );
    act(() => frame({ data: { issue: 'ready', controls: 1, placeholder: true } }));
    expect(document.querySelector('.ant-spin')).toBeNull();
    expect(screen.queryByText('last display')).toBeNull();
    rerender(<WidgetScene card={card} />);
    expect(screen.getByTitle('预览')).toBe(iframe);
    expect(document.querySelector('.ant-spin')).toBeNull();
    setViewOwner('daemon', 'tenant', 'B');
    expect(peekView(key)).toBeUndefined();
    act(() => frame({ data: { issue: 'ready', controls: 1, html: cached } }));
    expect(peekView(key)).toBeUndefined();
  });
  it('recovers once, rejects stale frames and lets the user retry after a missing paint receipt', () => {
    const feedback = vi.fn();
    render(
      <PreviewMode.Provider value="light">
        <WidgetScene card={card} feedback={feedback} />
      </PreviewMode.Provider>
    );
    connect();
    const stale = frame;
    act(() => vi.advanceTimersByTime(8001));
    expect(screen.getByTitle('预览').dataset.attempt).toBe('1');
    act(() => stale({ data: { issue: 'ready', controls: 1 } }));
    act(() => vi.advanceTimersByTime(8001));
    expect(feedback).toHaveBeenLastCalledWith({ issue: 'error', controls: 0 });
    fireEvent.click(screen.getByText('重新加载控件'));
    expect(feedback).toHaveBeenLastCalledWith({ issue: 'pending', controls: 0 });
    connect();
    act(() => frame({ data: { issue: 'ready', controls: 2 } }));
    expect(feedback).toHaveBeenLastCalledWith({ issue: 'ready', controls: 2 });
  });
});
