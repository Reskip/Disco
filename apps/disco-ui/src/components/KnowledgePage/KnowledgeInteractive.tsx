import { Alert, Button, Flex, theme } from 'antd';
import { type CSSProperties, useEffect, useId, useRef, useState } from 'react';
import { Choices, DataTable } from './InteractiveControls';
import { nonEmpty, type Of, type Props, pct, positive, valid } from './interactiveBlocks';
import { Bandwidth, Coverage, Gaps, Roofline } from './KnowledgeCharts';
import { Compare, Crop } from './KnowledgePhotos';
import { useReadingState } from './useReadingState';
import './KnowledgeInteractive.css';

function useVisible() {
  const element = useRef<HTMLElement>(null);
  const [shown, set] = useState(typeof IntersectionObserver !== 'function');
  useEffect(() => {
    if (shown || !element.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      set(true);
      observer.disconnect();
    });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [shown]);
  return { element, shown };
}

function ExplainChart({ block: b, pick }: { block: Of<'explain'>; pick: number }) {
  const values = b.items.map((item) => item.value ?? NaN);
  if (!nonEmpty(b.unit) || values.some((v) => !Number.isFinite(v) || v < 0)) return null;
  const peak = Math.max(...values);
  if (!positive(peak)) return null;
  return (
    <ul className="ki-comparison" aria-label="数值对照">
      {b.items.map(({ label }, i) => (
        <li key={label} aria-current={pick === i ? 'true' : undefined}>
          <span>{label}</span>
          <div aria-hidden="true" className="ki-track">
            <span style={{ width: pct(values[i] / peak, 1) }} />
          </div>
          <span>
            {values[i].toLocaleString('zh-CN', { maximumSignificantDigits: 15 })} {b.unit}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Explain({ block: b, stateKey }: Props<Of<'explain'>>) {
  const { token: t } = theme.useToken();
  const [label, select] = useReadingState(`${stateKey}.explain`, b.items[0].label);
  const pick = Math.max(
    0,
    b.items.findIndex((item) => item.label === label)
  );
  const item = b.items[pick];
  const steps = b.mode === 'steps';
  return (
    <Flex vertical gap={t.marginSM} style={{ overflowWrap: 'anywhere' }}>
      <div className="ki-line">
        <strong>{b.title}</strong>
        <span className="ki-note">
          {steps ? `第 ${pick + 1} / ${b.items.length} 步` : '切换对照'}
        </span>
      </div>
      <Choices
        label={b.title}
        items={b.items.map((it) => it.label)}
        sequence={steps}
        pick={pick}
        set={(i) => select(b.items[i].label)}
      />
      <ExplainChart block={b} pick={pick} />
      <div className="ki-cause" aria-live="polite" aria-atomic="true">
        <div>{item.detail}</div>
        <span aria-hidden="true">→</span>
        <div>{item.effect}</div>
      </div>
    </Flex>
  );
}

function Budget({ block: b, stateKey }: Props<Of<'budget'>>) {
  const { token: t } = theme.useToken();
  const id = useId();
  const [trial, setTrial] = useReadingState(`${stateKey}.budget`, 0);
  const part = Number.isFinite(trial) ? Math.min(b.total, Math.max(0, trial)) : 0;
  const rest = b.total - part;
  const amount = (v: number) =>
    `${v.toLocaleString('zh-CN', { maximumSignificantDigits: 10 })} ${b.unit}`;
  // Whole minutes and discrete counts stay integral. Fractional quantities
  // get finer adjustments without rounding the entire budget to an integer.
  const step = Number.isInteger(b.total) ? 1 : b.total / 100 || b.total;
  return (
    <Flex vertical gap={t.marginXS} style={{ overflowWrap: 'anywhere' }}>
      <div className="ki-line">
        <strong>{b.title}</strong>
        <span className="ki-note">合计 {amount(b.total)}</span>
      </div>
      <div
        className="ki-track ki-travel"
        aria-hidden="true"
        style={{
          justifyContent: 'flex-start',
          background: b.total ? t.colorPrimary : t.colorFillTertiary,
        }}
      >
        <span style={{ width: b.total ? pct(part, b.total) : 0 }} />
      </div>
      <div className="ki-line">
        <label htmlFor={id}>
          {b.partLabel.includes('假设') ? b.partLabel : `假设${b.partLabel}`}
        </label>
        <b>{amount(part)}</b>
      </div>
      <input
        id={id}
        type="range"
        min={0}
        max={b.total}
        disabled={!b.total}
        step={step}
        value={part}
        aria-valuetext={amount(part)}
        onChange={(e) => setTrial(e.currentTarget.valueAsNumber)}
      />
      <div className="ki-line">
        <span aria-live="polite" aria-atomic="true">
          {b.restLabel} <strong className="ki-value">{amount(rest)}</strong>
        </span>
        <Button type="link" size="small" disabled={!part} onClick={() => setTrial(0)}>
          恢复假设
        </Button>
      </div>
    </Flex>
  );
}

function Panel({ block: b, stateKey, shown }: Props & { shown: boolean }) {
  switch (b.kind) {
    case 'explain':
      return <Explain block={b} stateKey={stateKey} />;
    case 'budget':
      return <Budget block={b} stateKey={stateKey} />;
    case 'crop':
      return <Crop block={b} stateKey={stateKey} shown={shown} />;
    case 'compare':
      return <Compare block={b} stateKey={stateKey} shown={shown} />;
    case 'gaps':
      return <Gaps block={b} stateKey={stateKey} />;
    case 'bandwidth':
      return <Bandwidth block={b} stateKey={stateKey} />;
    case 'roofline':
      return <Roofline block={b} stateKey={stateKey} />;
    case 'coverage':
      return <Coverage block={b} stateKey={stateKey} shown={shown} />;
    case 'table':
      return <DataTable block={b} />;
  }
}

export function KnowledgeInteractive({ block, stateKey }: Props) {
  const { token: t } = theme.useToken();
  const { element, shown } = useVisible();
  if (!valid(block)) return <Alert type="warning" title="演示数据不完整，暂时无法展示。" />;
  return (
    <figure
      ref={element}
      data-interactive={block.kind}
      className="ki-figure"
      style={
        {
          '--ki-highlight': t.colorPrimaryText,
          '--ki-gold': t.colorPrimary,
          '--ki-muted': t.colorTextSecondary,
          '--ki-rule': t.colorBorderSecondary,
          '--ki-fill': t.colorFillTertiary,
          '--ki-tone': t.cyan,
          '--ki-white': t.colorWhite,
          '--ki-overlay': t.colorBgMask,
          '--ki-shade': t.colorBgSpotlight,
          '--ki-shadow': t.boxShadow,
          '--ki-focus': t.colorPrimaryBg,
          color: t.colorText,
          fontSize: t.fontSize,
          margin: `${t.marginMD}px 0`,
        } as CSSProperties
      }
    >
      <div
        className="ki-panel"
        style={{ background: t.colorFillQuaternary, borderRadius: t.borderRadiusLG }}
      >
        <Panel key={stateKey} block={block} stateKey={stateKey} shown={shown} />
      </div>
      {block.caption && (
        <figcaption className="ki-note" style={{ marginTop: t.marginXS }}>
          {block.caption}
        </figcaption>
      )}
    </figure>
  );
}
