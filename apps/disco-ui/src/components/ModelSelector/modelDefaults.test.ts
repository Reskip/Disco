import { describe, expect, it } from 'vitest';
import { curateModelOptions, getModelDisplayName, normalizeModelOption } from './modelDefaults';

describe('Codex model options', () => {
  it('promotes the default without dropping models or mutating the catalog', () => {
    const models = ['one', 'two', 'three'].map((id) => normalizeModelOption({ id }));
    const options = curateModelOptions('codex', models, 'two');
    expect(options.map((o) => o.id)).toEqual(['two', 'one', 'three']);
    expect(curateModelOptions('codex', models, 'absent')).toEqual(models);
    expect(models.map((o) => o.id)).toEqual(['one', 'two', 'three']);
  });
  it('retains the exact runtime id for custom models', () => {
    expect(getModelDisplayName('codex', 'org/model')).toBe('org/model');
  });
});
