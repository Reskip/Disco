import {
  CloseOutlined,
  DownloadOutlined,
  LeftOutlined,
  MinusOutlined,
  PlusOutlined,
  RightOutlined,
  RotateRightOutlined,
} from '@ant-design/icons';
import { formatUploadBytes } from '@disco/core/types';
import type { ImagePreviewType } from 'antd/es/image';
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useIsolatedImagePreview } from '../hooks/useIsolatedImagePreview';
import type { ImageTransfer } from '../utils/imageTransfer';
import './PhotoViewer.css';

type Photo = {
  key: string;
  name: string;
  thumb?: string;
  article?: string;
  selectInline?: () => void;
};
type Position = { index: number; count: number; move: (to: number) => void };
const photos = new WeakMap<Element, Photo>();
const identity = (item: Photo) => (item.article ? `${item.article}/${item.key}` : item.key);

// Thumbnail buttons contribute to the same ordered lightbox without mounting
// another full-size viewer or requesting original bytes.
export function usePhotoEntry(target: RefObject<HTMLElement | null>, photo: Photo) {
  useLayoutEffect(() => {
    const el = target.current;
    if (!el) return;
    photos.set(el, photo);
    return () => {
      photos.delete(el);
    };
  }, [target, photo]);
}

// Take a snapshot in reading order when the lightbox opens. Only mounted,
// authenticated components can register. Never take resource URLs from markup.
export function usePhotoGroup(target: RefObject<HTMLElement | null>, photo: Photo) {
  const opener = useRef<HTMLElement | null>(null);
  const [selection, setSelection] = useState<{ items: Photo[]; index: number }>();
  usePhotoEntry(target, photo);
  const { items, index } = selection ?? { items: [photo], index: 0 };
  const active = items[index] ?? photo;
  const position = {
    index,
    count: items.length,
    move(to: number) {
      if (to >= 0 && to < items.length) setSelection({ items, index: to });
    },
  };
  function onOpenChange(open: boolean) {
    if (!open) {
      active.selectInline?.();
      setSelection(undefined);
      const trigger = opener.current;
      opener.current = null;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      return;
    }
    const origin = target.current;
    if (!origin) return;
    opener.current = origin.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : origin.querySelector<HTMLElement>('button,[role=button],img[tabindex]');
    const scope = (el: Element) =>
      el.closest('[data-photo-group]') ??
      el.closest('.disco-message-gallery, .disco-message-image-grid');
    const parent = scope(origin);
    const members = parent?.querySelectorAll<HTMLElement>('[data-photo]') ?? [origin];
    const distinct = new Map<string, Photo>();
    for (const el of members) {
      const entry = photos.get(el);
      if (!entry || !!entry.article !== !!photo.article || scope(el) !== parent) continue;
      if (el.closest('[hidden],[aria-hidden=true],[inert]') && el !== origin) continue;
      const key = identity(entry);
      if (!distinct.has(key) || el === origin) distinct.set(key, entry);
    }
    const key = identity(photo);
    // The main picture may already have a button in the strip. Use the
    // button's position, even when opening from the middle of the series.
    if (!distinct.has(key)) distinct.set(key, photo);
    const ordered = [...distinct.values()];
    setSelection({ items: ordered, index: ordered.findIndex((item) => identity(item) === key) });
  }
  return { active, position, open: !!selection, onOpenChange };
}

export function ImageTransferStatus({
  progress,
  failed,
  retry,
}: {
  progress?: ImageTransfer;
  failed?: boolean;
  retry: () => void;
}) {
  if (failed)
    return (
      <span className="photo-progress" role="alert">
        原图加载失败{' '}
        <button type="button" onClick={retry}>
          重试
        </button>
      </span>
    );
  const { received = 0, total } = progress ?? {};
  const percent = total ? Math.min(100, Math.floor((100 * received) / total)) : null;
  return (
    <span className="photo-progress" role="status">
      {percent === 100
        ? '正在显示原图'
        : percent !== null
          ? `${percent}% · ${formatUploadBytes(received)} / ${formatUploadBytes(total!)}`
          : received
            ? `已下载 ${formatUploadBytes(received)}`
            : '正在请求原图'}
      <progress aria-label="原图加载进度" max={100} value={percent ?? undefined} />
    </span>
  );
}

// Reuse navigation for the specialist crop comparison without losing its framing.
export function PhotoNavigation({
  position,
  zoomed,
  onReset,
  dialog = '.disco-image-preview',
}: {
  position: Position;
  zoomed: boolean;
  onReset: () => void;
  dialog?: string;
}) {
  const anchor = useRef<HTMLDivElement>(null);
  const { count, index, move } = position;
  const go = (delta: number) => {
    const to = index + delta;
    if (to < 0 || to >= count) return;
    onReset();
    move(to);
  };
  const latest = useRef({ go, zoomed });
  useLayoutEffect(() => {
    latest.current = { go, zoomed };
  });
  useEffect(() => {
    const root = anchor.current?.closest<HTMLElement>(dialog);
    if (!root || count < 2) return;
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey)
        return;
      if (e.target instanceof Element && e.target.closest('input,textarea,[contenteditable=true]'))
        return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      latest.current.go(e.key === 'ArrowRight' ? 1 : -1);
    };
    let start: Touch | undefined;
    const touch = (e: TouchEvent) => {
      start = e.touches.length === 1 && !latest.current.zoomed ? e.touches[0] : undefined;
    };
    const end = (e: TouchEvent) => {
      const from = start;
      start = undefined;
      if (!from || latest.current.zoomed || e.touches.length || e.type === 'touchcancel') return;
      const to = e.changedTouches[0];
      if (!to || from.identifier !== to.identifier) return;
      const dx = from.clientX - to.clientX;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(from.clientY - to.clientY) * 1.5)
        latest.current.go(Math.sign(dx));
    };
    let total = 0,
      last = -Infinity,
      latched = false;
    const wheel = (e: WheelEvent) => {
      const delta = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      if (e.ctrlKey || !delta || (!e.shiftKey && Math.abs(delta) <= Math.abs(e.deltaY))) return;
      if (latest.current.zoomed && dialog !== '.disco-image-preview') return;
      e.preventDefault();
      e.stopPropagation();
      if (latest.current.zoomed) return;
      if (e.timeStamp - last > 180 || total * delta < 0) {
        total = 0;
        latched = false;
      }
      last = e.timeStamp;
      total += delta * (e.deltaMode ? 16 : 1);
      if (!latched && Math.abs(total) >= 48) {
        latched = true;
        latest.current.go(Math.sign(total));
      }
    };
    root.addEventListener('wheel', wheel, { capture: true, passive: false });
    root.addEventListener('touchstart', touch, true);
    root.addEventListener('touchend', end, true);
    root.addEventListener('touchcancel', end, true);
    window.addEventListener('keydown', key, true);
    return () => {
      root.removeEventListener('wheel', wheel, true);
      root.removeEventListener('touchstart', touch, true);
      root.removeEventListener('touchend', end, true);
      root.removeEventListener('touchcancel', end, true);
      window.removeEventListener('keydown', key, true);
    };
  }, [count, dialog]);
  if (count < 2) return null;
  return (
    <div ref={anchor} className="photo-navigation">
      <button type="button" aria-label="上一张" disabled={index === 0} onClick={() => go(-1)}>
        <LeftOutlined />
      </button>
      <span aria-live="polite">
        {index + 1} / {count}
      </span>
      <button
        type="button"
        aria-label="下一张"
        disabled={index === count - 1}
        onClick={() => go(1)}
      >
        <RightOutlined />
      </button>
    </div>
  );
}

export function usePhotoPreview(
  group: ReturnType<typeof usePhotoGroup>,
  source: {
    url?: string | null;
    progress?: ImageTransfer;
    failed?: boolean;
    retry: () => void;
  }
): ImagePreviewType {
  const base = useIsolatedImagePreview();
  const { active, position, open } = group;
  const src = source.url || active.thumb;
  return {
    ...base,
    open,
    onOpenChange: (next) => {
      base.onOpenChange?.(next);
      group.onOpenChange(next);
    },
    src,
    cover: false,
    closeIcon: <CloseOutlined aria-label="关闭预览" />,
    imageRender: (image) => (
      <>
        {src && image}
        {open && position.count > 1 && <div className="photo-title">{active.name}</div>}
        {open && !source.url && <ImageTransferStatus {...source} />}
      </>
    ),
    actionsRender: (_, { actions, transform }) =>
      open && (
        <div className="photo-actions">
          <PhotoNavigation
            position={position}
            zoomed={transform.scale > 1}
            onReset={actions.onReset}
          />
          <button
            type="button"
            aria-label="缩小"
            disabled={!src || transform.scale <= 1}
            onClick={actions.onZoomOut}
          >
            <MinusOutlined />
          </button>
          <button
            type="button"
            title="适应窗口"
            aria-label="适应窗口"
            disabled={!src}
            onClick={actions.onReset}
          >
            {Math.round(transform.scale * 100)}%
          </button>
          <button
            type="button"
            aria-label="放大"
            disabled={!src || transform.scale >= 50}
            onClick={actions.onZoomIn}
          >
            <PlusOutlined />
          </button>
          <button type="button" aria-label="旋转" disabled={!src} onClick={actions.onRotateRight}>
            <RotateRightOutlined />
          </button>
          {source.url && (
            <a aria-label="下载原图" download={active.name} href={source.url}>
              <DownloadOutlined />
            </a>
          )}
        </div>
      ),
  };
}
