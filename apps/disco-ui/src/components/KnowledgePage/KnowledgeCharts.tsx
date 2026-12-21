import { DownOutlined, ExpandOutlined, RightOutlined } from '@ant-design/icons';
import { Alert, Button, Flex, Input, theme } from 'antd';
import { useId, useState } from 'react';
import { Choices, DataTable } from './InteractiveControls';
import {
  type Asset,
  asset,
  count,
  n,
  nonEmpty,
  type Of,
  type Props,
  pct,
  positive,
} from './interactiveBlocks';
import { Lightbox, Pending } from './KnowledgePhotos';
import { useImageUrl } from './useImageUrl';
import { useReadingState } from './useReadingState';
export function Roofline({ block: b, stateKey }: Props<Of<'roofline'>>) {
  const [current, set] = useReadingState(stateKey, { pick: 0, bw: b.bandwidth });
  const pick = b.examples[current.pick] ? current.pick : 0;
  const bw = current.bw;
  const intensity = b.examples[pick].intensity;
  const ceiling = bw * intensity,
    limit = Math.min(b.peak, ceiling);
  const rate = (x: number) => (x < 1 ? `${n(1000 * x)} GFLOP/s` : `${n(x)} TFLOP/s`);
  const { token: t } = theme.useToken();
  return (
    <Flex vertical gap={t.marginSM}>
      <div className="ki-line">
        <strong>带宽与算力的共同上限</strong>
        <Choices
          label="选择算例"
          items={b.examples.map((e) => e.label)}
          pick={pick}
          set={(i) => set({ bw, pick: i })}
        />
      </div>
      <label>
        <span className="ki-line">
          <span>持续显存带宽</span>
          <b>{n(bw)} TB/s</b>
        </span>
        <input
          type="range"
          min={b.min}
          max={b.max}
          step={b.step}
          value={bw}
          aria-label="持续显存带宽（TB/s）"
          aria-valuetext={`${n(bw)} TB/s`}
          onChange={(e) => set({ pick, bw: e.currentTarget.valueAsNumber })}
        />
      </label>
      <div className="ki-cut">
        <div className="ki-note">
          {n(bw)} TB/s × {Number(intensity.toPrecision(6))} FLOP/B ≈ {rate(ceiling)}
        </div>
        {[ceiling, b.peak].map((value, i) => (
          <div key={i === 0 ? 'memory' : 'peak'}>
            <div className="ki-line">
              <span>{i === 0 ? '带宽允许的吞吐量' : '计算峰值'}</span>
              <b>{rate(value)}</b>
            </div>
            <div className="ki-track">
              <span
                style={{
                  width: pct(value, Math.max(ceiling, b.peak)),
                  background: value === limit ? t.colorPrimary : undefined,
                }}
              />
            </div>
          </div>
        ))}
      </div>
      <div className="ki-line">
        <div aria-live="polite">
          <strong className="ki-value">{rate(limit)}</strong> 理论上限 ·{' '}
          {ceiling < b.peak ? '受带宽限制' : ceiling > b.peak ? '受算力限制' : '两者相等'}
          <div className="ki-note">
            同精度假设峰值的 {n((limit / b.peak) * 100, limit < 1 ? 3 : 2)}%
          </div>
        </div>
        <Button type="link" size="small" onClick={() => set({ bw: b.bandwidth, pick: 0 })}>
          恢复算例
        </Button>
      </div>
    </Flex>
  );
}
export function Gaps({ block: b, stateKey }: Props<Of<'gaps'>>) {
  const [expanded, setExpanded] = useReadingState(stateKey + '-rows', false);
  const longest = b.gaps.reduce((a, c) => (a.duration < c.duration ? c : a));
  const [choice, set] = useReadingState(stateKey, {
    pick: b.selected ?? longest.gap,
    pause: false,
  });
  const gap = b.gaps.find((g) => g.gap === choice.pick) ?? longest;
  const stop = b.pauseSeconds;
  const paused = choice.pause && stop < gap.duration;
  const moving = gap.duration - (paused ? stop : 0);
  const { token: t } = theme.useToken();
  const pauseLabel = stop % 60 === 0 ? `假设停车 ${stop / 60} 分钟` : `假设停车 ${stop} 秒`;
  return (
    <Flex vertical gap={t.marginSM}>
      <div className="ki-line">
        <strong>{b.gaps.length} 个缺口的持续时间</strong>
        <span className="ki-note">按记录顺序排列</span>
      </div>
      <fieldset className="ki-gaps" aria-label="选择定位缺口">
        {b.gaps.map((g) => (
          <button
            type="button"
            key={g.gap}
            aria-pressed={gap.gap === g.gap}
            onClick={() => set({ pick: g.gap, pause: paused && g.duration > stop })}
            aria-label={`第 ${g.gap} 号缺口，时长 ${n(g.duration, 3)} 秒`}
          >
            <span style={{ height: pct(0.75 * g.duration, longest.duration) }} />
            {g.gap}
          </button>
        ))}
      </fieldset>
      <div aria-live="polite" className="ki-cut">
        <div className="ki-line">
          <b>
            缺口 {gap.gap}　{gap.times.join(' – ')} UTC
          </b>
          <span className="ki-note">补入 {n(gap.added, 0)} 个点</span>
        </div>
        <div className="ki-note">相邻两次定位间隔 {n(gap.duration, 3)} 秒</div>
      </div>
      <Choices
        label="行程假设"
        items={['全程匀速', pauseLabel]}
        pick={paused ? 1 : 0}
        disabled={stop >= gap.duration ? 1 : undefined}
        set={(i) => set({ pick: gap.gap, pause: !!i })}
      />
      <div aria-live="polite">
        <div className="ki-track ki-travel">
          {paused && (
            <span style={{ background: t.colorPrimary, width: pct(stop, gap.duration) }} />
          )}
        </div>
        <div className="ki-line">
          <span>行驶 {n(moving, 3)} 秒</span>
          <span style={{ color: t.colorPrimaryText }}>停留 {paused ? stop : 0} 秒</span>
        </div>
        <div className="ki-note">
          {n(gap.km, 6)} km ÷ {n(moving, 3)} s × 3,600
        </div>
        行驶均速 <strong className="ki-value">≈ {n((gap.km * 3600) / moving)} km/h</strong>
        {paused && (
          <span className="ki-note"> · 全程均速 {n((gap.km * 3600) / gap.duration)} km/h</span>
        )}
        <div className="ki-note">
          {gap.duration <= stop
            ? '缺口时间不足，无法模拟本次停车。'
            : paused
              ? '金色表示假设的停车时间，实际停留情况未知。'
              : '全程均速按两次定位之间的总时长计算。'}
        </div>
      </div>
      <Button
        type="link"
        size="small"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? '收起' : '展开'}缺口表（{b.gaps.length}）
      </Button>
      {expanded && (
        <DataTable
          block={{
            version: 1,
            kind: 'table',
            columns: ['缺口', '时段（UTC）', '秒', '千米', '均速（km/h）', '补点'],
            rows: b.gaps.map((g) => [
              String(g.gap),
              g.times.join(' – '),
              String(g.duration),
              String(g.km),
              n((g.km * 3600) / g.duration),
              String(g.added),
            ]),
          }}
        />
      )}
    </Flex>
  );
}

function RouteMap({ image, shown }: { image: Asset; shown: boolean }) {
  const thumb = useImageUrl(image, shown, false);
  const [large, set] = useState(false);
  return (
    <>
      <button
        type="button"
        className="ki-picture"
        disabled={!thumb.url}
        aria-label={`放大查看 · ${image.caption}`}
        onClick={() => set(true)}
      >
        {thumb.url ? (
          <>
            <img src={thumb.url} alt={image.caption} style={{ width: '100%', display: 'block' }} />
            <ExpandOutlined />
          </>
        ) : (
          <Pending failed={thumb.failed} />
        )}
      </button>
      <div className="ki-note">{image.caption}</div>
      {large && thumb.url && (
        <Lightbox asset={image} thumb={thumb.url} onClose={() => set(false)} />
      )}
    </>
  );
}
function routeRows(block: Of<'coverage'>, reverse: boolean) {
  const { edges } = block;
  const key = (i: number) => JSON.stringify([edges[i], edges[i + 1]].sort());
  const seen = new Set(block.covered.map(key));
  const first = edges.slice(1).map((to, i) => {
    const added = !seen.has(key(i));
    seen.add(key(i));
    return { from: edges[i], to, added };
  });
  const visits = reverse
    ? first
        .slice()
        .reverse()
        .map((r) => ({ from: r.to, to: r.from, added: false }))
    : first;
  const added = first.filter((r) => r.added).length;
  return { visits, added };
}

function CoverageSnapshot({
  block,
  added,
  reverse,
}: {
  block: Of<'coverage'>;
  added: number;
  reverse: boolean;
}) {
  if (!block.snapshot) return null;
  const { recordedBefore, recordedAfter, unmatched, classes } = block.snapshot;
  const before = block.before,
    after = before + added;
  if (
    !Array.isArray(unmatched) ||
    !Array.isArray(classes) ||
    !classes.length ||
    !count(recordedBefore) ||
    !count(recordedAfter) ||
    recordedBefore !== before + unmatched.length ||
    recordedAfter !== after + unmatched.length ||
    !unmatched.every((r) => nonEmpty(r?.from) && nonEmpty(r?.to) && nonEmpty(r?.line)) ||
    !classes.every(
      (c) =>
        nonEmpty(c?.line) &&
        count(c.total) &&
        count(c.before) &&
        count(c.after) &&
        c.before <= c.after &&
        c.after <= c.total
    ) ||
    new Set(classes.map((c) => c.line)).size !== classes.length ||
    classes.reduce((s, c) => s + c.total, 0) !== block.total ||
    classes.reduce((s, c) => s + c.before, 0) !== before ||
    classes.reduce((s, c) => s + c.after, 0) !== after
  )
    return <div className="ki-note">原始记录不完整，暂不显示分类统计。</div>;
  const rate = (covered: number, total: number) => (total ? `${n((100 * covered) / total)}%` : '—');
  const missing = n(unmatched.length, 0);
  return (
    <Flex vertical gap="small" className="ki-cut">
      <div className="ki-line">
        <strong>本次记录 · 更新前后</strong>
        {reverse && <span className="ki-note">以下为实际记录，未计入模拟行程。</span>}
      </div>
      <DataTable
        block={{
          kind: 'table',
          version: 1,
          caption: '本次记录 · 更新前后',
          columns: ['统计项', '更新前', '更新后'],
          rows: [
            ['去重记录', n(recordedBefore, 0), n(recordedAfter, 0)],
            ['未匹配', missing, missing],
            ['计入覆盖', n(before, 0), n(after, 0)],
            ['覆盖率', rate(before, block.total), rate(after, block.total)],
          ],
        }}
      />
      <div className="ki-note">
        更新后计入 {n(recordedAfter, 0)} − {missing} = {n(after, 0)} 个区间。全网共{' '}
        {n(block.total, 0)} 个区间。
      </div>
      <strong>按线路类别</strong>
      <DataTable
        block={{
          kind: 'table',
          version: 1,
          caption: '按线路类别',
          columns: ['类别', '全网', '更新前', '更新后', '覆盖率'],
          rows: classes.map((c) => [
            c.line,
            n(c.total, 0),
            n(c.before, 0),
            n(c.after, 0),
            rate(c.after, c.total),
          ]),
        }}
      />
      {!!unmatched.length && (
        <>
          <strong>未匹配区间（{missing}）</strong>
          <div className="ki-note">
            这批记录在更新前后均未匹配到路网，保留在记录中，计算覆盖率时扣除。
          </div>
          <DataTable
            block={{
              kind: 'table',
              version: 1,
              caption: '未匹配区间',
              columns: ['类别', '端点一', '端点二'],
              rows: unmatched.map((r) => [r.line, r.from, r.to]),
            }}
          />
        </>
      )}
    </Flex>
  );
}

export function Coverage({
  block: b,
  stateKey,
  shown,
}: Props<Of<'coverage'>> & { shown: boolean }) {
  const { token: t } = theme.useToken();
  const [choice, set] = useReadingState(stateKey, {
    reverse: false,
    hidden: true,
    expanded: false,
  });
  const { reverse, hidden, expanded } = choice;
  const { added, visits } = routeRows(b, reverse);
  const current = b.before + added;
  if (current > b.total)
    return <Alert type="warning" title="新增区间超出路网总数，暂不展示统计。" />;
  const gap = reverse && b.tunnel !== undefined ? visits.length - 1 - b.tunnel : b.tunnel;
  const map = b.fullMap && !hidden ? b.fullMap : b.map;
  return (
    <Flex vertical gap={t.marginSM}>
      <div className="ki-line">
        <strong>区间覆盖率</strong>
        <Choices
          label="选择行程"
          items={['实际记录', '模拟反向再走']}
          pick={reverse ? 1 : 0}
          set={(i) => set({ ...choice, reverse: !!i })}
        />
      </div>
      <div className="ki-path">
        {visits.map((r, i) => (
          <span key={JSON.stringify([i, r.from])}>
            {r.from}
            <span aria-hidden="true">{hidden && gap === i ? ' ··· ' : ' → '}</span>
          </span>
        ))}
        {visits.at(-1)?.to}
      </div>
      <div className="ki-line">
        <span className="ki-note">区间示意 · 端点不代表停站</span>
        {(gap !== undefined || (b.fullMap && b.map)) && (
          <Button
            size="small"
            type="link"
            aria-pressed={!hidden}
            onClick={() => set({ ...choice, hidden: !hidden })}
          >
            {hidden ? '显示隧道连线' : '隐藏隧道连线'}
          </Button>
        )}
      </div>
      {map && !b.fullMap && gap !== undefined && (
        <span className="ki-note">开关仅改变区间示意，原始地图保持不变。</span>
      )}
      <div className="ki-cut" aria-live="polite">
        <span className="ki-note">
          {reverse ? '模拟反向' : '本次行程'}经过 {visits.length} 个区间 · 新增{' '}
          {reverse ? 0 : added} · 重复 {reverse ? visits.length : visits.length - added}
        </span>
        <div className="ki-line">
          <span>
            ({n(reverse ? current : b.before, 0)} + {reverse ? 0 : added}) ÷ {n(b.total, 0)}
          </span>
          <strong className="ki-value">{n((current * 100) / b.total)}%</strong>
        </div>
      </div>
      <Button
        type="link"
        aria-expanded={expanded}
        onClick={() => set({ ...choice, expanded: !expanded })}
        style={{ alignSelf: 'flex-start', paddingInline: 0 }}
      >
        {expanded ? '收起' : '展开'}区间表（{visits.length}）
      </Button>
      {expanded && (
        <DataTable
          block={{
            kind: 'table',
            version: 1,
            caption: '本次行程区间',
            columns: ['起点', '终点', '本次计入'],
            rows: visits.map((r) => [r.from, r.to, r.added ? '新增' : '重复']),
          }}
        />
      )}
      {expanded && <CoverageSnapshot block={b} added={added} reverse={reverse} />}
      {map && asset(map) && <RouteMap key={map.attachmentId} image={map} shown={shown} />}
    </Flex>
  );
}

function MatrixTrial({ bandwidth, stateKey }: { bandwidth: number; stateKey: string }) {
  const [trial, setTrial] = useReadingState(`${stateKey}.matrix`, {
    open: false,
    order: '',
    peak: '',
  });
  const sectionId = useId();
  const order = Number(trial.order);
  const peak = Number(trial.peak);
  const invalidOrder = !!trial.order && (!Number.isSafeInteger(order) || order < 1);
  const invalidPeak = !!trial.peak && !positive(peak);
  const intensity = order / 6;
  const ceiling = bandwidth * intensity;
  const ready = trial.order && trial.peak && !invalidOrder && !invalidPeak;
  const limit = Math.min(ceiling, peak);
  const tied = Math.abs(ceiling - peak) <= Number.EPSILON * Math.max(ceiling, peak);
  const value = (x: number) =>
    x >= 1e7 || x < 0.0001 ? x.toExponential(3) : String(Number(x.toPrecision(6)));
  const rate = (x: number) => {
    const amount = x < 1 ? 1000 * x : x;
    const label = amount >= 0.01 && amount < 1e7 ? n(amount) : value(amount);
    return `${label} ${x < 1 ? 'GFLOP/s' : 'TFLOP/s'}`;
  };
  return (
    <div className="ki-cut">
      <div className="ki-line">
        <Button
          type="link"
          icon={trial.open ? <DownOutlined /> : <RightOutlined />}
          aria-label="试算矩阵乘法"
          aria-expanded={trial.open}
          aria-controls={sectionId}
          style={{ paddingInline: 0 }}
          onClick={() => setTrial({ ...trial, open: !trial.open })}
        >
          试算矩阵乘法
        </Button>
        {trial.open && (
          <Button
            type="link"
            size="small"
            onClick={() => setTrial({ open: true, order: '', peak: '' })}
          >
            清空试算
          </Button>
        )}
      </div>
      <div id={sectionId} hidden={!trial.open}>
        {trial.open && (
          <Flex vertical gap="small">
            <div className="ki-note">
              FP32 方阵 A × B，C = AB。假设理想复用，A、B 各读一次，C 只写一次。运算量约 2N³
              FLOP，访存量 12N² B。沿用上方带宽，结果为理论估算，未经实测。
            </div>
            <Flex wrap gap="small">
              <label htmlFor={`${sectionId}-order`} style={{ flex: '1 1 196px', minWidth: 0 }}>
                矩阵阶数 N
                <Input
                  id={`${sectionId}-order`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  step={1}
                  autoComplete="off"
                  style={{ fontSize: 16 }}
                  aria-label="矩阵阶数 N"
                  aria-invalid={invalidOrder}
                  value={trial.order}
                  onChange={(e) => setTrial({ ...trial, order: e.currentTarget.value })}
                />
              </label>
              <label htmlFor={`${sectionId}-peak`} style={{ flex: '1 1 196px', minWidth: 0 }}>
                假设计算峰值（TFLOP/s）
                <Input
                  id={`${sectionId}-peak`}
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="any"
                  autoComplete="off"
                  style={{ fontSize: 16 }}
                  aria-label="假设计算峰值（TFLOP/s）"
                  aria-invalid={invalidPeak}
                  value={trial.peak}
                  onChange={(e) => setTrial({ ...trial, peak: e.currentTarget.value })}
                />
              </label>
            </Flex>
            <div aria-live="polite" style={{ overflowWrap: 'anywhere' }}>
              {invalidOrder && <div>矩阵阶数须为正整数。</div>}
              {invalidPeak && <div>计算峰值须大于零。</div>}
              {ready &&
                (positive(ceiling) ? (
                  <>
                    <div className="ki-note">计算强度 N ÷ 6 ≈ {value(intensity)} FLOP/B</div>
                    <div className="ki-note">
                      {value(bandwidth)} TB/s × {value(intensity)} FLOP/B ≈ {rate(ceiling)}
                    </div>
                    {[ceiling, peak].map((x, i) => (
                      <div key={i === 0 ? 'bandwidth' : 'compute'}>
                        <div className="ki-line">
                          <span>{i === 0 ? '带宽上限' : '计算峰值'}</span>
                          <b>{rate(x)}</b>
                        </div>
                        <div className="ki-track">
                          <span
                            style={{
                              width: pct(x / Math.max(ceiling, peak), 1),
                              background: tied || x === limit ? 'var(--ki-gold)' : undefined,
                            }}
                          />
                        </div>
                      </div>
                    ))}
                    <div className="ki-line">
                      <span>
                        理论上限 <strong className="ki-value">{rate(limit)}</strong>
                      </span>
                      <span>
                        {tied ? '两者相等' : ceiling < peak ? '受带宽限制' : '受算力限制'}
                      </span>
                    </div>
                  </>
                ) : (
                  <span>计算结果超出可显示范围。</span>
                ))}
            </div>
          </Flex>
        )}
      </div>
    </div>
  );
}

export function Bandwidth({ block: b, stateKey }: Props<Of<'bandwidth'>>) {
  const [percent, setPercent] = useReadingState(stateKey, 100);
  const bw = (percent / 100) * b.bandwidth;
  const rate = bw * b.intensity;
  const format = (value: number) =>
    Number(value.toPrecision(6)).toLocaleString('zh-CN', { maximumSignificantDigits: 6 });
  return (
    <Flex vertical gap="small">
      <div className="ki-line">
        <strong>带宽对吞吐量的影响</strong>
        <Button type="link" size="small" onClick={() => setPercent(100)}>
          恢复算例
        </Button>
      </div>
      <div className="ki-line">
        <span>假设带宽为原来的 {percent}%</span>
        <strong>{format(bw)} TB/s</strong>
      </div>
      <input
        type="range"
        min={100}
        step={1}
        max={200}
        value={percent}
        aria-label="假设带宽百分比"
        aria-valuetext={percent + '%'}
        onChange={(e) => setPercent(e.currentTarget.valueAsNumber)}
      />
      <div className="ki-note">
        {format(bw)} TB/s × {format(b.intensity)} FLOP/B
      </div>
      <div className="ki-track">
        <span style={{ width: percent / 2 + '%', background: 'var(--ki-gold)' }} />
      </div>
      <div aria-live="polite">
        带宽允许的理论上限{' '}
        <strong className="ki-value">
          {format(rate < 1 ? rate * 1000 : rate)} {rate < 1 ? 'GFLOP/s' : 'TFLOP/s'}
        </strong>
      </div>
      <div className="ki-note">固定计算强度，假设带宽可增加到两倍。未计入算力上限和其他开销。</div>
      <MatrixTrial bandwidth={bw} stateKey={stateKey} />
    </Flex>
  );
}
