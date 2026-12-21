import { describe, expect, it } from 'vitest';
import {
  createMigrationImpactRegistry,
  getMigrationImpact,
  introspectMigrationStatus,
  MIGRATION_IMPACT_SUMMARY_MAX_LENGTH,
  type MigrationImpactPolicy,
} from './migrate';

describe('migration status introspection', () => {
  it.each(['sqlite', 'postgresql'] as const)(
    'can bootstrap or advance %s from the usage ledger',
    (dialect) => {
      const tags =
        dialect === 'sqlite'
          ? ['0104_dialogue_revision', '0105_dialogue_changes']
          : ['0101_dialogue_revision', '0102_dialogue_changes'];
      for (const fresh of [true, false]) {
        const report = introspectMigrationStatus(dialect, {
          applied: fresh ? [] : ['0000_disco'],
          pending: fresh ? ['0000_disco', ...tags] : tags,
          dbAheadOfBinary: false,
        });
        expect(report.requiresOfflineCutover).toBe(false);
        for (const m of report.pendingMigrations) expect(m.impact.userAction).toBe('none');
      }
    }
  );
  it('uses an explicit conservative representation for absent impact metadata', () => {
    expect(getMigrationImpact('9999_unregistered')).toEqual({
      classification: 'unknown',
      userAction: 'unknown',
      rollbackCompatibility: 'unknown',
      summary: 'Migration impact metadata is unavailable.',
    });
  });

  it('does not derive offline cutover policy from impact metadata presence', () => {
    const onlinePolicy: MigrationImpactPolicy = {
      requiresOfflineCutover: false,
      impact: {
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary: 'Adds an ordinary online schema change.',
      },
    };

    const registry = createMigrationImpactRegistry([['9998_ordinary_online', onlinePolicy]]);

    expect(registry.impacts.get('9998_ordinary_online')).toBe(onlinePolicy);
    expect(registry.offlineCutoverMigrations.has('9998_ordinary_online')).toBe(false);
  });

  it('keeps impact summaries within the public bound', () => {
    for (const name of [
      '0000_disco',
      '0101_dialogue_revision',
      '0102_dialogue_changes',
      '0104_dialogue_revision',
      '0105_dialogue_changes',
      'unregistered',
    ]) {
      expect(getMigrationImpact(name).summary.length).toBeLessThanOrEqual(
        MIGRATION_IMPACT_SUMMARY_MAX_LENGTH
      );
    }
  });
});
