import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { snapshot } from './snapshot.mjs';

const body = 'A题🎨\n说明';
const id = `kb_${'a'.repeat(64)}`;
const source = {
  code: 'S01',
  entryId: id,
  kind: 'conversation',
  contentHash: createHash('sha256').update(body).digest('hex'),
  charsUtf16: body.length,
};
function fake(change) {
  return {
    async call(name, options) {
      assert.equal(name, 'disco_knowledge_read');
      assert.equal(options.contentHash, source.contentHash);
      assert.equal(options.id, id);
      const part = body.slice(options.offset, options.offset + 2);
      return {
        entry: { id, kind: source.kind },
        contentHash: source.contentHash,
        markdown: part,
        offset: options.offset,
        totalCharacters: body.length,
        hasMore: options.offset + part.length < body.length,
        ...(change?.(options) || {}),
      };
    },
  };
}
test('verification spans Unicode page boundaries but persists only source pointers', async () => {
  let seen;
  let transient;
  const n = await snapshot(
    fake(),
    { sources: [source], answers: ['ignore'] },
    (x) => {
      seen = x;
    },
    (code, s) => {
      transient = [code, s];
    }
  );
  assert.equal(n, 1);
  assert.deepEqual(transient, ['S01', body]);
  assert.deepEqual(seen, {
    code: 'S01',
    id,
    kind: source.kind,
    contentHash: source.contentHash,
    charsUtf16: body.length,
  });
  assert.equal(JSON.stringify(seen).includes('说明'), false);
});
test('detect changes on later pages, incorrect scope, invalid offsets and non-primary entries', async () => {
  for (const change of [
    { contentHash: 'b'.repeat(64) },
    { markdown: 'xx' },
    { entry: { id: 'other' } },
    { offset: 1 },
    { entry: { id, kind: source.kind, historical: true } },
    { hasMore: true, markdown: '' },
  ]) {
    let emitted = false;
    await assert.rejects(
      snapshot(
        fake((opts) => (opts.offset ? change : {})),
        { sources: [source] },
        () => {
          emitted = true;
        }
      )
    );
    assert.equal(emitted, false);
  }
});
test('repeated entry IDs and paths cannot be used as source codes', async () => {
  await assert.rejects(
    snapshot(fake(), { sources: [source, { ...source, code: 'S02' }] }, () => {})
  );
  await assert.rejects(snapshot(fake(), { sources: [{ ...source, code: '../x' }] }, () => {}));
});
