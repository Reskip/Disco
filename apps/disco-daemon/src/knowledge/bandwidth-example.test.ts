import { describe, expect, it } from 'vitest';
import { inferBandwidthExample } from './bandwidth-example.js';
import type { draft } from './editorial.js';

type Rows = Parameters<typeof draft>[4];
function pair(): Rows {
  return [
    {
      text: '每次向量加法搬运 12 字节，计算强度约为 0.083 FLOP/Byte。',
      calculation: { expression: '1 / (4 + 4 + 4)', unit: 'FLOP/Byte', value: 1 / 12 },
      citations: [{ id: 'a', start: 1, end: 12 }],
    },
    {
      text: '若显存带宽假设为 1 TB/s，按上述每次运算的传输需求，理想算术吞吐上限约为 83 GFLOP/s。',
      calculation: { expression: '1 / 12', unit: 'TFLOP/s', value: 1 / 12 },
      citations: [{ id: 'a', start: 13, end: 24 }],
    },
  ];
}

describe('bandwidth-only illustrations', () => {
  it('derives the FP32 comparison only when both data movement models are discussed', () => {
    const rows = pair();
    rows[0].text = 'FP32 ' + rows[0].text;
    rows.push({ text: '矩阵乘法可以分块复用数据。', citations: rows[1].citations });
    inferBandwidthExample(rows);
    inferBandwidthExample(rows);
    const block = rows[2].interactive;
    expect(rows[1].interactive).toBeUndefined();
    expect(rows[2].text).toContain('假设计算峰值');
    if (block?.kind !== 'roofline') throw new Error('Missing derived example');
    expect(block.examples.map((e) => e.intensity)).toEqual([1 / 12, 16, 64, 256]);
    expect([1, 2].map((bw) => Math.min(block.peak, bw * block.examples[2].intensity))).toEqual([
      64, 100,
    ]);
  });
  it('reuses the exact expression value, rather than rounding to the printed result', () => {
    const rows = pair();
    inferBandwidthExample(rows);
    expect(rows[0].interactive).toBeUndefined();
    expect(rows[1].interactive).toEqual({
      version: 1,
      kind: 'bandwidth',
      intensity: 1 / 12,
      bandwidth: 1,
    });
    const block = rows[1].interactive;
    if (block?.kind !== 'bandwidth') throw new Error();
    expect(block.intensity * 2 * block.bandwidth * 1000).toBeCloseTo(166.66666667);
    expect(block).not.toHaveProperty('peak');
  });
  it('converts decimal GB/s and GFLOP/s while avoiding duplication', () => {
    const rows = pair();
    rows[0].calculation = { expression: '3/6', value: 0.5, unit: 'FLOP/B' };
    rows[0].text = '计算强度为 0.5 FLOP/B。';
    rows[1].text = '带宽设为 2400 GB/s，推导理论吞吐。';
    rows[1].calculation = { expression: '2400 / 2', value: 1200, unit: 'GFLOP/s' };
    rows.push(...pair());
    inferBandwidthExample(rows);
    inferBandwidthExample(rows);
    expect(rows[1].interactive).toEqual({
      version: 1,
      kind: 'bandwidth',
      intensity: 0.5,
      bandwidth: 2.4,
    });
    expect(rows[3].interactive).toBeUndefined();
  });
  const negatives: Record<string, (r: Rows) => void> = {
    'ambiguous rates': (r) => {
      r[1].text += '另一带宽为 2 TB/s';
    },
    'unit mismatch': (r) => {
      r[1].text = '带宽取 1 Tb/s，算力上限。';
    },
    'no raw bandwidth': (r) => {
      r[1].text = '带宽越大，理论吞吐上限越高。';
    },
    'incompatible result': (r) => {
      r[1].calculation!.value = 2;
    },
    'incorrect rate unit': (r) => {
      r[1].calculation!.unit = 'TFLOP';
    },
    'unknown intensity': (r) => {
      r[0].calculation = undefined;
    },
    'different references': (r) => {
      r[1].citations[0].id = 'b';
    },
    uncited: (r) => {
      r[0].citations = [];
    },
    retracted: (r) => {
      r[1].text += '这组示例已经作废。';
    },
    unrelated: (r) => {
      r[0].text = '另一实验。';
    },
    infinite: (r) => {
      r[0].calculation!.value = Number.POSITIVE_INFINITY;
    },
    'negative bandwidth': (r) => {
      r[1].text = '带宽为 -1 TB/s，理论吞吐。';
    },
    supplement: (r) => {
      r[0].supplement = true;
    },
    'already illustrated': (r) => {
      r[0].interactive = {
        version: 1,
        kind: 'table',
        columns: ['项', '值'],
        rows: [
          ['甲', '1'],
          ['乙', '2'],
        ],
      };
    },
  };
  it.each(Object.keys(negatives))('skips %s', (name) => {
    const rows = pair();
    negatives[name](rows);
    inferBandwidthExample(rows);
    expect(rows[1].interactive).toBeUndefined();
  });
});
