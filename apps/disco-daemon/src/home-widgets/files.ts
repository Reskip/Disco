import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveDiscoUserWorkspaceDirectory } from '@disco/core';
import { getUserWorkspacesRoot } from '@disco/core/config';
import { AppVariableRepository, type TenantScopedDatabase } from '@disco/core/db';
import type { KnowledgeOwner } from '@disco/core/types';
import { z } from 'zod';
import {
  digest,
  type StoredWidget,
  segment,
  tiles,
  view,
  WidgetError,
  widget,
  widgetId,
} from './schema.js';

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const unsafe = () => new WidgetError('控件路径不可用', 403);
const indexSchema = z
  .object({
    owner: z.string(),
    revision: z.string(),
    tiles,
    datasets: z.array(segment),
    cards: z.array(z.object({ id: widgetId, name: segment })).max(32),
  })
  .strict();
export type HomeIndex = z.infer<typeof indexSchema>;
const manifest = widget.omit({ run: true, render: true, ui: true }).extend({
  interactive: z.literal(true).optional(),
  owner: z.string(),
  tokens: z.record(z.string(), z.string()),
  view: view.optional(),
  error: z.string().max(256).optional(),
});
export type SavedCard = StoredWidget &
  Pick<z.infer<typeof manifest>, 'owner' | 'tokens' | 'view' | 'error'>;
const dataEnvelope = z.object({ owner: z.string(), value: z.unknown() }).strict();
const reserved = 'desktop.json';
const journal = 'home-widget-commit-v1';
const changeSchema = z
  .object({
    path: z.string(),
    before: z.string().regex(/^[a-f0-9]{64}$/),
    value: z.string().nullable(),
  })
  .strict();
const intentSchema = z
  .object({
    owner: z.string(),
    commit: z.string().uuid(),
    files: z.array(changeSchema),
  })
  .strict();
const staged = new WeakSet<object>();

// No path is accepted from the client. The only variable components are validated single
// segments, including when reading an existing, possibly modified, on-disk manifest.
export class WidgetFiles {
  readonly ownerKey: string;
  private readonly root: string;
  private readonly parent: string;
  private pending = new Map<string, string | null>();
  private cleanup = new Set<string>();
  constructor(owner: KnowledgeOwner, base = getUserWorkspacesRoot(owner.tenantId)) {
    if (!/^[a-z0-9_-]{1,64}$/.test(owner.userId) || !owner.tenantId) throw unsafe();
    this.ownerKey = digest([owner.tenantId, owner.userId]);
    this.parent = resolve(base);
    this.root = resolveDiscoUserWorkspaceDirectory(this.parent, owner.userId);
  }
  private async verify(path: string, create: boolean) {
    const rel = relative(this.parent, path);
    if (!rel || rel.startsWith('..') || rel.includes(':')) throw unsafe();
    let folder = this.parent;
    if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
    // Reject junctions, symlinks and non-canonical ancestors. Walk before creating children.
    for (const part of ['', ...rel.split(/[\\/]/u)]) {
      folder = join(folder, part);
      if (create && part)
        await mkdir(folder, { mode: 0o700 }).catch((e) => {
          if (e.code !== 'EEXIST') throw e;
        });
      const st = await lstat(folder);
      if (
        !st.isDirectory() ||
        st.isSymbolicLink() ||
        relative(folder, await realpath(folder)) !== ''
      )
        throw unsafe();
    }
  }
  private async read(path: string) {
    if (this.pending.has(path)) return this.pending.get(path) ?? null;
    try {
      await this.verify(dirname(path), false);
      const stat = await lstat(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size > 1024 * 1024 ||
        relative(path, await realpath(path)) !== ''
      )
        throw unsafe();
      const f = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const opened = await f.stat();
        if (
          opened.ino !== stat.ino ||
          opened.dev !== stat.dev ||
          opened.nlink !== 1 ||
          !opened.isFile()
        )
          throw unsafe();
        return await f.readFile('utf8');
      } finally {
        await f.close();
      }
    } catch (e) {
      if (missing(e)) return null;
      throw e;
    }
  }
  private async replace(path: string, content: string | null) {
    if (content === null) {
      try {
        await this.verify(dirname(path), false);
        await unlink(path);
      } catch (e) {
        if (!missing(e)) throw e;
      }
      return;
    }
    await this.verify(dirname(path), true);
    const tmp = join(dirname(path), '.' + randomUUID() + '.tmp');
    const f = await open(tmp, 'wx', 0o600);
    try {
      try {
        await f.writeFile(content, 'utf8');
        await f.sync();
      } finally {
        await f.close();
      }
      await this.verify(dirname(path), false);
      await rename(tmp, path);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
  // Serialize only paths produced by the validated file methods below. Validate
  // them again during replay: this journal must never become a generic file API.
  private destination(relativePath: string) {
    const [root, key, sub, file, ...rest] = relativePath.split('/');
    if (root === 'widgets') {
      if (key === reserved && sub === undefined) return this.indexPath;
      const base = this.folder(key);
      if (sub === 'widget.json' && file === undefined) return join(base, sub);
      if (
        !rest.length &&
        ((sub === 'ui' && (file === 'render.js' || file === 'scene.js')) ||
          (sub === 'scripts' && file === 'run.js'))
      )
        return join(base, sub, file);
    } else if (root === 'data') {
      if (sub === undefined && key?.endsWith('.json')) return this.dataPath(key.slice(0, -5));
      if (key === '.widget-progress' && file === undefined && /^[a-f0-9]{64}\.json$/.test(sub))
        return join(this.root, root, key, sub);
    } else if (
      root === 'standalone' &&
      sub === '.disco' &&
      file === 'widget' &&
      rest.length === 1 &&
      rest[0].endsWith('.json')
    ) {
      return this.studioFile(key, rest[0].slice(0, -5));
    }
    throw unsafe();
  }
  async needsRecovery(tx: TenantScopedDatabase) {
    return !!(await new AppVariableRepository(tx).find(journal, this.ownerKey));
  }
  // Store a short-lived redo record in the same transaction as the schedule.
  // No live file is changed until the outermost database commit succeeds.
  async stage(tx: TenantScopedDatabase) {
    const pending = this.pending;
    this.pending = new Map();
    const files: z.infer<typeof changeSchema>[] = [];
    for (const [p, value] of pending) {
      const path = relative(this.root, p).replaceAll('\\', '/');
      if (this.destination(path) !== p) throw unsafe();
      if (value !== null && Buffer.byteLength(value) > 1024 * 1024)
        throw new WidgetError('控件文件过大');
      const old = await this.read(p);
      if (value === old) continue;
      files.push({ path, value, before: digest(old) });
    }
    if (!files.length) return false;
    const repo = new AppVariableRepository(tx);
    if (await this.needsRecovery(tx)) throw new WidgetError('上次保存尚未完成，请重试', 409);
    await repo.set({
      namespace: journal,
      key: this.ownerKey,
      encrypted: !!process.env.DISCO_MASTER_SECRET,
      value: JSON.stringify({ owner: this.ownerKey, commit: randomUUID(), files }),
    });
    staged.add(tx);
    return true;
  }
  // Called under the owning user's row lock. A crash can leave a prefix
  // installed. Accept only the pre-image or exactly the committed bytes.
  async recover(tx: TenantScopedDatabase) {
    const repo = new AppVariableRepository(tx);
    const payload = await repo.getPlain(journal, this.ownerKey);
    if (payload === null) return;
    if (staged.has(tx)) throw new WidgetError('请在保存完成后重新读取控件', 409);
    const intent = intentSchema.parse(JSON.parse(payload));
    if (intent.owner !== this.ownerKey) throw unsafe();
    const todo: Array<{ path: string; value: string | null; before: string }> = [];
    for (const item of intent.files) {
      const path = this.destination(item.path);
      const actual = await this.read(path);
      if (actual !== item.value) {
        if (digest(actual) !== item.before)
          throw new WidgetError('保存期间控件文件已被外部修改，已停止恢复', 409);
        todo.push({ ...item, path });
      }
      if (item.value === null && item.path.startsWith('widgets/')) this.cleanup.add(dirname(path));
    }
    for (const { path, value, before } of todo) {
      if (digest(await this.read(path)) !== before)
        throw new WidgetError('控件文件已变化，已停止恢复', 409);
      await this.replace(path, value);
      if ((await this.read(path)) !== value) throw new WidgetError('控件保存校验失败，请重试', 503);
    }
    for (const folder of [...this.cleanup].sort((a, b) => b.length - a.length)) {
      try {
        await this.verify(folder, false);
        await rmdir(folder);
      } catch {
        /* Never recurse or remove user files. */
      }
    }
    await repo.delete(journal, this.ownerKey);
  }
  // Only the service supplies these paths, after re-checking the standalone session owner.
  private studioFile(sid: string, ref: string) {
    if (!/^[a-f0-9-]{12,40}$/.test(sid) || !/^(head|[a-f0-9]{64})$/.test(ref)) throw unsafe();
    return join(this.root, 'standalone', sid, '.disco', 'widget', ref + '.json');
  }
  async readStudio(sid: string, ref = 'head') {
    const content = await this.read(this.studioFile(sid, ref));
    if (content === null) return null;
    const envelope = JSON.parse(content);
    if (envelope.owner !== this.ownerKey || envelope.session !== sid) throw unsafe();
    return envelope.value;
  }
  putStudio(sid: string, ref: string, value: unknown) {
    this.pending.set(
      this.studioFile(sid, ref),
      JSON.stringify({ owner: this.ownerKey, session: sid, value })
    );
  }
  private get indexPath() {
    return join(this.root, 'widgets', reserved);
  }
  async index() {
    const raw = await this.read(this.indexPath);
    if (raw === null) return null;
    const idx = indexSchema.parse(JSON.parse(raw));
    if (idx.owner !== this.ownerKey) throw unsafe();
    return idx;
  }
  putIndex(idx: HomeIndex) {
    if (idx.owner !== this.ownerKey) throw unsafe();
    this.pending.set(this.indexPath, JSON.stringify(indexSchema.parse(idx)));
  }
  private folder(name: string) {
    return join(this.root, 'widgets', segment.parse(name));
  }
  async card(ref: { id: string; name: string }) {
    const base = this.folder(ref.name);
    const metadata = manifest.parse(
      JSON.parse((await this.read(join(base, 'widget.json'))) ?? 'null')
    );
    if (metadata.owner !== this.ownerKey || metadata.id !== ref.id || metadata.name !== ref.name)
      throw unsafe();
    const render = await this.read(join(base, 'ui', 'render.js'));
    const run = await this.read(join(base, 'scripts', 'run.js'));
    const { owner, tokens, view, error, interactive, ...rest } = metadata;
    const ui = interactive ? await this.read(join(base, 'ui', 'scene.js')) : undefined;
    return { ...widget.parse({ ...rest, render, run, ui }), owner, tokens, view, error };
  }
  async putCard(card: SavedCard, existing: boolean) {
    const base = this.folder(card.name);
    if (!existing) {
      // A same-named personal directory is never silently adopted.
      try {
        await this.verify(base, false);
        throw new WidgetError('控件目录已存在，请更换名称', 409);
      } catch (e) {
        if (!missing(e)) throw e;
      }
    }
    const { render, run, ui, ...metadata } = card;
    if (ui || existing) this.pending.set(join(base, 'ui', 'scene.js'), ui ?? null);
    this.pending.set(join(base, 'ui', 'render.js'), render);
    this.pending.set(join(base, 'scripts', 'run.js'), run);
    this.pending.set(
      join(base, 'widget.json'),
      JSON.stringify(manifest.parse({ ...metadata, interactive: ui ? true : undefined }), null, 2)
    );
  }
  removeCard(card: SavedCard) {
    const base = this.folder(card.name);
    for (const [sub, file] of [
      ['ui', 'render.js'],
      ['ui', 'scene.js'],
      ['scripts', 'run.js'],
      ['', 'widget.json'],
    ]) {
      this.pending.set(join(base, sub, file), null);
    }
  }
  // Read ordinary data documents only, never plugin code, hidden directories
  // or agent configuration. Traverse the same verified owner root as data().
  async documents(filter: (path: string) => boolean, target?: string) {
    const matches: string[] = [];
    const folders = ['standalone', 'agents', 'data'];
    const permitted = (name: string) =>
      /^[^.:/\\][^:/\\]*$/u.test(name) &&
      !/^(?:node_modules|dist|build|vendor|__pycache__|skills|coverage)$/iu.test(name);
    const safeDocument = (name: string) =>
      /\.(?:csv|tsv|jsonl?|txt|md|markdown|gpx)$/iu.test(name) &&
      !/(?:^(?:agents|identity|responsibilities|memory|user|readme|package(?:-lock)?)\.|credential|token[._-]|auth\.json|password|secret|密钥|密码)/iu.test(
        name
      );
    if (target) {
      const parts = target.split('/');
      if (
        !folders.includes(parts[0]) ||
        parts.length < 2 ||
        !parts.every(permitted) ||
        !safeDocument(parts.at(-1)!)
      )
        throw unsafe();
      const text = await this.read(join(this.root, ...parts));
      if (text === null) throw new WidgetError('找不到该账号的文件', 404);
      return { matches: [target], text };
    }
    let partial = false;
    let visited = 0;
    while (folders.length && matches.length < 80 && visited < 240) {
      const relative = folders.shift()!;
      const folder = join(this.root, relative);
      visited++;
      try {
        await this.verify(folder, false);
        const entries = await readdir(folder, { withFileTypes: true });
        for (const e of entries) {
          if (e.isSymbolicLink() || !permitted(e.name)) continue;
          const path = relative + '/' + e.name;
          if (e.isDirectory()) {
            if (folders.length < 512 && path.split('/').length < 8) folders.push(path);
            else partial = true;
          }
          if (e.isFile() && safeDocument(e.name) && filter(path)) {
            if (path.length > 240 || matches.length >= 80) partial = true;
            else matches.push(path);
          }
        }
      } catch (e) {
        if (!missing(e) && !(e instanceof WidgetError)) throw e;
      }
    }
    return { matches, partial: partial || folders.length > 0 };
  }
  // Progress is private to a single schedule. It must never appear among
  // datasets, browser payloads or account file samples.
  private progressPath(id: string, key: string) {
    return join(this.root, 'data', '.widget-progress', digest([this.ownerKey, id, key]) + '.json');
  }
  async readProgress(id: string, key: string, hash?: string) {
    if (!hash) return;
    const text = await this.read(this.progressPath(id, key));
    if (text === null) return;
    const value = JSON.parse(text);
    if (digest(value) === hash) return value as unknown;
  }
  putProgress(id: string, key: string, value: unknown | null) {
    this.pending.set(this.progressPath(id, key), value === null ? null : JSON.stringify(value));
  }
  private dataPath(name: string) {
    return join(this.root, 'data', segment.parse(name) + '.json');
  }
  async data(name: string) {
    const raw = await this.read(this.dataPath(name));
    if (raw === null) return null;
    const envelope = dataEnvelope.safeParse(JSON.parse(raw));
    if (!envelope.success || envelope.data.owner !== this.ownerKey)
      throw new WidgetError('个人数据名称冲突或不可用', 409);
    return envelope.data.value;
  }
  async putData(name: string, value: unknown) {
    await this.data(name);
    this.pending.set(this.dataPath(name), JSON.stringify({ owner: this.ownerKey, value }));
  }
}
