/**
 * Read-through snapshots only. Begin a scope after successful authentication.
 * A scope is also a generation token for callers doing asynchronous work.
 */
type Scope = { owner: string; user: string; tenant: string };
type Metadata = { key: string; saved: number; bytes: number };
type Entry = Metadata & { value: unknown };
const MiB = 1024 * 1024;
const maxAge = 7 * 86400_000;
const memory = new Map<string, Entry>();
const reads = new Map<string, Promise<unknown>>();
const stores = ['views', 'sizes'];
let current: Scope | undefined;
let opening: Promise<IDBDatabase | undefined> | undefined;

export function viewScope(expectedUserId?: string): Readonly<Scope> | undefined {
  return !expectedUserId || current?.user === expectedUserId ? current : undefined;
}

// Only tiny first-paint values belong here. Large or private content stays in IndexedDB.
const headerKeys = ['home:quota', 'wiki:progress'] as const;
type HeaderKey = (typeof headerKeys)[number];
type HeaderSnapshot = { expires: number; value: unknown };
const headers = new Map<HeaderKey, HeaderSnapshot>();
const headerKey = (scope: Scope, key: HeaderKey) => `disco:header:v1:${scope.owner}:${key}`;

function clearHeader(scope: Scope, key: HeaderKey) {
  headers.delete(key);
  try {
    window.localStorage.removeItem(headerKey(scope, key));
  } catch {
    // Storage can be disabled.
  }
}

export function peekHeader<T>(key: HeaderKey): T | undefined {
  if (!current) return;
  try {
    const row: HeaderSnapshot | null =
      headers.get(key) ??
      JSON.parse(window.localStorage.getItem(headerKey(current, key)) ?? 'null');
    if (!row) return;
    if (!Number.isFinite(row.expires) || row.expires <= Date.now()) {
      clearHeader(current, key);
      return;
    }
    headers.set(key, row);
    return row.value as T;
  } catch {
    return;
  }
}

export function saveHeader(key: HeaderKey, value: unknown, expires: number) {
  if (!current) return;
  if (!value || !Number.isFinite(expires) || expires <= Date.now()) {
    clearHeader(current, key);
    return;
  }
  const snapshot = { value, expires };
  headers.set(key, snapshot);
  try {
    window.localStorage.setItem(headerKey(current, key), JSON.stringify(snapshot));
  } catch {
    // Keep the tab's in-memory copy.
  }
}

function openDatabase() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined);
  if (!opening) {
    opening = new Promise<IDBDatabase | undefined>((resolve) => {
      const request = indexedDB.open('disco-views-v1', 1);
      request.onupgradeneeded = () => {
        for (const name of stores) request.result.createObjectStore(name);
      };
      request.onerror = () => resolve(undefined);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          opening = undefined;
        };
        db.onclose = () => {
          opening = undefined;
        };
        resolve(db);
      };
    }).catch(() => undefined);
  }
  return opening;
}

// Storage can be disabled, full or temporarily blocked. Never hold up a network request.
async function storage() {
  if (typeof indexedDB === 'undefined') return;
  let timer: number | undefined;
  try {
    return await Promise.race([
      openDatabase(),
      new Promise<undefined>((resolve) => {
        timer = window.setTimeout(() => resolve(undefined), 300);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function remember(entry: Entry) {
  memory.delete(entry.key);
  memory.set(entry.key, entry);
  let size = 0;
  let count = 0;
  for (const cached of [...memory.values()].reverse()) {
    size += cached.bytes;
    if (++count > 80 || size > 24 * MiB) memory.delete(cached.key);
  }
}

function transactionDone(tx: IDBTransaction) {
  return new Promise<void>((resolve) => {
    tx.oncomplete = tx.onabort = () => resolve();
  });
}

function range(owner: string, prefix: string) {
  return IDBKeyRange.bound([owner, prefix], [owner, prefix + '\uffff']);
}

async function remove(scope: Scope, key: string, prefix: boolean) {
  try {
    const db = await openDatabase();
    if (!db) return;
    const tx = db.transaction(stores, 'readwrite');
    const match = prefix ? range(scope.owner, key) : [scope.owner, key];
    for (const name of stores) tx.objectStore(name).delete(match);
    await transactionDone(tx);
  } catch {
    // A failed cache transaction must not interrupt sign-out or deletion.
  }
}

export function setViewOwner(daemon: string, tenant: string, user: string) {
  const owner = JSON.stringify([daemon, tenant, user]);
  if (current?.owner === owner) return;
  clearViewOwner();
  if (user) current = { owner, user, tenant };
}

export function clearViewOwner() {
  const old = current;
  current = undefined;
  if (old) for (const key of headerKeys) clearHeader(old, key);
  memory.clear();
  reads.clear();
  if (old) void remove(old, '', true);
}

function invalidate(key: string, prefix: boolean) {
  if (current) {
    for (const item of headerKeys) {
      if (prefix ? item.startsWith(key) : item === key) clearHeader(current, item);
    }
  }
  for (const collection of [memory, reads]) {
    for (const item of collection.keys()) {
      if (prefix ? item.startsWith(key) : item === key) collection.delete(item);
    }
  }
  return current ? remove(current, key, prefix) : Promise.resolve();
}

export function dropView(key: string) {
  return invalidate(key, false);
}

export function dropViews(prefix: string) {
  return invalidate(prefix, true);
}

export function peekView<T>(key: string): T | undefined {
  const entry = memory.get(key);
  if (!entry || !current) return;
  if (Date.now() - entry.saved > maxAge) {
    memory.delete(key);
    return;
  }
  return entry.value as T;
}

export async function readView<T>(key: string): Promise<T | undefined> {
  const scope = current;
  if (!scope) return;
  const immediate = peekView<T>(key);
  if (immediate !== undefined) return immediate;
  const existing = reads.get(key);
  if (existing) return existing as Promise<T | undefined>;
  const task: Promise<T | undefined> = storage()
    .then(async (db) => {
      if (!db || scope !== current || reads.get(key) !== task) return;
      const row = await new Promise<Entry | undefined>((resolve) => {
        const get = db.transaction('views').objectStore('views').get([scope.owner, key]);
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => resolve(undefined);
      });
      if (scope !== current || reads.get(key) !== task || !row || row.key !== key) return;
      if (Date.now() - row.saved > maxAge) {
        void dropView(key);
        return;
      }
      remember(row);
      return row.value as T;
    })
    .catch(() => undefined);
  reads.set(key, task);
  try {
    return await task;
  } finally {
    if (reads.get(key) === task) reads.delete(key);
  }
}

export async function writeView<T>(key: string, value: T): Promise<void> {
  const scope = current;
  if (!scope) return;
  reads.delete(key);
  try {
    const bytes = value instanceof Blob ? value.size : JSON.stringify(value).length * 2;
    if (bytes > 8 * MiB) return dropView(key);
    const meta: Metadata = { key, saved: Date.now(), bytes };
    const entry = { ...meta, value };
    remember(entry);
    const db = await storage();
    if (!db || current !== scope || memory.get(key) !== entry) return;
    const tx = db.transaction(stores, 'readwrite');
    const sizes = tx.objectStore('sizes');
    const views = tx.objectStore('views');
    views.put(entry, [scope.owner, key]);
    sizes.put(meta, [scope.owner, key]);
    // Bound persisted history without reading back old messages or image bodies.
    const rows = sizes.getAll(range(scope.owner, ''));
    rows.onsuccess = () => {
      let total = 0;
      let count = 0;
      for (const row of (rows.result as Metadata[]).sort((a, b) => b.saved - a.saved)) {
        total += row.bytes;
        if (++count > 320 || total > 96 * MiB || meta.saved - row.saved > maxAge) {
          sizes.delete([scope.owner, row.key]);
          views.delete([scope.owner, row.key]);
        }
      }
    };
    await transactionDone(tx);
  } catch {
    // Memory remains useful when persistent storage is unavailable.
  }
}
