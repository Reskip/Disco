import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveOwnerHomeStore, validateFilesystemHomeOverride } from './sandbox-context';

describe('validateFilesystemHomeOverride', () => {
  const DATA = '/srv/disco/.disco';

  it('rejects relative paths outright (no silent cwd resolution)', () => {
    expect(() => validateFilesystemHomeOverride('tmp/user', DATA)).toThrow(/absolute/i);
    expect(() => validateFilesystemHomeOverride('../escape', DATA)).toThrow(/absolute/i);
  });

  it('rejects the filesystem root', () => {
    expect(() => validateFilesystemHomeOverride('/', DATA)).toThrow(/root/i);
  });

  it('rejects overlap with the data root (self, ancestor, descendant)', () => {
    expect(() => validateFilesystemHomeOverride(DATA, DATA)).toThrow(/data root/i);
    expect(() => validateFilesystemHomeOverride('/srv/disco', DATA)).toThrow(/data root/i); // ancestor
    expect(() => validateFilesystemHomeOverride(`${DATA}/tenants/x`, DATA)).toThrow(/data root/i); // inside
  });

  it('accepts a clean absolute home outside the data root', () => {
    expect(validateFilesystemHomeOverride('/home/evan', DATA)).toBe(resolve('/home/evan'));
  });

  describe('with real dirs on disk', () => {
    let root: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'disco-fsh-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('canonicalizes a symlinked override so data-root overlap is still caught', () => {
      const realData = join(root, 'real-data');
      const insideData = join(realData, 'tenants');
      mkdirSync(insideData, { recursive: true });
      // An override that is a symlink pointing INTO the data root. Lexically it
      // looks unrelated, but realpath resolves it to inside the data root → reject.
      const sneaky = join(root, 'looks-innocent');
      symlinkSync(insideData, sneaky, process.platform === 'win32' ? 'junction' : 'dir');
      expect(() => validateFilesystemHomeOverride(sneaky, realData)).toThrow(/data root/i);
    });
  });
});

describe('resolveOwnerHomeStore', () => {
  it('uses the validated filesystem_home override when set', () => {
    expect(
      resolveOwnerHomeStore({
        config: { paths: { data_home: '/srv/disco/.disco' } },
        tenantId: 't1',
        ownerUserId: 'u1',
        filesystemHome: '/home/anna',
      })
    ).toBe(resolve('/home/anna'));
  });

  it('falls back to the canonical tenant-scoped store when no override', () => {
    expect(
      resolveOwnerHomeStore({
        config: { paths: { data_home: '/srv/disco/.disco' } },
        tenantId: 't1',
        ownerUserId: 'u1',
      })
    ).toBe(join('/srv/disco/.disco/tenants/t1/homes/u1'));
  });

  it('defaults tenant to "default"', () => {
    expect(
      resolveOwnerHomeStore({
        config: { paths: { data_home: '/d' } },
        tenantId: undefined,
        ownerUserId: 'u1',
      })
    ).toBe(join('/d/tenants/default/homes/u1'));
  });

  it('uses the configured tenant root when filesystem isolation is enabled', () => {
    expect(
      resolveOwnerHomeStore({
        config: {
          paths: { data_home: '/srv/disco' },
          multi_tenancy: {
            filesystem_isolation_enabled: true,
            tenants_base_folder: '/mnt/tenants',
          },
        },
        tenantId: 'tenant-a',
        ownerUserId: 'u1',
      })
    ).toBe(join('/mnt/tenants/tenant-a/homes/u1'));
  });
});
