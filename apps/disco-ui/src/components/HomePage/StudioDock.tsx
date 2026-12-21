import { useLayoutEffect, useRef, useState } from 'react';

const minPreview = 340;
const minChat = 438;

type Props = {
  open: boolean;
  starting?: boolean;
  onSplitChange: (canSplit: boolean) => void;
  onClose: () => void;
  setHost: (node: HTMLDivElement | null) => void;
};

// Only the preview panel participates in dragging. The chat, current
// composer and preview iframe keep their identities across all sizes.
export function StudioDock({ open, onClose, setHost, onSplitChange, starting }: Props) {
  const dock = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [wanted, setWanted] = useState<number>();
  useLayoutEffect(() => {
    const parent = dock.current?.parentElement;
    if (!parent) return;
    const measure = () => {
      const available = parent.clientWidth;
      setWidth(available);
      onSplitChange(available >= minChat + minPreview);
    };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(parent);
    return () => watch.disconnect();
  }, [onSplitChange]);
  const overlay = width < minChat + minPreview;
  const max = width - minChat;
  const clamp = (n: number) => Math.min(max, Math.max(minPreview, Math.round(n)));
  const size = overlay ? width : clamp(wanted ?? Math.min(790, width * 0.44));
  return (
    <div
      className={`widget-studio-dock${overlay ? ' is-overlay' : ''}`}
      ref={dock}
      hidden={!open}
      style={{ width: size }}
    >
      {!overlay && (
        <hr
          tabIndex={0}
          aria-label="调整预览宽度"
          aria-controls="widget-preview"
          aria-orientation="vertical"
          aria-valuemin={minPreview}
          aria-valuemax={max}
          aria-valuenow={size}
          className="widget-studio-divider"
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const rect = dock.current?.parentElement?.getBoundingClientRect();
            if (rect?.width) setWanted(clamp(((rect.right - e.clientX) * width) / rect.width));
          }}
          onDoubleClick={() => setWanted(undefined)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            else if (e.key === 'ArrowLeft') setWanted(clamp(size + 16));
            else if (e.key === 'ArrowRight') setWanted(clamp(size - 16));
            else if (e.key === 'Home') setWanted(minPreview);
            else if (e.key === 'End') setWanted(max);
            else return;
            e.preventDefault();
          }}
        />
      )}
      <div ref={setHost} className="widget-studio-slot" id="widget-preview">
        {starting && (
          <header className="widget-studio-head" aria-busy="true">
            <strong>预览</strong>
          </header>
        )}
      </div>
    </div>
  );
}
