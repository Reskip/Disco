// Pin an explicitly selected set of raw entries through the read-only host API.
// Never copy the evaluation labels, prompts, access token or model configuration.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKnowledgeHostClient, knowledgeHostConfigPath } from '../knowledge-host-mcp.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');

// Source text never enters the writer. Only an authenticated, in-memory read may
// return the text for segmenting or checking the evidence in another process.
export async function snapshot(client, manifest, emit, consume) {
  const seen = new Set();
  const ids = new Set();
  for (const { code, entryId: id, kind, contentHash, charsUtf16 } of manifest.sources) {
    if (
      !/^S[0-9]+$/.test(code) ||
      !/^kb_[0-9a-f]{64}$/.test(id) ||
      !/^[a-f0-9]{64}$/.test(contentHash) ||
      !['conversation', 'document'].includes(kind) ||
      !Number.isSafeInteger(charsUtf16) ||
      charsUtf16 < 0 ||
      seen.has(code) ||
      ids.has(id)
    ) {
      throw new Error('Invalid or duplicate selection');
    }
    seen.add(code);
    ids.add(id);
    let body = '';
    for (;;) {
      const part = await client.call('disco_knowledge_read', {
        id,
        offset: body.length,
        limit: 40000,
        contentHash,
      });
      if (
        part.entry.kind !== kind ||
        part.entry.id !== id ||
        part.entry.historical ||
        part.contentHash !== contentHash ||
        part.offset !== body.length ||
        part.totalCharacters !== charsUtf16 ||
        typeof part.markdown !== 'string' ||
        body.length + part.markdown.length > charsUtf16 ||
        (part.hasMore && !part.markdown)
      ) {
        throw new Error(`Archive changed: ${code}`);
      }
      body += part.markdown;
      if (!part.hasMore) break;
    }
    if (body.length !== charsUtf16 || sha(body) !== contentHash)
      throw new Error(`Invalid hash: ${code}`);
    await emit({ code, id, kind, contentHash, charsUtf16 });
    if (consume) await consume(code, body);
  }
  return ids.size;
}

async function main() {
  const [configPath, file, output] = process.argv.slice(2);
  const json = async (path) => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  if (configPath === '--resolve') {
    // Never allow accidental output to the user's terminal or a redirected file.
    const { fstatSync, readFileSync } = await import('node:fs');
    const pipe = fstatSync(1);
    // On Windows Node reports anonymous pipes with S_IFIFO mode but isFIFO()
    // is always false. Reject files and consoles on every platform.
    const windowsPipe = process.platform === 'win32' && (pipe.mode & 0xf000) === 0x1000;
    if (!windowsPipe && !pipe.isFIFO() && !pipe.isSocket()) {
      throw new Error('Private output pipe required');
    }
    const config = knowledgeHostConfigPath();
    if (!config || !isAbsolute(config)) throw new Error('Host configuration required');
    const client = createKnowledgeHostClient(await json(config));
    const manifest = JSON.parse(readFileSync(0, 'utf8'));
    const bodies = {};
    await snapshot(
      client,
      manifest,
      () => {},
      (code, body) => {
        bodies[code] = body;
      }
    );
    process.stdout.write(JSON.stringify(bodies));
    return;
  }
  const project = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  if (
    !output ||
    !isAbsolute(output) ||
    !(relative(project, output).startsWith('..') || isAbsolute(relative(project, output)))
  )
    throw new Error('Choose a new private directory outside the repository');
  const client = createKnowledgeHostClient(await json(configPath));
  await mkdir(output, { recursive: false });
  const pins = [];
  const count = await snapshot(client, await json(file), async (data) => {
    pins.push(data);
    await writeFile(join(output, `${data.code}.json`), JSON.stringify(data), { flag: 'wx' });
  });
  const hash = createHash('sha256');
  for (const pin of pins.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))) {
    hash.update(JSON.stringify([pin.code, pin.id, pin.kind, pin.contentHash, pin.charsUtf16]));
  }
  await writeFile(
    join(output, 'ready.json'),
    JSON.stringify({ format: 'references-v1', count, digest: hash.digest('hex') }),
    { flag: 'wx' }
  );
  console.log(count, 'versioned sources verified');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
