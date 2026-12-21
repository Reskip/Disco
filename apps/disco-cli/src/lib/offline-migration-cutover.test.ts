import { describe, expect, it, vi } from 'vitest';
import {
  requireOfflineCutoverAcknowledgement,
  runConfirmedMigrations,
} from './offline-migration-cutover.js';

const existingDatabaseStatus = {
  applied: ['0000_disco'],
  pending: ['0101_dialogue_revision', '0102_dialogue_changes'],
};
const postgresDb = { dialect: 'postgresql' } as never;

describe('offline migration cutover CLI boundary', () => {
  it('permits online change tracking without an offline cutover', () => {
    expect(() =>
      requireOfflineCutoverAcknowledgement(postgresDb, existingDatabaseStatus, false)
    ).not.toThrow();
  });

  it('accepts the dedicated acknowledgement and propagates it to the migration runner', async () => {
    requireOfflineCutoverAcknowledgement(postgresDb, existingDatabaseStatus, true);
    const migrate = vi.fn(async () => undefined);
    const db = { dialect: 'postgresql' } as never;

    await runConfirmedMigrations(db, true, migrate);

    expect(migrate).toHaveBeenCalledWith(db, { allowOfflineCutover: true });
  });
});
