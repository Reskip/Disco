import { describe, expect, it } from 'vitest';
import { vectorBytes } from './VectorFlow';

describe('vector data movement', () => {
  it.each([16, 32, 64])('requires matching precision and expression for FP%i', (bits) => {
    const b = bits / 8;
    const formula = {
      expression: '1 / (' + [b, b, b].join(' + ') + ')',
      unit: 'FLOP/Byte',
      value: 1 / (3 * b),
    };
    const text = 'FP' + bits + ' 向量加法写回一个元素';
    expect(vectorBytes(text, formula)).toBe(b);
    expect(vectorBytes(text, { ...formula, value: 1 })).toBeUndefined();
    expect(vectorBytes('向量加法', formula)).toBeUndefined();
    expect(vectorBytes(text, { ...formula, unit: 'TFLOP/s' })).toBeUndefined();
  });
});
