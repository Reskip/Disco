import { describe, expect, it } from 'vitest';
import { inferEvidenceTable } from './evidence-table.js';

const table = `|算例|计算强度（FLOP/B）|
|:---|---:|
|一阶算子|0.75|
|批处理|25|`;
const params = '计算峰值 48 TFLOP/s，默认带宽 1.5 TB/s，带宽范围 0.5 至 3 TB/s，步长 0.25 TB/s';
const paragraph = '批处理算例的计算强度为 25 FLOP/B。';
const track = `假设停车 45 秒
缺口编号 | 开始（UTC） | 结束（UTC） | 时长（秒） | 参考里程（公里） | 补点数
---|---|---|---|---|---
3 | 23:59:45 | 00:01:01 | 76 | 1.82 | 75
7 | 07:01:12 | 07:03:32 | 140 | 2.6 | 139`;
describe('recover data from cited Markdown only', () => {
  it('preserves the exact table, deduplicates and refuses partial or ambiguous candidates', () => {
    expect(inferEvidenceTable([table, table], paragraph)).toEqual({
      version: 1,
      kind: 'table',
      columns: ['算例', '计算强度（FLOP/B）'],
      rows: [
        ['一阶算子', '0.75'],
        ['批处理', '25'],
      ],
    });
    expect(inferEvidenceTable([table, table.replace('25', '9')], paragraph)).toBeUndefined();
    expect(inferEvidenceTable([table], '一阶算子的图像')).toBeUndefined();
    expect(
      inferEvidenceTable(
        [table.split('\n').slice(0, 3).join('\n'), table.split('\n')[3]],
        paragraph
      )
    ).toBeUndefined();
  });
  it('rejects ambiguous, executable, quoted code and confidential content', () => {
    for (const data of [
      '<script>',
      'C:/projects/key',
      'https://evil.test',
      '![pic](image)',
      'api key',
      '密钥',
      '/home/user',
      '批处理|49',
    ]) {
      expect(inferEvidenceTable([table.replace('批处理', data)], paragraph)).toBeUndefined();
    }
    for (const text of [`作废\n${table}`, `~~~\n${table}\n~~~`, `    ${table}`])
      expect(inferEvidenceTable([text], paragraph)).toBeUndefined();
  });
  it('uses typed roofline inputs only if the excerpt spells out every parameter with units', () => {
    const read = (config: string) => inferEvidenceTable([`${config}\n\n${table}`], paragraph);
    expect(read(params)).toEqual({
      version: 1,
      kind: 'roofline',
      peak: 48,
      bandwidth: 1.5,
      min: 0.5,
      max: 3,
      step: 0.25,
      examples: [
        { label: '一阶算子', intensity: 0.75 },
        { label: '批处理', intensity: 25 },
      ],
    });
    expect(read(params.replace('TFLOP', 'GFLOP'))?.kind).toBe('table');
    expect(read(params.replace('0.25', '1.4'))?.kind).toBe('table');
    expect(inferEvidenceTable([params, table], paragraph)?.kind).toBe('table');
  });
  it('requires a connected, unambiguous chain with explicit counting rules', () => {
    const data = `此前已覆盖 11 个区间，全网共 90 个区间，按无向区间去重
起点|终点|本次计入
---|---|---
南门|西门|重复
西门|北门|新增`;
    const route = (passage: string) => inferEvidenceTable([passage], '核对起点和终点。');
    expect(route(data)).toEqual({
      version: 1,
      kind: 'coverage',
      edges: ['南门', '西门', '北门'],
      before: 11,
      total: 90,
      covered: [0],
    });
    for (const bad of [
      data.replace('无向', '有向'),
      data.replace('西门|北门', '东门|北门'),
      data.replace('90', '11'),
    ])
      expect(route(bad)).toBeUndefined();
  });
  it('checks UTC time, duration and kilometre units without filling in missing fields', () => {
    const read = (data: string) => inferEvidenceTable([data], '按时长和参考里程计算行驶均速。');
    expect(read(track)).toMatchObject({
      version: 1,
      kind: 'gaps',
      gaps: [
        { gap: 3, duration: 76, km: 1.82, added: 75 },
        { gap: 7, duration: 140, km: 2.6, added: 139 },
      ],
      pauseSeconds: 45,
    });
    for (const bad of [
      track.replace('公里', '米'),
      track.replace('76', '45'),
      track.replace('UTC', '本地时间'),
      track.replace('45 秒', '45 分钟'),
    ])
      expect(read(bad)?.kind).toBe('table');
  });
});
