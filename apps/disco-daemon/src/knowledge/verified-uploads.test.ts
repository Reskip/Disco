import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { TenantScopeAwareDatabase, TenantScopedDatabase } from '@disco/core/db';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readEvidenceArchive, readEvidenceMap } from './verified-uploads';

const { scope, scoped, lookup, read } = vi.hoisted(() => {
  const scoped = {};
  return {
    scoped,
    scope: vi.fn((_db, _tenantId, work) => work(scoped)),
    lookup: vi.fn(),
    read: vi.fn(),
  };
});

vi.mock('@disco/core/db', () => ({
  runWithTenantDatabaseScope: scope,
  UploadRepository: class {
    constructor(db: TenantScopedDatabase) {
      if (db !== scoped) throw new Error('Unscoped repository');
    }
    findOwned = lookup;
  },
}));
vi.mock('../utils/upload-staging.js', () => ({ getUploadStagingStore: () => ({ read }) }));

const owner = { tenantId: 'tenant-one', userId: 'account-one' };
const sessionId = 'session-one';
const ref = 'upl_12345678-1234-4def-9abc-123456789abc';
const empty = Buffer.concat([Buffer.from('504b0506', 'hex'), Buffer.alloc(18)]);
const metadata = {
  ...owner,
  createdBy: owner.userId,
  ref,
  sessionId,
  agentId: 'agent-one',
  displayName: 'photo.ZIP',
  originalName: 'photo.zip',
  mimeType: 'application/zip',
  status: 'active',
  provenance: 'browser',
  size: empty.byteLength,
  expiresAt: null,
  checksum: createHash('sha256').update(empty).digest('hex'),
};
const db = {} as TenantScopeAwareDatabase;
const load = () => readEvidenceArchive(db, owner, sessionId, ref);

describe('readEvidenceArchive', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    lookup.mockResolvedValue(metadata);
    read.mockImplementation(() => Readable.from([empty.subarray(0, 3), empty.subarray(3)]));
  });
  it('reads bytes only after an exact lookup inside the tenant boundary', async () => {
    expect(await load()).toEqual(empty);
    expect(scope).toHaveBeenCalledWith(db, owner.tenantId, expect.any(Function));
    expect(lookup).toHaveBeenCalledWith(owner.tenantId, ref);
    expect(read).toHaveBeenCalledWith({
      ref,
      tenantId: owner.tenantId,
      createdBy: owner.userId,
      sessionId,
      agentId: metadata.agentId,
    });
  });
  it('accepts the decimal BIGINT size returned by postgres.js', async () => {
    lookup.mockResolvedValue({ ...metadata, size: String(empty.length) });
    expect(await load()).toEqual(empty);
  });
  it('accepts verified ZIP files missing an optional legacy digest', async () => {
    lookup.mockResolvedValue({
      ...metadata,
      checksum: null,
      mimeType: 'application/x-zip-compressed',
    });
    expect(await load()).toEqual(empty);
  });
  it('rejects file paths and incomplete ownership before hitting the database', async () => {
    expect(await readEvidenceArchive(db, owner, sessionId, '../../example.zip')).toBeUndefined();
    expect(
      await readEvidenceArchive(db, { ...owner, tenantId: '' }, sessionId, ref)
    ).toBeUndefined();
    expect(await readEvidenceArchive(db, owner, '', ref)).toBeUndefined();
    expect(scope).not.toHaveBeenCalled();
  });
  it.each([
    { tenantId: 'tenant-two' },
    { createdBy: 'account-two' },
    { sessionId: 'session-two' },
    { ref: 'other' },
    { status: 'pending' },
    { status: 'deleting' },
    { provenance: 'tool-preview' },
    { expiresAt: '2001-01-01T00:00:00Z' },
    { expiresAt: 'invalid' },
    { originalName: 'image.png' },
    { displayName: 'archive.zip.exe' },
    { mimeType: 'application/pdf' },
    { size: 0 },
    { size: 64 * 1024 * 1024 + 1 },
    { size: NaN },
    { size: '22.0' },
    { size: '2.2e1' },
    { size: '67108865' },
  ])('refuses metadata mismatch %j before opening the store', async (patch) => {
    lookup.mockResolvedValue({ ...metadata, ...patch });
    expect(await load()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
  it('stops on excess bytes even if the uploader omitted a checksum', async () => {
    lookup.mockResolvedValue({ ...metadata, checksum: null });
    const excess = Readable.from([empty, Buffer.of(0)]);
    read.mockResolvedValue(excess);
    expect(await load()).toBeUndefined();
    expect(excess.destroyed).toBe(true);
  });
  it('rejects truncated, altered, or mislabeled payloads', async () => {
    read.mockResolvedValueOnce(Readable.from(empty.subarray(0, -1)));
    expect(await load()).toBeUndefined();
    const altered = Buffer.from(empty);
    altered[6]++;
    read.mockResolvedValueOnce(Readable.from(altered));
    expect(await load()).toBeUndefined();
    read.mockResolvedValueOnce(Readable.from(Buffer.alloc(empty.length)));
    lookup.mockResolvedValue({ ...metadata, checksum: null });
    expect(await load()).toBeUndefined();
  });
  it('does not expose a path or storage error when a file disappears', async () => {
    lookup.mockResolvedValueOnce(null);
    expect(await load()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    read.mockRejectedValueOnce(new Error('not found'));
    expect(await load()).toBeUndefined();
  });
});

describe('readEvidenceMap', () => {
  let png: Buffer;
  let checksum: string;
  const imageMetadata = {
    ...metadata,
    originalName: 'map.png',
    displayName: 'map.PNG',
    mimeType: 'image/png',
  };
  const loadMap = (hash = checksum, large = false) =>
    readEvidenceMap(db, owner, sessionId, ref, hash, large);
  beforeEach(async () => {
    vi.resetAllMocks();
    png = await sharp({ create: { width: 3200, height: 160, channels: 3, background: '#808080' } })
      .png()
      .toBuffer();
    checksum = createHash('sha256').update(png).digest('hex');
    lookup.mockResolvedValue({ ...imageMetadata, size: String(png.length), checksum });
    read.mockImplementation(() => Readable.from(png));
  });
  it.each([false, true])('rasterizes the verified PNG with large=%s', async (large) => {
    const result = await loadMap(checksum, large);
    expect(result).toBeInstanceOf(Buffer);
    expect(await sharp(result).metadata()).toMatchObject({
      width: large ? 2800 : 1440,
      format: 'webp',
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({
      ref,
      tenantId: owner.tenantId,
      createdBy: owner.userId,
      sessionId,
      agentId: imageMetadata.agentId,
    });
  });
  it('rejects absent or unmatched trusted evidence digests', async () => {
    expect(await loadMap('')).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
    expect(await loadMap('0'.repeat(64))).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    lookup.mockResolvedValue({ ...imageMetadata, size: png.length, checksum: null });
    expect(await loadMap('0'.repeat(64))).toBeUndefined();
    expect(await loadMap()).toBeInstanceOf(Buffer);
  });
  it('recomputes uploaded hashes and refuses invalid or mislabeled bytes', async () => {
    read.mockResolvedValueOnce(Readable.from(Buffer.alloc(png.length)));
    expect(await loadMap()).toBeUndefined();
    for (const bytes of [empty, png.subarray(0, 32)]) {
      const digest = createHash('sha256').update(bytes).digest('hex');
      lookup.mockResolvedValue({ ...imageMetadata, size: bytes.length, checksum: digest });
      read.mockResolvedValueOnce(Readable.from(bytes));
      expect(await loadMap(digest)).toBeUndefined();
    }
  });
  it.each([
    { createdBy: 'other' },
    { tenantId: 'other' },
    { sessionId: 'other' },
    { ref: 'other' },
    { provenance: 'tool-preview' },
    { status: 'deleting' },
    { expiresAt: '2000-01-01T00:00:00Z' },
    { mimeType: 'image/jpeg' },
    { originalName: 'map.webp' },
    { displayName: 'map.zip' },
  ])('refuses to access mismatched map %j', async (patch) => {
    lookup.mockResolvedValue({ ...imageMetadata, size: png.length, checksum, ...patch });
    expect(await loadMap()).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});
