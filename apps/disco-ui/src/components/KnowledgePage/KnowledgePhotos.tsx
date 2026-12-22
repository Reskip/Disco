import { ExpandOutlined } from '@ant-design/icons';
import { Button, Flex, Modal, Spin, theme } from 'antd';
import { type CSSProperties, type ReactNode, useState } from 'react';
import { ImageTransferStatus, PhotoNavigation } from '../PhotoViewer';
import { Choices } from './InteractiveControls';
import { type Asset, type Box, type Of, type Props, pct, ratioText } from './interactiveBlocks';
import { useImageUrl } from './useImageUrl';
import { useReadingState } from './useReadingState';
export function Pending({ failed }: { failed?: boolean }) {
  return (
    <div className="ki-wait">{failed ? <span>图片暂不可用</span> : <Spin size="small" />}</div>
  );
}

function PaintedPhoto({
  url,
  alt,
  origin,
  box,
  frame,
}: {
  url: string;
  alt: string;
  origin: [number, number];
  box: Box;
  frame?: Box;
}) {
  const [x, y, w, h] = box;
  return (
    <span className="ki-photo" style={{ aspectRatio: `${w}/${h}` }}>
      <img
        src={url}
        alt={alt}
        draggable={false}
        style={{
          width: pct(origin[0], w),
          height: pct(origin[1], h),
          left: pct(-x, w),
          top: pct(-y, h),
        }}
      />
      {frame && (
        <span
          className="ki-frame"
          style={{
            left: pct(frame[0], w),
            top: pct(frame[1], h),
            width: pct(frame[2], w),
            height: pct(frame[3], h),
          }}
        />
      )}
    </span>
  );
}

// Enlarge a crop using the same pixel rectangle as its preview, never stretching
// the whole frame to fill the preview. Large images are fetched on demand only.
export function Lightbox({
  asset,
  thumb,
  children,
  onClose,
  index = 0,
  move,
}: {
  index?: number;
  move?: (i: number) => void;
  asset: Asset;
  thumb: string;
  children?: (src: string, zoom: boolean) => ReactNode;
  onClose: () => void;
}) {
  const large = useImageUrl(asset, true, true);
  const { token: t } = theme.useToken();
  const [zoom, set] = useState(false);
  const src = large.url ?? thumb;
  return (
    <Modal
      className="photo-comparison"
      title={asset.caption}
      centered
      open
      transitionName=""
      maskTransitionName=""
      width={960}
      footer={null}
      onCancel={onClose}
    >
      <div
        style={
          {
            maxHeight: '68dvh',
            overflow: 'auto',
            '--ki-white': t.colorWhite,
            '--ki-overlay': t.colorBgMask,
          } as CSSProperties
        }
      >
        {children ? (
          children(src, zoom)
        ) : (
          <img
            alt={asset.caption}
            src={src}
            style={{
              display: 'block',
              margin: 'auto',
              maxWidth: zoom ? 'none' : '100%',
              maxHeight: zoom ? 'none' : '65dvh',
            }}
          />
        )}
      </div>
      <Flex wrap align="center" justify="center" gap={8}>
        {move && (
          <PhotoNavigation
            dialog=".photo-comparison"
            position={{ index, count: 2, move }}
            zoomed={zoom}
            onReset={() => set(false)}
          />
        )}
        <Button type="link" onClick={() => set(!zoom)}>
          {zoom ? '适应窗口' : '放大'}
        </Button>
        {!large.url && <ImageTransferStatus {...large} />}
      </Flex>
    </Modal>
  );
}

export function Crop({ block: b, stateKey, shown }: Props<Of<'crop'>> & { shown: boolean }) {
  const [idx, set] = useReadingState(stateKey, 1);
  const [focus, open] = useState<number>();
  const thumb = useImageUrl(b.original, shown, false);
  const [x, y, r, d] = b.extent,
    [w, h] = b.origin,
    cw = r - x,
    ch = d - y;
  const ratio = ratioText(cw, ch);
  const scale = Math.min(w / cw, h / ch);
  const wide = Math.min(w, Math.round(cw * scale)),
    high = Math.min(h, Math.round(ch * scale));
  const original: Box = [0, 0, w, h];
  const centered = Math.floor((w - cw) / 2);
  const boxes: Box[] = [
    original,
    [Math.floor((w - wide) / 2), Math.floor((h - high) / 2), wide, high],
    [centered, y, cw, ch],
    [x, y, cw, ch],
  ];
  const pick = boxes[idx] ? idx : 1;
  const target = boxes[pick];
  const labels = ['原幅', `${wide === w ? '全宽' : '全高'} ${ratio}`, '同宽居中', `成片 ${ratio}`];
  const info = [
    `原幅 ${w} × ${h}`,
    `${['原幅', '示意', '示意', '成片'][pick]} ${target[2]} × ${target[3]}`,
  ];
  const scene = (i: number, src: string) => (
    <PaintedPhoto
      url={src}
      origin={b.origin}
      box={i === 0 ? original : target}
      frame={i === 0 && pick !== 0 ? target : undefined}
      alt={i === 0 ? b.original.caption : labels[pick]}
    />
  );
  const aspect = [w / h, target[2] / target[3]];
  return (
    <>
      <div className="ki-pair">
        {info.map((label, i) => (
          <div
            key={i === 0 ? 'original' : 'result'}
            style={{ flex: aspect[i], maxWidth: aspect[i] * 430, minWidth: 0 }}
          >
            <button
              className="ki-picture"
              type="button"
              disabled={!thumb.url}
              aria-label={`放大查看 · ${i === 0 ? '原图' : labels[pick]}`}
              onClick={() => open(i)}
              style={{ aspectRatio: String(aspect[i]) }}
            >
              {thumb.url ? (
                <>
                  {scene(i, thumb.url)}
                  <ExpandOutlined />
                </>
              ) : (
                <Pending failed={thumb.failed} />
              )}
            </button>
            <div className="ki-note">{label}</div>
          </div>
        ))}
      </div>
      <Flex vertical align="center" gap={10}>
        <Choices label="比较取景" items={labels} pick={pick} set={set} />
        <div aria-live="polite" className="ki-note">
          左裁 {target[0]} px · 右裁 {w - target[0] - target[2]} px
          {pick === 3 &&
            x !== centered &&
            ` · 比同宽居中框向${x < centered ? '左' : '右'}移 ${Math.abs(centered - x)} px`}
        </div>
      </Flex>
      {focus !== undefined && thumb.url && (
        <Lightbox
          index={focus}
          move={open}
          asset={focus === 0 ? b.original : { ...b.original, caption: labels[pick] }}
          thumb={thumb.url}
          onClose={() => open(undefined)}
        >
          {(src, zoom) => (
            <div
              style={{
                margin: 'auto',
                width: zoom ? 'max(100%, 1080px)' : `min(100%, ${65 * aspect[focus]}dvh)`,
              }}
            >
              {scene(focus, src)}
            </div>
          )}
        </Lightbox>
      )}
    </>
  );
}

export function Compare({ block: b, stateKey, shown }: Props<Of<'compare'>> & { shown: boolean }) {
  const [split, set] = useReadingState(stateKey, 50);
  const before = useImageUrl(b.before, shown, false);
  const after = useImageUrl(b.after, shown, false);
  const [focus, open] = useState<number>();
  const selected = focus === 0 ? before.url : after.url;
  return (
    <>
      <div className="ki-compare" style={{ aspectRatio: b.size.join('/') }}>
        {before.url && after.url ? (
          <>
            <img src={after.url} alt={b.after.caption} />
            <img
              src={before.url}
              alt={b.before.caption}
              style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
            />
            {split > 20 && <span style={{ left: 8 }}>原片</span>}
            {split < 80 && <span style={{ right: 8 }}>精修</span>}
            {split > 0 && split < 100 && (
              <div className="ki-divider" style={{ left: `${split}%` }} />
            )}
            <input
              type="range"
              min={0}
              max={100}
              value={split}
              aria-label="原片所占宽度"
              aria-valuetext={`左侧原片 ${split}%，右侧精修 ${100 - split}%`}
              onChange={(e) => set(e.currentTarget.valueAsNumber)}
            />
          </>
        ) : (
          <Pending failed={before.failed || after.failed} />
        )}
      </div>
      <Flex wrap justify="center" align="center" gap={8}>
        <Choices
          label="同取景对比"
          items={['原片', '对比', '精修']}
          pick={split === 100 ? 0 : split === 0 ? 2 : 1}
          set={(i) => set([100, 50, 0][i])}
        />
        <Flex>
          <Button type="link" disabled={!before.url} onClick={() => open(0)}>
            放大原片
          </Button>
          <Button type="link" disabled={!after.url} onClick={() => open(1)}>
            放大精修
          </Button>
        </Flex>
      </Flex>
      {focus !== undefined && selected && (
        <Lightbox
          index={focus}
          move={before.url && after.url ? open : undefined}
          asset={focus === 0 ? b.before : b.after}
          thumb={selected}
          onClose={() => open(undefined)}
        />
      )}
    </>
  );
}
