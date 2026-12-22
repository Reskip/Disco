import { describe, expect, it } from 'vitest';
import {
  getDefaultModelForTool,
  InvalidModelConfigError,
  isInvalidModelConfigError,
  resolveModelConfig,
  resolveModelConfigPrecedence,
  resolveModelConfigWithFallback,
} from './resolve-config.js';

it('recognizes invalid model errors without constructor identity', () => {
  expect(isInvalidModelConfigError(new InvalidModelConfigError('invalid'))).toBe(true);
  expect(isInvalidModelConfigError({ code: 'INVALID_MODEL_CONFIG' })).toBe(true);
  expect(isInvalidModelConfigError(new Error('invalid'))).toBe(false);
});

describe('resolveModelConfig', () => {
  const now = new Date('2026-04-23T00:00:00.000Z');

  it('returns undefined when input is undefined', () => {
    expect(resolveModelConfig(undefined)).toBeUndefined();
  });

  it('returns undefined when input has no model', () => {
    expect(resolveModelConfig({ mode: 'alias', effort: 'high' }, { now })).toBeUndefined();
    expect(resolveModelConfig({ model: '' }, { now })).toBeUndefined();
  });

  it('normalizes a minimal input (defaults mode to alias, stamps updated_at)', () => {
    expect(resolveModelConfig({ model: 'gpt-for-test' }, { now })).toEqual({
      mode: 'alias',
      model: 'gpt-for-test',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
  });

  it('preserves the Claude Code context-window suffix as model identity', () => {
    expect(resolveModelConfig({ model: 'claude-opus-5[1m]' }, { now })?.model).toBe(
      'claude-opus-5[1m]'
    );
  });

  it('preserves explicit mode', () => {
    expect(
      resolveModelConfig({ mode: 'exact', model: 'claude-sonnet-4-5-20250929' }, { now })
    ).toMatchObject({ mode: 'exact' });
  });

  it('includes effort only when defined (omits the key otherwise)', () => {
    const withEffort = resolveModelConfig({ model: 'x', effort: 'max' }, { now });
    expect(withEffort).toHaveProperty('effort', 'max');

    const withoutEffort = resolveModelConfig({ model: 'x' }, { now });
    expect(withoutEffort).not.toHaveProperty('effort');
  });

  it('round-trips xhigh effort through resolveModelConfig', () => {
    const result = resolveModelConfig({ model: 'x', effort: 'xhigh' }, { now });
    expect(result).toHaveProperty('effort', 'xhigh');
  });

  it('preserves the Codex service tier independently from effort', () => {
    const result = resolveModelConfig(
      { model: 'gpt-5.6-sol', effort: 'high', serviceTier: 'fast' },
      { now }
    );
    expect(result).toMatchObject({
      model: 'gpt-5.6-sol',
      effort: 'high',
      serviceTier: 'fast',
    });
  });

  it('includes advisorModel only when defined (omits the key otherwise)', () => {
    const withAdvisor = resolveModelConfig({ model: 'x', advisorModel: 'opus' }, { now });
    expect(withAdvisor).toHaveProperty('advisorModel', 'opus');

    const withoutAdvisor = resolveModelConfig({ model: 'x' }, { now });
    expect(withoutAdvisor).not.toHaveProperty('advisorModel');
  });

  it('includes provider only when defined (omits the key otherwise)', () => {
    const withProvider = resolveModelConfig(
      { model: 'gpt-5.6-sol', provider: 'anthropic' },
      { now }
    );
    expect(withProvider).toHaveProperty('provider', 'anthropic');

    const withoutProvider = resolveModelConfig({ model: 'gpt-5.6-sol' }, { now });
    expect(withoutProvider).not.toHaveProperty('provider');
  });

  it('stamps updated_at from injected `now` (deterministic)', () => {
    const pinned = new Date('2000-01-01T12:00:00.000Z');
    expect(resolveModelConfig({ model: 'x' }, { now: pinned })?.updated_at).toBe(
      '2000-01-01T12:00:00.000Z'
    );
  });
});

describe('resolveModelConfigPrecedence', () => {
  const now = new Date('2026-04-23T00:00:00.000Z');

  it('returns the first resolvable source', () => {
    const explicit = { model: 'gpt-for-test', effort: 'max' as const };
    const userDefault = { model: 'gpt-5.6-sol', effort: 'medium' as const };
    const result = resolveModelConfigPrecedence([explicit, userDefault], { now });
    expect(result?.model).toBe('gpt-for-test');
    expect(result?.effort).toBe('max');
  });

  it('falls through past sources with no model', () => {
    const noModel = { mode: 'alias' as const };
    const userDefault = { model: 'gpt-5.6-sol' };
    const result = resolveModelConfigPrecedence([undefined, noModel, userDefault], { now });
    expect(result?.model).toBe('gpt-5.6-sol');
  });

  it('returns undefined when every source is empty', () => {
    expect(resolveModelConfigPrecedence([undefined, null, { mode: 'alias' }])).toBeUndefined();
  });

  it('does not mix fields across sources (first-wins, not merge)', () => {
    // Regression guard: the resolver picks ONE source and normalizes it.
    // It must NOT fall back to userDefault.effort when explicit has no effort.
    const explicit = { model: 'gpt-for-test' }; // no effort
    const userDefault = { model: 'gpt-5.6-sol', effort: 'high' as const };
    const result = resolveModelConfigPrecedence([explicit, userDefault], { now });
    expect(result?.model).toBe('gpt-for-test');
    expect(result).not.toHaveProperty('effort');
  });
});

describe('getDefaultModelForTool', () => {
  it('returns the static default for tools that have one', () => {
    expect(getDefaultModelForTool('codex')).toBe('gpt-5.6-sol');
  });
});

describe('resolveModelConfigWithFallback', () => {
  const now = new Date('2026-04-23T00:00:00.000Z');

  it('returns the first usable source when one is provided', () => {
    const result = resolveModelConfigWithFallback(
      'codex',
      [{ model: 'gpt-5.5' }, { model: 'gpt-4o' }],
      { now }
    );
    expect(result?.model).toBe('gpt-5.5');
  });

  it('falls back to the tool default when no source has a model', () => {
    const result = resolveModelConfigWithFallback('codex', [undefined, null], { now });
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-5.6-sol',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
  });

  it('merges effort-only high-priority input onto the next model source', () => {
    const result = resolveModelConfigWithFallback(
      'codex',
      [{ effort: 'max' }, { model: 'gpt-for-test', effort: 'high' }],
      { now }
    );
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-for-test',
      effort: 'max',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
  });

  it('merges model-less input onto the tool fallback when no source has a model', () => {
    const result = resolveModelConfigWithFallback(
      'codex',
      [{ notes: 'Keep the default model', effort: 'max' }],
      { now }
    );
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-5.6-sol',
      notes: 'Keep the default model',
      effort: 'max',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
  });

  it('merges advisor-only input onto the tool fallback when no source has a model', () => {
    const result = resolveModelConfigWithFallback('codex', [{ advisorModel: 'opus' }], {
      now,
    });
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-5.6-sol',
      advisorModel: 'opus',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
  });

  it('accumulates split model-less overrides onto the tool fallback', () => {
    const result = resolveModelConfigWithFallback(
      'codex',
      [{ advisorModel: 'opus' }, { effort: 'max' }],
      { now }
    );
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-5.6-sol',
      effort: 'max',
      advisorModel: 'opus',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
  });

  it('preserves higher-priority model-less overrides when accumulating', () => {
    const result = resolveModelConfigWithFallback(
      'codex',
      [
        { advisorModel: 'opus' },
        { advisorModel: 'sonnet', effort: 'medium' },
        { model: 'gpt-custom' },
      ],
      { now }
    );
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-custom',
      effort: 'medium',
      advisorModel: 'opus',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
  });

  it('does not inherit a lower-priority advisorModel onto a higher-priority model source (turn-off contract)', () => {
    // Regression guard for "remove the advisor": once a higher-priority source
    // supplies its own model WITHOUT an advisor (e.g. an explicit session-level
    // model_config), a lower-priority source's advisorModel (e.g. the user
    // default) must NOT leak back in. The high-priority full config wins
    // first-wins, so advisor stays cleared.
    const result = resolveModelConfigWithFallback(
      'codex',
      [{ model: 'gpt-for-test' }, { model: 'gpt-5.6-sol', advisorModel: 'opus' }],
      { now }
    );
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-for-test',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
    expect(result).not.toHaveProperty('advisorModel');
  });

  it('does not carry model-less mode/provider onto a fallback model', () => {
    const result = resolveModelConfigWithFallback(
      'codex',
      [{ mode: 'exact', provider: 'anthropic', effort: 'max' }],
      { now }
    );
    expect(result).toEqual({
      mode: 'alias',
      model: 'gpt-5.6-sol',
      effort: 'max',
      updated_at: '2026-04-23T00:00:00.000Z',
    });
    expect(result).not.toHaveProperty('provider');
  });
});
