import type { draft } from './editorial.js';

type Rows = Parameters<typeof draft>[4];

// The composer has already evaluated both formulas. A pair is useful only if
// the second independently gives the bandwidth limit implied by the first.
function bandwidthInTB(text: string) {
  const body = text.normalize('NFKC');
  const matches = Array.from(
    body.matchAll(/(?<![\d.,+\-−])(\d+(?:\.\d+)?)\s*([TG])B\s*\/\s*s(?![a-zA-Z])/gu)
  );
  if (matches.length !== 1) return;
  const [match] = matches;
  const before = body.slice(0, match.index).replace(/\s+/gu, '');
  if (!/带宽(?:假设|设定|设置|取值|设)?(?:取|等于|达到|为|是|[:=])?$/u.test(before)) return;
  const value = Number(match[1]) / (match[2] === 'G' ? 1000 : 1);
  return Number.isFinite(2 * value) && value > 0 ? value : undefined;
}

/**
 * Use a ratio slider for a bandwidth-only example. The source must explicitly
 * give bandwidth, arithmetic intensity AND the resulting throughput bound.
 * It tells us nothing about the compute ceiling, so never invent a peak.
 */
export function inferBandwidthExample(rows: Rows): void {
  if (
    rows.some(
      ({ interactive }) => interactive?.kind === 'roofline' || interactive?.kind === 'bandwidth'
    )
  )
    return;
  for (let i = 1; i < rows.length; i++) {
    const prior = rows[i - 1],
      current = rows[i];
    if (
      prior.supplement ||
      current.supplement ||
      prior.interactive ||
      current.interactive ||
      prior.image ||
      current.image ||
      !prior.calculation ||
      !current.calculation
    )
      continue;
    if (!prior.citations.some((ref) => current.citations.some((other) => other.id === ref.id)))
      continue;
    if (
      !/^(?:FLOPs?|FLOPS)\s*\/\s*(?:B|Bytes?)$/u.test(prior.calculation.unit.trim()) ||
      !/(?:计算|算术|运算)强度/u.test(prior.text) ||
      !/(?:上限|理论吞吐|理想吞吐)/u.test(current.text) ||
      /(?:纠正|误判|作废|错误|不成立|撤回|更正前|反例)/u.test(prior.text + current.text)
    )
      continue;
    const rate = /^([TG])(?:FLOPs?\s*\/\s*s|FLOPS)$/u.exec(current.calculation.unit.trim());
    const intensity = prior.calculation.value;
    const bandwidth = bandwidthInTB(current.text);
    if (!rate || !bandwidth || !Number.isFinite(intensity) || intensity <= 0) continue;
    const expected = intensity * bandwidth;
    const observed = current.calculation.value / (rate[1] === 'G' ? 1000 : 1);
    if (
      !Number.isFinite(2 * expected) ||
      !Number.isFinite(observed) ||
      observed <= 0 ||
      Math.abs(expected - observed) > expected * 1e-9
    )
      continue;
    current.interactive = { version: 1, kind: 'bandwidth', intensity, bandwidth };
    // A separate, explicitly hypothetical FP32 demonstration. Derive the
    // examples from the data movement model, never treat the peak as measured.
    const matrix = rows
      .slice(i + 1)
      .find(
        (r) =>
          !r.supplement &&
          !r.image &&
          !r.interactive &&
          /矩阵乘法|GEMM/iu.test(r.text) &&
          /复用|重复使用|分块|多次乘加/u.test(r.text) &&
          !/稀疏|混合精度|FP(?:16|64)|INT8|误判|反例/iu.test(r.text)
      );
    if (
      matrix &&
      /FP32|单精度/iu.test(prior.text) &&
      /向量(?:相加|加法)/u.test(prior.text) &&
      intensity === 1 / 12 &&
      Number.isFinite(bandwidth * 3 * 256) &&
      bandwidth / 4 > 0
    ) {
      delete current.interactive;
      matrix.text +=
        ' 以两个 N 阶 FP32 方阵相乘为例，若两个输入各读一次，结果写一次，传输量就是 12N² 字节。按一次乘加计两次运算，共约 2N³ 次，计算强度约为 N/6 FLOP/B。';
      matrix.text +=
        ' 下图假设计算峰值为 100 TFLOP/s，比较理想复用下的理论上限。选择 384 阶矩阵并调高带宽，观察什么时候算力成为瓶颈。';
      matrix.interactive = {
        version: 1,
        kind: 'roofline',
        bandwidth,
        peak: 100,
        min: bandwidth / 4,
        step: bandwidth / 4,
        max: bandwidth * 3,
        examples: [
          { label: '向量相加', intensity },
          ...[96, 384, 1536].map((n) => ({
            label: n + ' 阶矩阵',
            intensity: (2 * n ** 3) / (12 * n ** 2),
          })),
        ],
      };
    }
    return;
  }
}
