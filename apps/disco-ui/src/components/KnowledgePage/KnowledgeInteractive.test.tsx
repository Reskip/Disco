import type { KnowledgeInteractiveBlock as Block } from '@disco/core/types';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KnowledgeInteractive } from './KnowledgeInteractive';
import { knowledgeApi } from './knowledgeApi';
import { ReadingContext } from './useReadingState';

vi.mock('./knowledgeApi', () => ({ knowledgeApi: { preview: vi.fn() } }));
const photo = { id: 'entry', attachmentId: 'frame', caption: '原图' };
const crop: Block = {
  version: 1,
  kind: 'crop',
  origin: [3072, 4608],
  extent: [9, 493, 2689, 3843],
  original: photo,
};
const gpu: Block = {
  version: 1,
  kind: 'roofline',
  examples: [
    { label: '向量相加', intensity: 1 / 12 },
    { label: '384 阶', intensity: 64 },
  ],
  peak: 100,
  min: 0.25,
  max: 3,
  step: 0.25,
  bandwidth: 1,
};
const draw = (block: Block, values = new Map()) =>
  render(
    <ReadingContext.Provider value={{ values, paragraph: vi.fn() }}>
      <KnowledgeInteractive block={block} stateKey="unique-section" />
    </ReadingContext.Provider>
  );
const button = (name: string | RegExp) => screen.getByRole('button', { name });
function thumbnails() {
  const revokeObjectURL = vi.fn();
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, { createObjectURL: () => 'blob:img', revokeObjectURL })
  );
  vi.mocked(knowledgeApi.preview).mockResolvedValue(new Blob(['pic'], { type: 'image/webp' }));
  let reveal = () => {};
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(public cb: (args: { isIntersecting: boolean }[]) => void) {}
      observe() {
        reveal = () => this.cb([{ isIntersecting: true }]);
      }
      disconnect() {}
    }
  );
  return { show: () => act(() => reveal()), revokeObjectURL };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
describe('knowledge experiments', () => {
  const outline: Extract<Block, { kind: 'explain' }> = {
    kind: 'explain',
    version: 1,
    mode: 'steps',
    title: '图像处理顺序',
    items: [
      { label: '选取范围', detail: '拖动画框', effect: '框外区域隐藏' },
      { label: '导出图片', detail: '保留整个画框', effect: '生成新文件' },
      { label: '重新打开', detail: '选中副本', effect: '看到 <img> 标签' },
    ],
  };
  const budget: Extract<Block, { kind: 'budget' }> = {
    kind: 'budget',
    version: 1,
    title: '分配空间',
    total: 120,
    unit: 'MB',
    partLabel: '缓存占用',
    restLabel: '可用空间',
  };
  it('scales complete values to a common peak and follows the selected condition', () => {
    const items = outline.items.map((item, i) => ({ ...item, value: i * 0.25 }));
    draw({ ...outline, mode: 'compare', unit: '秒', items });
    const chart = screen.getByRole('list', { name: '数值对照' });
    const rows = within(chart).getAllByRole('listitem');
    expect(rows[0]).toHaveAttribute('aria-current', 'true');
    for (const [index, row] of rows.entries()) {
      expect(row).toHaveTextContent(`${items[index].value} 秒`);
      expect(row.querySelector('.ki-track > span')).toHaveStyle({ width: `${index * 50}%` });
    }
    fireEvent.keyDown(button('选取范围'), { key: 'ArrowRight' });
    expect(rows[0]).not.toHaveAttribute('aria-current');
    expect(rows[1]).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('生成新文件')).toBeVisible();
  });
  it('keeps the explanation without a misleading chart for invalid or missing quantities', () => {
    for (const [unit, values] of [
      [' ', [1, 2, 3]],
      ['秒', [1, 2]],
      ['秒', [0, 0, 0]],
      ['秒', [1, -2, 3]],
      ['秒', [1, Infinity, 3]],
    ] as const) {
      const items = outline.items.map((item, i) => ({ ...item, value: values[i] }));
      const view = draw({ ...outline, unit, items });
      expect(screen.queryByRole('list', { name: '数值对照' })).toBeNull();
      expect(screen.getByText('拖动画框')).toBeVisible();
      view.unmount();
    }
  });
  it('avoids repeating the hypothetical marker in allocation labels', () => {
    draw({ ...budget, partLabel: '假设缓存占用' });
    expect(screen.getByRole('slider', { name: '假设缓存占用' })).toBeVisible();
  });
  it('selects steps by keyboard or pointer and restores the same item by label', () => {
    const values = new Map();
    const view = draw(outline, values);
    expect(screen.getByRole('group', { name: outline.title })).toBeVisible();
    expect(screen.getByText('第 1 / 3 步')).toBeVisible();
    expect(button('选取范围')).toHaveAttribute('aria-current', 'step');
    fireEvent.keyDown(button('选取范围'), { key: 'ArrowDown' });
    expect(button('导出图片')).toHaveAttribute('aria-current', 'step');
    fireEvent.keyDown(button('导出图片'), { key: 'ArrowUp' });
    expect(button('选取范围')).toHaveFocus();
    fireEvent.keyDown(button('选取范围'), { key: 'ArrowRight' });
    expect(button('导出图片')).toHaveFocus();
    expect(screen.getByText('生成新文件')).toBeVisible();
    expect(screen.queryByText('拖动画框')).toBeNull();
    fireEvent.keyDown(button('导出图片'), { key: 'End' });
    expect(screen.getByText('看到 <img> 标签')).toBeVisible();
    expect(screen.queryByRole('img')).toBeNull();
    fireEvent.keyDown(button('重新打开'), { key: 'Home' });
    expect(button('选取范围')).toHaveFocus();
    fireEvent.click(button('导出图片'));
    view.unmount();
    draw({ ...outline, items: outline.items.slice(1) }, values);
    expect(screen.getByText('第 1 / 2 步')).toBeVisible();
    expect(button('导出图片')).toHaveAttribute('aria-pressed', 'true');
  });
  it('shows paired alternatives without step numbers and handles removed choices', () => {
    draw({ ...outline, mode: 'compare' }, new Map([['unique-section.explain', '旧选项']]));
    expect(screen.queryByText('第 1 / 3 步')).toBeNull();
    expect(button('选取范围')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button('导出图片'));
    expect(screen.getByText('保留整个画框')).toBeVisible();
    expect(screen.getByText('生成新文件')).toBeVisible();
  });
  it('varies a hypothetical allocation, restores and resets it without changing the cited total', () => {
    const values = new Map();
    const view = draw(budget, values);
    const slider = screen.getByRole('slider', { name: '假设缓存占用' });
    expect(slider).toHaveValue('0');
    fireEvent.change(slider, { target: { value: '45' } });
    expect(screen.getByText('可用空间')).toHaveTextContent('75 MB');
    expect(screen.getByText('合计 120 MB')).toBeVisible();
    view.unmount();
    draw(budget, values);
    expect(screen.getByRole('slider')).toHaveValue('45');
    fireEvent.click(button('恢复假设'));
    expect(screen.getByText('可用空间')).toHaveTextContent('120 MB');
    expect(screen.getByText('恢复假设').closest('button')).toBeDisabled();
  });
  it('displays fractional quantities accurately and disables an empty budget', () => {
    const view = draw({ ...budget, total: 0.3 });
    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.21' } });
    expect(screen.getByText('可用空间')).toHaveTextContent('0.09 MB');
    view.unmount();
    draw({ ...budget, total: 0 });
    expect(screen.getByRole('slider')).toBeDisabled();
    expect(screen.getByText('可用空间')).toHaveTextContent('0 MB');
  });
  it('rejects empty, duplicated and malformed input', () => {
    for (const invalid of [
      { ...outline, items: [outline.items[0]] },
      { ...outline, items: [...outline.items, ...outline.items] },
      { ...outline, items: [...outline.items, outline.items[0]] },
      { ...outline, items: [null, outline.items[0]] },
      { ...outline, mode: 'invalid' },
      { ...budget, total: Infinity },
      { ...budget, total: -1 },
      { ...budget, unit: ' ' },
    ]) {
      const view = draw(invalid as Block);
      expect(screen.getByText('演示数据不完整，暂时无法展示。')).toBeVisible();
      view.unmount();
    }
  });
  it('links the frame and result, requests a large image only on demand and restores the position', async () => {
    const { show, revokeObjectURL } = thumbnails();
    const values = new Map();
    const view = draw(crop, values);
    expect(knowledgeApi.preview).not.toHaveBeenCalled();
    show();
    await screen.findByRole('img', { name: '全宽 4∶5' });
    expect(screen.getByText('示意 3072 × 3840')).toBeVisible();
    fireEvent.click(button('同宽居中'));
    expect(screen.getByText('左裁 196 px · 右裁 196 px')).toBeVisible();
    fireEvent.click(button('成片 4∶5'));
    expect(screen.getByText(/左裁 9 px · 右裁 383 px · 比同宽居中框向左移 187 px/)).toBeVisible();
    const result = screen.getByRole('img', { name: '成片 4∶5' });
    expect(result.style.left).toBe(`${(-9 * 100) / 2680}%`);
    expect(knowledgeApi.preview).toHaveBeenCalledTimes(1);
    fireEvent.click(button('放大查看 · 成片 4∶5'));
    await waitFor(() =>
      expect(knowledgeApi.preview).toHaveBeenCalledWith(
        'entry',
        'frame',
        expect.any(AbortSignal),
        true,
        expect.any(Function)
      )
    );
    await waitFor(() => expect(screen.getByText('2 / 2')).toBeVisible());
    expect(screen.getByRole('dialog')).toHaveTextContent('成片 4∶5');
    fireEvent.click(button('上一张'));
    expect(screen.getByRole('dialog')).toHaveTextContent('原图');
    expect(screen.getByText('1 / 2')).toBeVisible();
    view.unmount();
    expect(revokeObjectURL).toHaveBeenCalled();
    draw(crop, values);
    expect(button('成片 4∶5')).toHaveAttribute('aria-pressed', 'true');
  });
  it('handles a missing preview and rejects out-of-bounds crop metadata', async () => {
    const { show } = thumbnails();
    vi.mocked(knowledgeApi.preview).mockRejectedValue(new Error('Unavailable'));
    const view = draw(crop);
    show();
    await waitFor(() => expect(screen.getAllByText('图片暂不可用')).toHaveLength(2));
    expect(button('放大查看 · 原图')).toBeDisabled();
    view.unmount();
    draw({ ...crop, extent: [9, 200, 3100, 3300] });
    expect(screen.getByText('演示数据不完整，暂时无法展示。')).toBeVisible();
    expect(knowledgeApi.preview).toHaveBeenCalledTimes(1);
  });
  it('shows both sides of the same framing and allows precise keyboard values', async () => {
    const { show } = thumbnails();
    draw({
      version: 1,
      kind: 'compare',
      before: photo,
      after: { ...photo, attachmentId: 'after', caption: '处理后' },
      size: [8, 10],
    });
    show();
    const slider = await screen.findByRole('slider', { name: '原片所占宽度' });
    fireEvent.change(slider, { target: { value: '63' } });
    expect(slider).toHaveAttribute('aria-valuetext', '左侧原片 63%，右侧精修 37%');
    expect(screen.getByAltText('原图').style.clipPath).toBe('inset(0 37% 0 0)');
    fireEvent.click(button('精修'));
    expect(slider).toHaveValue('0');
    expect(knowledgeApi.preview).toHaveBeenCalledTimes(2);
    fireEvent.click(button('放大原片'));
    await waitFor(() => expect(screen.getByText('1 / 2')).toBeVisible());
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await screen.findByText('2 / 2')).toBeVisible();
    expect(button('下一张')).toBeDisabled();
    expect(screen.getByRole('dialog')).toHaveTextContent('处理后');
    fireEvent.click(button('上一张'));
    expect(screen.getByRole('dialog')).toHaveTextContent('原图');
    expect(slider).toHaveValue('0');
  });
  it('recomputes a bandwidth limit and clamps only the resulting rate', () => {
    draw(gpu);
    expect(screen.getByText(/受带宽限制/)).toHaveTextContent('83.33 GFLOP/s');
    fireEvent.click(button('384 阶'));
    expect(screen.getByText(/受带宽限制/)).toHaveTextContent('64.00 TFLOP/s');
    fireEvent.change(screen.getByRole('slider'), { target: { value: '2' } });
    expect(screen.getByText('128.00 TFLOP/s')).toBeVisible();
    expect(screen.getByText(/受算力限制/)).toHaveTextContent('100.00 TFLOP/s');
    fireEvent.click(button('恢复算例'));
    expect(screen.getByRole('slider')).toHaveValue('1');
    expect(button('向量相加')).toHaveAttribute('aria-pressed', 'true');
  });
  it('keeps the matrix trial opt-in and shares only the source bandwidth slider', () => {
    draw({ version: 1, kind: 'bandwidth', bandwidth: 1, intensity: 1 / 12 });
    const toggle = button('试算矩阵乘法');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('spinbutton')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/理想复用/)).toHaveTextContent('未经实测');
    const order = screen.getByRole('spinbutton', { name: '矩阵阶数 N' });
    const peak = screen.getByRole('spinbutton', { name: '假设计算峰值（TFLOP/s）' });
    expect(order).toHaveValue(null);
    expect(peak).toHaveValue(null);
    fireEvent.change(order, { target: { value: '384' } });
    expect(screen.queryByText('理论上限')).toBeNull();
    fireEvent.change(peak, { target: { value: '100' } });
    expect(screen.getByText(/计算强度 N/)).toHaveTextContent('64 FLOP/B');
    expect(screen.getByText('理论上限')).toHaveTextContent('64.00 TFLOP/s');
    expect(screen.getByText('受带宽限制')).toBeVisible();
    const slider = screen.getByRole('slider', { name: '假设带宽百分比' });
    fireEvent.change(slider, { target: { value: '200' } });
    expect(screen.getByText('带宽上限').parentElement).toHaveTextContent('128.00 TFLOP/s');
    expect(screen.getByText('理论上限')).toHaveTextContent('100.00 TFLOP/s');
    expect(screen.getByText('受算力限制')).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.queryByText('受算力限制')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText('受算力限制')).toBeVisible();
    fireEvent.click(button('清空试算'));
    expect(slider).toHaveValue('200');
    for (const input of screen.getAllByRole('spinbutton')) expect(input).toHaveValue(null);
    expect(screen.queryByText('理论上限')).toBeNull();
    fireEvent.click(button('恢复算例'));
    expect(slider).toHaveValue('100');
  });
  it('drops stale matrix results on invalid values, accepts decimal peaks and restores in-page state', () => {
    const values = new Map();
    const data: Block = { version: 1, kind: 'bandwidth', intensity: 2, bandwidth: 1.5 };
    const view = draw(data, values);
    fireEvent.click(button('试算矩阵乘法'));
    const [order, peak] = screen.getAllByRole('spinbutton');
    fireEvent.change(order, { target: { value: '9' } });
    fireEvent.change(peak, { target: { value: '2.25' } });
    expect(screen.getByText('两者相等')).toBeVisible();
    fireEvent.change(order, { target: { value: '1.5' } });
    fireEvent.change(peak, { target: { value: '0' } });
    expect(order).toHaveAttribute('aria-invalid', 'true');
    expect(peak).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByText('理论上限')).toBeNull();
    fireEvent.change(order, { target: { value: '15' } });
    fireEvent.change(peak, { target: { value: '0.875' } });
    view.unmount();
    draw(data, values);
    expect(button('试算矩阵乘法')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('理论上限')).toHaveTextContent('875.00 GFLOP/s');
  });
  it('calculates travel over an observed gap and disallows a stop longer than the gap', () => {
    draw({
      version: 1,
      kind: 'gaps',
      gaps: [
        { gap: 6, duration: 1062.916, km: 23.048, added: 1062, times: ['08:00:00', '08:17:43'] },
        { gap: 9, duration: 30, km: 0.5, added: 29, times: ['08:18:00', '08:18:30'] },
      ],
      pauseSeconds: 120,
    });
    expect(screen.getByText('≈ 78.06 km/h')).toBeVisible();
    fireEvent.click(button('假设停车 2 分钟'));
    expect(screen.getByText('≈ 88.00 km/h')).toBeVisible();
    fireEvent.click(button(/第 9 号缺口/));
    expect(screen.getByText('假设停车 2 分钟').closest('button')).toBeDisabled();
    expect(screen.getByText('≈ 60.00 km/h')).toBeVisible();
    expect(screen.getByText('补入 29 个点')).toBeVisible();
  });
  it('counts undirected segments only once even when a route loops, a tunnel is hidden or a return trip is simulated', () => {
    draw({
      version: 1,
      kind: 'coverage',
      edges: ['甲', '乙', '甲', '丙', '丁'],
      before: 2,
      total: 8,
      covered: [2, 3],
      tunnel: 0,
    });
    expect(screen.getByText(/新增 1 · 重复 3/)).toBeVisible();
    fireEvent.click(button('显示隧道连线'));
    expect(screen.getByText('37.50%')).toBeVisible();
    fireEvent.click(button(/展开区间表/));
    const table = within(screen.getByRole('table'));
    expect(table.getAllByText('新增')).toHaveLength(1);
    fireEvent.click(button('模拟反向再走'));
    expect(table.getAllByText('重复')).toHaveLength(4);
    expect(screen.getByText('37.50%')).toBeVisible();
    expect(table.getAllByRole('row')[1]).toHaveTextContent('丁丙重复');
  });
  it('opens the verified coverage snapshots and leaves real counts unchanged while simulating a return trip', () => {
    const data: Block = {
      version: 1,
      kind: 'coverage',
      edges: ['河东', '河西', '南岸'],
      before: 1,
      total: 12,
      covered: [1],
      snapshot: {
        recordedBefore: 2,
        recordedAfter: 3,
        unmatched: [{ line: 'T', from: '东港', to: '西港' }],
        classes: [
          { line: 'T', total: 9, before: 1, after: 2 },
          { line: 'R', total: 3, before: 0, after: 0 },
        ],
      },
    };
    const view = draw(data);
    expect(screen.queryByText('按线路类别')).toBeNull();
    fireEvent.click(button(/展开区间表/));
    const stats = screen.getByRole('table', { name: '本次记录 · 更新前后' });
    expect(within(stats).getByText('去重记录').parentElement).toHaveTextContent('去重记录23');
    expect(within(stats).getByText('计入覆盖').parentElement).toHaveTextContent('计入覆盖12');
    expect(within(stats).getByText('覆盖率').parentElement).toHaveTextContent('覆盖率8.33%16.67%');
    const lines = screen.getByRole('table', { name: '按线路类别' });
    expect(within(lines).getByText('T').parentElement).toHaveTextContent('T91222.22%');
    expect(screen.getByRole('table', { name: '未匹配区间' })).toHaveTextContent('T东港西港');
    fireEvent.click(button('模拟反向再走'));
    expect(stats).toHaveTextContent('覆盖率8.33%16.67%');
    expect(screen.getByText(/以下为实际记录/)).toBeVisible();
    view.unmount();
    draw({ ...data, snapshot: { ...data.snapshot!, recordedAfter: 10 } });
    fireEvent.click(button(/展开区间表/));
    expect(screen.queryByRole('table', { name: '按线路类别' })).toBeNull();
    expect(screen.getByText(/暂不显示分类统计/)).toBeVisible();
  });
  it('renders table cells as text and refuses malformed rows', () => {
    const data: Block = {
      version: 1,
      kind: 'table',
      columns: ['记录', '里程'],
      rows: [['<svg>', '750 m']],
    };
    const view = draw(data);
    expect(screen.getByRole('cell', { name: '<svg>' })).toBeVisible();
    view.unmount();
    draw({ ...data, rows: [['A']] });
    expect(screen.queryByRole('table')).toBeNull();
  });
});
