type KvRow = { key: string; value: any };
type EntityRow = { key: string; type: string; id: string; value: any; updatedAt: number };
type PendingRow = {
  id?: number;
  idempotency_key: string;
  createdAt: number;
  operations: any[];
};
type ConflictRow = {
  id?: number;
  createdAt: number;
  idempotency_key: string;
  operations: any[];
  error: { code: string; message: string; status_code: number; details?: any };
};

const DB_NAME = 'taskos_localfirst';
const DB_VERSION = 1;

let _db: IDBDatabase | null = null;

function openDb(): Promise<IDBDatabase> {
  if (_db) return Promise.resolve(_db);

  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const db = req.result;

      if (!db.objectStoreNames.contains('kv')) {
        db.createObjectStore('kv', { keyPath: 'key' });
      }

      if (!db.objectStoreNames.contains('entities')) {
        const s = db.createObjectStore('entities', { keyPath: 'key' });
        s.createIndex('by_type', 'type', { unique: false });
      }

      if (!db.objectStoreNames.contains('pending')) {
        db.createObjectStore('pending', { keyPath: 'id', autoIncrement: true });
      }

      if (!db.objectStoreNames.contains('conflicts')) {
        db.createObjectStore('conflicts', { keyPath: 'id', autoIncrement: true });
      }
    };

    req.onsuccess = () => {
      _db = req.result;
      resolve(req.result);
    };
    req.onerror = () => reject(req.error ?? new Error('indexedDB.open failed'));
  });
}

function tx<T>(db: IDBDatabase, store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const req = fn(s);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('idb request failed'));
  });
}

async function kvGet<T = any>(key: string): Promise<T | null> {
  const db = await openDb();
  const row = await tx<KvRow | undefined>(db, 'kv', 'readonly', (s) => s.get(key));
  return row ? (row as any).value : null;
}

async function kvSet(key: string, value: any): Promise<void> {
  const db = await openDb();
  await tx(db, 'kv', 'readwrite', (s) => s.put({ key, value } satisfies KvRow as any));
}

async function entityPut(type: string, id: string, value: any): Promise<void> {
  const db = await openDb();
  const key = `${type}:${id}`;
  const row: EntityRow = { key, type, id, value, updatedAt: Date.now() };
  await tx(db, 'entities', 'readwrite', (s) => s.put(row as any));
}

async function entityDelete(type: string, id: string): Promise<void> {
  const db = await openDb();
  await tx(db, 'entities', 'readwrite', (s) => s.delete(`${type}:${id}`));
}

async function entityGet(type: string, id: string): Promise<any | null> {
  const db = await openDb();
  const row = await tx<EntityRow | undefined>(db, 'entities', 'readonly', (s) => s.get(`${type}:${id}`));
  return row ? (row as any).value : null;
}

async function entitiesByType(type: string): Promise<any[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction('entities', 'readonly');
    const s = t.objectStore('entities');
    const idx = s.index('by_type');
    const req = idx.getAll(type);
    req.onsuccess = () => resolve((req.result as any[]).map((r) => r.value));
    req.onerror = () => reject(req.error ?? new Error('idb getAll failed'));
  });
}

async function entitiesClearType(type: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction('entities', 'readwrite');
    const s = t.objectStore('entities');
    const idx = s.index('by_type');
    const req = idx.openCursor(IDBKeyRange.only(type));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve();
        return;
      }
      s.delete((cursor.value as EntityRow).key);
      cursor.continue();
    };
    req.onerror = () => reject(req.error ?? new Error('idb clear by type failed'));
  });
}

async function pendingAdd(entry: PendingRow): Promise<number> {
  const db = await openDb();
  const id = await tx<any>(db, 'pending', 'readwrite', (s) => s.add(entry as any));
  return Number(id);
}

async function pendingList(limit = 50): Promise<Array<PendingRow & { id: number }>> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction('pending', 'readonly');
    const s = t.objectStore('pending');
    const req = s.getAll();
    req.onsuccess = () => {
      const rows = (req.result as any[]).slice(0, limit);
      resolve(rows as any);
    };
    req.onerror = () => reject(req.error ?? new Error('idb getAll failed'));
  });
}

async function pendingDelete(id: number): Promise<void> {
  const db = await openDb();
  await tx(db, 'pending', 'readwrite', (s) => s.delete(id));
}

async function pendingCount(): Promise<number> {
  const db = await openDb();
  const c = await tx<number>(db, 'pending', 'readonly', (s) => s.count());
  return Number(c ?? 0);
}

async function conflictAdd(row: ConflictRow): Promise<number> {
  const db = await openDb();
  const id = await tx<any>(db, 'conflicts', 'readwrite', (s) => s.add(row as any));
  return Number(id);
}

async function conflictList(limit = 200): Promise<Array<ConflictRow & { id: number }>> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction('conflicts', 'readonly');
    const s = t.objectStore('conflicts');
    const req = s.getAll();
    req.onsuccess = () => resolve((req.result as any[]).slice(0, limit) as any);
    req.onerror = () => reject(req.error ?? new Error('idb getAll failed'));
  });
}

async function conflictDelete(id: number): Promise<void> {
  const db = await openDb();
  await tx(db, 'conflicts', 'readwrite', (s) => s.delete(id));
}

async function conflictCount(): Promise<number> {
  const db = await openDb();
  const c = await tx<number>(db, 'conflicts', 'readonly', (s) => s.count());
  return Number(c ?? 0);
}

function applyEventToEntityStore(eventType: string, payload: any) {
  if (eventType === 'list.created' || eventType === 'list.updated') {
    const l = payload?.list;
    if (l?.id) return entityPut('list', l.id, l);
  }

  if (
    eventType === 'task.created' ||
    eventType === 'task.updated' ||
    eventType === 'task.deleted' ||
    eventType === 'task.restored'
  ) {
    const t = payload?.task;
    if (t?.id) return entityPut('task', t.id, t);
  }

  if (eventType === 'timeblock.deleted') {
    const id = payload?.timeblock_id;
    if (id) return entityDelete('time_block', id);
  }

  if (eventType.startsWith('timeblock.')) {
    const b = payload?.time_block;
    if (b?.id) return entityPut('time_block', b.id, b);
  }

  if (eventType === 'notification_settings.updated') {
    const s = payload?.settings;
    if (s?.workspaceId) return entityPut('notification_settings', s.workspaceId, s);
  }

  return Promise.resolve();
}

async function applyOperationsLocally(operations: any[]) {
  for (const op of operations ?? []) {
    if (!op || typeof op.type !== 'string') continue;

    if (op.type === 'list.create') {
      const l = op.list ?? {};
      const id = l.id ?? `local_${Date.now()}_${Math.random().toString(16).slice(2)}`;
      await entityPut('list', id, { id, name: l.name ?? '', sortOrder: l.sortOrder ?? 0 });
      continue;
    }

    if (op.type === 'task.create') {
      const t = op.task ?? {};
      const id = t.id ?? `local_${Date.now()}_${Math.random().toString(16).slice(2)}`;
      await entityPut('task', id, { ...t, id, version: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      continue;
    }

    if (op.type === 'task.update') {
      const before = await entityGet('task', op.taskId);
      if (!before) continue;
      const patch = op.patch ?? {};
      const after = { ...before, ...patch, version: (before.version ?? 0) + 1, updatedAt: new Date().toISOString() };
      await entityPut('task', op.taskId, after);
      continue;
    }

    if (op.type === 'task.soft_delete') {
      const before = await entityGet('task', op.taskId);
      if (!before) continue;
      const after = { ...before, deletedAt: new Date().toISOString(), version: (before.version ?? 0) + 1, updatedAt: new Date().toISOString() };
      await entityPut('task', op.taskId, after);
      continue;
    }

    if (op.type === 'task.restore') {
      const before = await entityGet('task', op.taskId);
      if (!before) continue;
      const after = { ...before, deletedAt: null, version: (before.version ?? 0) + 1, updatedAt: new Date().toISOString() };
      await entityPut('task', op.taskId, after);
      continue;
    }

    if (op.type === 'timeblock.create') {
      const b = op.timeblock ?? {};
      const id = b.id ?? `local_${Date.now()}_${Math.random().toString(16).slice(2)}`;
      await entityPut('time_block', id, { ...b, id, version: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      continue;
    }

    if (op.type === 'timeblock.move') {
      const before = await entityGet('time_block', op.timeblockId);
      if (!before) continue;
      const after = { ...before, startAt: op.startAt, endAt: op.endAt, version: (before.version ?? 0) + 1, updatedAt: new Date().toISOString() };
      await entityPut('time_block', op.timeblockId, after);
      continue;
    }

    if (op.type === 'timeblock.update') {
      const before = await entityGet('time_block', op.timeblockId);
      if (!before) continue;
      const patch = op.patch ?? {};
      const after = { ...before, ...patch, version: (before.version ?? 0) + 1, updatedAt: new Date().toISOString() };
      await entityPut('time_block', op.timeblockId, after);
      continue;
    }

    if (op.type === 'timeblock.delete') {
      await entityDelete('time_block', op.timeblockId);
      continue;
    }
  }
}

export const localfirst = {
  open: openDb,
  kvGet,
  kvSet,
  entityPut,
  entityDelete,
  entitiesByType,
  entitiesClearType,
  pendingAdd,
  pendingList,
  pendingDelete,
  pendingCount,
  conflictAdd,
  conflictList,
  conflictDelete,
  conflictCount,
  applyEventToEntityStore,
  applyOperationsLocally
};
