import type { HomeWidget } from '@disco/core/types';
import { Button, Spin, theme } from 'antd';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { widgetPalette } from './widgetPalette';
import { discoTheme, useOptionalTheme } from '../../contexts/ThemeContext';
import { peekView, readView, viewScope, writeView } from '../../utils/viewCache';
export const PreviewMode = createContext<'dark' | 'light' | undefined>(undefined);

import { getDaemonUrl } from '../../config/daemon';

export type SceneFeedback = {
  issue: 'ready' | 'overflow' | 'error' | 'blank' | 'pending';
  controls: number;
};
export function WidgetScene({
  card,
  feedback,
}: {
  card: HomeWidget & { firstFrame?: { html: string; dark: boolean } };
  feedback?: (result: SceneFeedback) => void;
}) {
  const preview = useContext(PreviewMode);
  const studio = preview !== undefined;
  const app = useOptionalTheme();
  const dark = preview ? preview === 'dark' : (app?.isDark ?? true);
  const t = theme.getDesignToken(
    preview && !(preview === 'dark' && app?.themeMode === 'custom')
      ? discoTheme(preview)
      : (app?.getCurrentThemeConfig() ?? discoTheme('dark'))
  );
  const frame = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<'loading' | 'problem' | 'ready'>('loading');
  const [attempt, retry] = useState(0);
  const latest = useRef(feedback);
  latest.current = feedback;
  const palette = JSON.stringify(widgetPalette(t, dark));
  const props = JSON.stringify(card.view?.props ?? {});
  const id = card.id;
  const code = card.ui;
  const scope = studio ? undefined : viewScope();
  const channel = useRef<MessagePort | null>(null);
  const startFrame = useRef(card.firstFrame);
  const update = useRef<() => void>(() => {});
  const inputs = useRef({ palette, props, dark, code });
  useEffect(() => {
    inputs.current = { palette, props, dark, code };
    update.current();
  }, [palette, props, dark, code]);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    setStatus('loading');
    latest.current?.({ issue: 'pending', controls: 0 });
    let worker: Worker | undefined,
      live = true,
      visible = false,
      started = false,
      confirmed = false,
      loaded = false,
      waiting = false,
      queued = false;
    let width = 0,
      height = 0,
      timer = 0,
      deadline = 0,
      startup = 0;
    const queue: string[] = [];
    const cacheKey = (dark: boolean) => 'home:scene:1:' + id + ':' + (dark ? 'dark' : 'light');
    // A snapshot is display-only. Send it back through the same isolated
    // sanitiser as a live frame, never mount HTML or cached code in the app.
    const initialKey = cacheKey(inputs.current.dark);
    const initial = startFrame.current;
    let cached =
      scope &&
      (peekView<string>(initialKey) ??
        (initial?.dark === inputs.current.dark ? initial.html : undefined));
    let placeholder = false;
    let drawn = false;
    let capture = true;
    let renderer = inputs.current.code;
    let sent = inputs.current;
    const restore = () => {
      if (
        drawn ||
        placeholder ||
        !live ||
        !cached ||
        scope !== viewScope() ||
        !width ||
        !height ||
        initialKey !== cacheKey(inputs.current.dark)
      )
        return;
      channel.current?.postMessage({
        html: cached,
        placeholder: true,
        palette: JSON.parse(inputs.current.palette),
      });
      cached = undefined;
      placeholder = true;
    };
    if (scope && !cached)
      void readView<string>(initialKey).then((html) => {
        if (typeof html !== 'string' || html.length > 128000) return;
        cached = html;
        restore();
      });
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const stop = () => {
      clearTimeout(timer);
      clearTimeout(deadline);
      clearTimeout(startup);
      channel.current?.close();
      channel.current = null;
      worker?.terminate();
      worker = undefined;
    };
    const fail = () => {
      if (!live) return;
      live = false;
      stop();
      // A transient frame or worker load failure gets one fresh connection.
      // Never restart an interactive scene after it has been shown.
      if (!confirmed && attempt % 2 === 0) {
        retry(attempt + 1);
        return;
      }
      setStatus('problem');
      latest.current?.({ issue: 'error', controls: 0 });
    };
    const paint = (action = '') => {
      if (!live || !visible || document.hidden) return;
      if (action && queue.length < 16 && (renderer || placeholder)) queue.push(action);
      if (!renderer) return;
      if (waiting) {
        queued = true;
        return;
      }
      clearTimeout(timer);
      try {
        if (!worker) {
          worker = new Worker(new URL('./widget-scene.ts', import.meta.url), { type: 'module' });
          const activeWorker = worker;
          worker.onerror = () => {
            if (worker === activeWorker) fail();
          };
          worker.onmessageerror = fail;
          worker.onmessage = ({ data }) => {
            if (worker !== activeWorker) return;
            if (!live || data.error) {
              fail();
              return;
            }
            if (data.loaded) {
              loaded = true;
              paint();
              return;
            }
            clearTimeout(deadline);
            waiting = false;
            if (sent === inputs.current && width && height) {
              drawn = true;
              channel.current?.postMessage({
                html: data.html,
                palette: JSON.parse(sent.palette),
                capture: !!scope && capture,
              });
              capture = false;
            }
            if (queued || queue.length) {
              queued = false;
              paint();
            } else if (data.tick) timer = window.setTimeout(() => paint(), data.tick);
          };
        }
        // Download/compile has its own budget. Start the execution watchdog only after both endpoints are ready.
        if (!loaded || !width || !height) return;
        waiting = true;
        deadline = window.setTimeout(fail, 4000);
        sent = inputs.current;
        worker.postMessage({
          ui: renderer,
          width,
          height,
          dark: inputs.current.dark,
          props: JSON.parse(inputs.current.props),
          event: queue.shift() ?? '',
          reduceMotion: motion.matches,
        });
      } catch {
        fail();
      }
    };
    update.current = () => {
      capture = true;
      if (renderer !== inputs.current.code) {
        // Upgrade a cached frame in place, without clearing it or restarting
        // the sandbox document when the real definition arrives.
        clearTimeout(deadline);
        clearTimeout(timer);
        worker?.terminate();
        worker = undefined;
        if (renderer) queue.length = 0;
        waiting = false;
        loaded = false;
        queued = false;
        renderer = inputs.current.code;
        confirmed = false;
        clearTimeout(startup);
        startup = 0;
      }
      refresh();
    };
    const connect = () => {
      if (!live || !started || !el.contentWindow) return;
      channel.current?.close();
      const { port1, port2 } = new MessageChannel();
      channel.current = port1;
      port1.onmessageerror = fail;
      port1.onmessage = ({ data }) => {
        if (!live || channel.current !== port1) return;
        if (data.size) {
          width = data.width;
          height = data.height;
          restore();
          paint();
        } else if (data.issue) {
          if (data.issue === 'error') {
            fail();
            return;
          }
          if (data.placeholder) {
            if (!studio && data.issue === 'ready' && !confirmed) {
              setStatus('ready');
              if (!renderer) {
                clearTimeout(startup);
                startup = 0;
              }
            }
            return;
          }
          if (
            scope &&
            scope === viewScope() &&
            data.issue === 'ready' &&
            typeof data.html === 'string' &&
            data.html.length <= 128000 &&
            sent === inputs.current
          ) {
            void writeView(cacheKey(sent.dark), data.html);
          }
          confirmed = true;
          clearTimeout(startup);
          startup = 0;
          setStatus('ready');
          latest.current?.({ issue: data.issue, controls: data.controls });
        } else if (data.action) paint(data.action);
      };
      el.contentWindow.postMessage('disco-widget-connect', '*', [port2]);
    };
    // The editor can mount inside a closed dock or at scale(0). A viewport
    // intersection is not a reliable signal that the preview is ready to start.
    // Keep lazy loading for the many offscreen cards on the homepage.
    const refresh = () => {
      if (!live) return;
      if (studio) visible = !el.closest('[hidden]');
      if (!visible || document.hidden) {
        clearTimeout(timer);
        clearTimeout(startup);
        startup = 0;
        return;
      }
      if (!confirmed && !startup) {
        // Include handshake, size, VM boot and the first actual paint receipt.
        startup = window.setTimeout(() => {
          if (!renderer && !studio && !cached) {
            // The cached shell is waiting on an authenticated data request.
            startup = 0;
            return;
          }
          fail();
        }, 8000);
      }
      if (!started) {
        started = true;
        el.src = getDaemonUrl().replace(/\/$/u, '') + '/widget-scene.html?v=3';
      }
      paint();
    };
    document.addEventListener('visibilitychange', refresh);
    motion.addEventListener('change', refresh);
    el.addEventListener('load', connect);
    el.addEventListener('error', fail);
    const observer = studio
      ? new ResizeObserver(refresh)
      : new IntersectionObserver((entries) => {
          // A single delivery can contain both the hidden and visible states.
          const last = entries.at(-1);
          if (!last) return;
          visible = last.isIntersecting;
          refresh();
        });
    observer.observe(el);
    refresh();
    return () => {
      live = false;
      update.current = () => {};
      stop();
      el.removeEventListener('load', connect);
      el.removeEventListener('error', fail);
      document.removeEventListener('visibilitychange', refresh);
      motion.removeEventListener('change', refresh);
      observer.disconnect();
    };
  }, [id, scope, attempt, studio]);
  return (
    <section className="home-extra home-scene">
      <iframe
        key={attempt}
        data-attempt={attempt}
        title={card.name}
        ref={frame}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        style={{
          width: '100%',
          height: '100%',
          border: 0,
          display: status === 'problem' ? 'none' : 'block',
        }}
      />
      {status !== 'ready' && (
        <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>
          {status === 'loading' ? (
            <Spin size="small" />
          ) : (
            <Button
              onClick={() => {
                setStatus('loading');
                retry((v) => v + 2 - (v % 2));
              }}
            >
              重新加载控件
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
