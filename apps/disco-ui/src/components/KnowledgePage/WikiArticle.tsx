import { theme } from 'antd';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { getDaemonUrl } from '../../config/daemon';
import { useOptionalTheme } from '../../contexts/ThemeContext';
import { occurrenceKey } from '../../utils/occurrenceKey';
import { type WikiConfig, wikiDocument } from './wikiDocument';

type Layout = { height: number; rows: number[]; slots: number[] };
type Props = Omit<WikiConfig, 'dark' | 'media'> & {
  media: Array<{ index: number; node: ReactNode }>;
  onReference: (key: string) => void;
  onFailure: () => void;
  fallback: ReactNode;
};

function randomToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
}

function isLayout(value: Layout, rows: number, slots: number) {
  const positions = (v: number[], count: number) =>
    Array.isArray(v) &&
    v.length === count &&
    v.every((n) => Number.isInteger(n) && n >= 0 && n <= value.height);
  return (
    Number.isInteger(value.height) &&
    value.height > 0 &&
    value.height < 1_000_000 &&
    positions(value.rows, rows) &&
    positions(value.slots, slots)
  );
}

export function WikiArticle(props: Props) {
  const config = useOptionalTheme();
  const dark = config?.isDark ?? false;
  const { token } = theme.useToken();
  const palette = {
    colorBgContainer: token.colorBgContainer,
    colorBgBase: token.colorBgBase,
    colorBgElevated: token.colorBgElevated,
    colorBorder: token.colorBorder,
    colorBorderSecondary: token.colorBorderSecondary,
    colorTextBase: token.colorText,
    colorTextSecondary: token.colorTextSecondary,
    colorPrimary: config?.getCurrentThemeConfig().token?.colorPrimary ?? token.colorPrimary,
    colorInfo: config?.getCurrentThemeConfig().token?.colorInfo ?? token.colorInfo,
  };
  return <Frame key={JSON.stringify([dark, palette])} {...props} dark={dark} palette={palette} />;
}

// Identity is the article version and theme. Polling and citation clicks must
// leave the frame (and an in-progress experiment) intact.
function Frame({
  markup,
  citations,
  anchors,
  media,
  dark,
  palette,
  onReference,
  onFailure,
  fallback,
}: Props & { dark: boolean; palette: Parameters<typeof wikiDocument>[3] }) {
  const [channel] = useState(randomToken);
  const frame = useRef<HTMLIFrameElement>(null);
  const images = useRef<Array<HTMLDivElement | null>>([]);
  const [layout, setLayout] = useState<Layout>();
  const sent = useRef(false);
  const hydrated = !!layout;
  const paragraphKey = occurrenceKey();
  const transmit = () => {
    const child = frame.current?.contentWindow;
    if (sent.current || !child) return;
    sent.current = true;
    const config = { markup, citations, anchors, dark, media: media.map((item) => item.index) };
    child.postMessage(
      {
        type: 'disco:visualization-document',
        id: channel,
        html: wikiDocument(config, channel, randomToken(), palette),
      },
      '*'
    );
  };
  useLayoutEffect(() => {
    function receive(event: MessageEvent) {
      if (
        !frame.current?.contentWindow ||
        event.source !== frame.current.contentWindow ||
        event.origin !== 'null'
      )
        return;
      const data = event.data;
      if (data?.type === 'disco:visualization-ready' && data.id === channel) return transmit();
      if (!sent.current || data?.channel !== channel) return;
      if (data.type === 'fallback') return onFailure();
      if (data.type === 'ref' && typeof data.key === 'string' && Object.hasOwn(citations, data.key))
        return onReference(data.key);
      if (data.type !== 'layout') return;
      if (!isLayout(data, anchors.length, media.length)) return onFailure();
      setLayout({ height: data.height, rows: data.rows, slots: data.slots });
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  });

  useLayoutEffect(() => {
    if (!hydrated || !media.length) return;
    const measure = () => {
      const heights = images.current.map((div) =>
        Math.ceil(div?.getBoundingClientRect().height ?? 0)
      );
      frame.current?.contentWindow?.postMessage({ channel, heights }, '*');
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const image of images.current) if (image) observer.observe(image);
    return () => observer.disconnect();
  }, [hydrated, channel, media.length]);

  return (
    <div style={{ position: 'relative' }}>
      {!layout && fallback}
      <iframe
        title="词条正文"
        ref={frame}
        src={getDaemonUrl().replace(/\/$/, '') + '/visualization-frame.html#' + channel}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        onLoad={transmit}
        onError={onFailure}
        style={{
          width: '100%',
          display: 'block',
          border: 0,
          background: palette?.colorBgContainer,
          colorScheme: dark ? 'dark' : 'light',
          height: layout?.height ?? 1,
          visibility: layout ? 'visible' : 'hidden',
        }}
      />
      {layout?.rows.map((top, i) => (
        <div
          key={paragraphKey(anchors[i])}
          data-kw-paragraph={i}
          aria-hidden="true"
          style={{
            position: 'absolute',
            pointerEvents: 'none',
            top,
            height: Math.max(
              1,
              (layout.rows.slice(i + 1).find((y) => y > top) ?? layout.height) - top
            ),
          }}
        />
      ))}
      {layout &&
        media.map(({ index, node }, i) => (
          <div
            key={index}
            ref={(el) => {
              images.current[i] = el;
            }}
            style={{
              position: 'absolute',
              insetInline: 0,
              top: layout.slots[i],
              display: 'flow-root',
            }}
          >
            {node}
          </div>
        ))}
    </div>
  );
}
