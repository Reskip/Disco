import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import {
  runWithTenantDatabaseScope,
  type TenantScopeAwareDatabase,
  UploadRepository,
} from '@disco/core/db';
import { isUploadRef, type KnowledgeOwner, type TenantID, type UploadRef } from '@disco/core/types';
import { getUploadStagingStore } from '../utils/upload-staging.js';
import { createUploadThumbnail } from '../utils/upload-thumbnail.js';

const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const ZIP_TYPES = new Set(['application/zip', 'application/x-zip-compressed']);
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');

/** Only original uploads can serve as evidence. Never resolve a path from the transcript. */
async function readVerifiedUpload(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  sessionId: string,
  ref: string,
  file: { ext: '.zip' } | { ext: '.png'; expected: string }
): Promise<Buffer | undefined> {
  if (!owner.tenantId || !owner.userId || !sessionId || !isUploadRef(ref)) return;
  try {
    // findOwned confines the lookup to a tenant via RLS. Within that tenant
    // both the account and the source conversation still have to match.
    const upload = await runWithTenantDatabaseScope(db, owner.tenantId, (scoped) =>
      new UploadRepository(scoped).findOwned(owner.tenantId as TenantID, ref as UploadRef)
    );
    if (!upload) return;
    // postgres.js can return a BIGINT as a decimal string, even though the
    // shared Upload interface describes SQLite's numeric representation.
    const rawSize: unknown = upload.size;
    const size =
      typeof rawSize === 'string' && /^\d{1,8}$/.test(rawSize) ? Number(rawSize) : rawSize;
    if (
      upload.tenantId !== owner.tenantId ||
      upload.createdBy !== owner.userId ||
      upload.sessionId !== sessionId ||
      upload.ref !== ref ||
      upload.status !== 'active' ||
      upload.provenance !== 'browser' ||
      (upload.expiresAt !== null && !(Date.parse(upload.expiresAt) > Date.now())) ||
      extname(upload.originalName).toLowerCase() !== file.ext ||
      extname(upload.displayName).toLowerCase() !== file.ext ||
      (file.ext === '.zip'
        ? !ZIP_TYPES.has(upload.mimeType.toLowerCase())
        : upload.mimeType.toLowerCase() !== 'image/png') ||
      (file.ext === '.png' &&
        upload.checksum !== null &&
        upload.checksum.toLowerCase() !== file.expected) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 22 ||
      size > MAX_UPLOAD_BYTES
    )
      return;

    const { tenantId, createdBy, agentId } = upload;
    const stream = await getUploadStagingStore().read({
      tenantId,
      createdBy,
      sessionId: upload.sessionId,
      agentId,
      ref: upload.ref,
    });
    const digest = createHash('sha256');
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    for await (const chunk of stream) {
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > bytes.length - offset) return;
      digest.update(chunk);
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== bytes.length) return;
    const hash = digest.digest('hex');
    if (upload.checksum !== null && hash !== upload.checksum.toLowerCase()) return;
    if (file.ext === '.png') {
      if (hash !== file.expected || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
        return;
      return bytes;
    }
    // Require a local file header or the end record of an empty ZIP. The
    // consumer must still validate the members and bound decompression.
    const signature = bytes.readUInt32LE();
    if (signature !== 0x04034b50 && signature !== 0x06054b50) return;
    return bytes;
  } catch {
    // Missing, revoked, inaccessible and corrupt files are indistinguishable.
    return;
  }
}

export async function readEvidenceArchive(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  sessionId: string,
  ref: string
): Promise<Buffer | undefined> {
  return readVerifiedUpload(db, owner, sessionId, ref, { ext: '.zip' });
}

/** sha256 must come from the verified archive's map, never from a request parameter. */
export async function readEvidenceMap(
  db: TenantScopeAwareDatabase,
  owner: KnowledgeOwner,
  sessionId: string,
  ref: string,
  sha256: string,
  large: boolean
): Promise<Buffer | undefined> {
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(sha256)) return;
  const png = await readVerifiedUpload(db, owner, sessionId, ref, {
    ext: '.png',
    expected: sha256.toLowerCase(),
  });
  if (!png) return;
  try {
    return await createUploadThumbnail(Readable.from(png), large ? 2800 : 1440);
  } catch {
    return;
  }
}
