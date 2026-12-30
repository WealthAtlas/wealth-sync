import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSync, SyncConflictError, type Sync } from './index.js';

type Rows = string[];

let storage: Map<string, string>;
vi.stubGlobal('localStorage', {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
});

/** The backend: opaque blobs behind a version, written only from the version that is named. */
const cloud = new Map<string, { version: number; payload: string; meta: unknown }>();
/** Runs once, while a write is on its way. */
let duringWrite: (() => void) | undefined;
let requests: string[] = [];
vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
  const answer = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), { status });
  const path = url.replace('https://sync.test', '');
  const method = init?.method ?? 'GET';
  requests.push(`${method} ${path}`);
  if (method !== 'GET') {
    duringWrite?.();
    duringWrite = undefined;
  }
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  if (method === 'POST') {
    const keyId = `key-${cloud.size + 1}`;
    cloud.set(keyId, { version: 1, ...body });
    return answer(201, { keyId, version: 1 });
  }
  const [, , keyId, only] = path.split('/');
  const found = cloud.get(keyId);
  if (!found) return answer(404, {});
  if (only) return answer(200, { version: found.version });
  if (method === 'GET') return answer(200, { keyId, ...found });
  if (body.expectedVersion !== found.version) return answer(409, {});
  const { payload, meta } = body;
  cloud.set(keyId, { version: found.version + 1, payload, meta });
  return answer(200, { keyId, version: found.version + 1 });
});

/** A browser: its database and its `localStorage`. `use` makes it the one that runs. */
class Device {
  rows: Rows;
  readonly storage = new Map<string, string>();
  readonly sync: Sync;
  /** Runs once, after the import is saved but before `replace` returns. */
  afterImport?: () => void;
  /** Runs once, before the import takes its lock. */
  beforeImport?: () => void;

  constructor(...rows: Rows) {
    this.rows = rows;
    this.sync = this.tab();
  }
  /** Another tab: the same database and storage, but nothing of the memory. */
  tab(schemaVersion = 1, prefix = 'test.sync.'): Sync {
    return createSync<Rows>({
      prefix,
      apiUrl: 'https://sync.test/',
      appName: 'Test',
      schemaVersion,
      read: async () => [...this.rows],
      replace: async (data, check) => {
        this.beforeImport?.();
        this.beforeImport = undefined;
        check();
        this.rows = data;
        this.afterImport?.();
        this.afterImport = undefined;
      },
      log: { info: () => undefined, warn: () => undefined },
    });
  }
  use(): this {
    storage = this.storage;
    return this;
  }
  edit(row: string, sync = this.sync): void {
    this.rows = [...this.rows, row];
    sync.markChanged();
  }
}

const PASS = 'correct horse';
const pending = (device: Device) => device.sync.status().pendingChangeSince;

async function twoDevices() {
  const a = new Device('shared').use();
  const { keyId } = await a.sync.setup(PASS);
  const b = new Device().use();
  await b.sync.link(keyId, PASS);
  return { a, b, keyId };
}

/** `b` has sent an edit that `a`, with an edit of its own, has not seen. */
async function diverged() {
  const { a, b, keyId } = await twoDevices();
  b.edit('of b');
  await b.sync.push();
  a.use().edit('of a');
  await expect(a.sync.push()).rejects.toThrow(SyncConflictError);
  return { a, b, keyId };
}

beforeEach(() => {
  storage = new Map();
  cloud.clear();
  requests = [];
  duringWrite = undefined;
});

describe('two devices', () => {
  it('give each other what they save', async () => {
    const { a, b } = await twoDevices();
    expect(b.rows).toEqual(['shared']);
    b.edit('of b');
    await b.sync.push();
    expect(pending(b)).toBeUndefined();
    await a.use().sync.pull();
    expect(a.rows).toEqual(['shared', 'of b']);
  });

  it('ask only for the version when there is nothing new', async () => {
    const { b, keyId } = await twoDevices();
    requests = [];
    expect(await b.sync.pull()).toEqual({ version: null });
    expect(requests).toEqual([`GET /data/${keyId}/version`]);
  });

  it('change nothing with a wrong passphrase', async () => {
    const { keyId } = await twoDevices();
    const c = new Device('own').use();
    await expect(c.sync.link(keyId, 'wrong')).rejects.toThrow();
    expect(c.rows).toEqual(['own']);
    expect(c.sync.status().enabled).toBe(false);
  });
});

describe('a conflict', () => {
  it('is raised when both have changed, and changes neither', async () => {
    const { a, keyId } = await diverged();
    expect(a.sync.status().conflict).toMatchObject({ direction: 'push', remoteVersion: 2 });
    await expect(a.sync.pull()).rejects.toThrow(SyncConflictError);
    expect(a.rows).toEqual(['shared', 'of a']);
    expect(cloud.get(keyId)!.version).toBe(2);
  });

  it('is raised when another device writes between the check and the write', async () => {
    const { a, keyId } = await twoDevices();
    a.use().edit('of a');
    duringWrite = () => void cloud.set(keyId, { ...cloud.get(keyId)!, version: 7 });
    await expect(a.sync.push()).rejects.toThrow(SyncConflictError);
    expect(a.sync.status().conflict?.remoteVersion).toBe(7);
  });

  it('ends with the copy that the user keeps', async () => {
    const one = await diverged();
    await one.a.sync.resolve('keep-local');
    await one.b.use().sync.pull();
    expect(one.b.rows).toEqual(['shared', 'of a']);

    const two = await diverged();
    await two.a.sync.resolve('take-remote');
    expect(two.a.rows).toEqual(['shared', 'of b']);
    expect(two.a.sync.status().conflict).toBeUndefined();
    expect(pending(two.a)).toBeUndefined();
  });

  it('outlives a reload, and is told when it is raised and settled', async () => {
    const { a, b } = await twoDevices();
    b.edit('of b');
    await b.sync.push();
    a.use().edit('of a');
    const told = vi.fn();
    const off = a.sync.onStatusChanged(told);
    await a.sync.push().catch(() => undefined);
    expect(told).toHaveBeenCalledTimes(1);
    expect(a.tab().status().conflict).toBeDefined();
    await a.sync.resolve('take-remote');
    expect(told).toHaveBeenCalledTimes(2);
    off();
  });

  it('is forgotten when its record is unreadable', () => {
    const a = new Device().use();
    storage.set('test.sync.conflict', '{not json');
    expect(a.sync.status().conflict).toBeUndefined();
    expect(storage.has('test.sync.conflict')).toBe(false);
  });
});

describe('an edit stays marked as unsent when it comes', () => {
  it('during a push, in this tab or another', async () => {
    const { a } = await twoDevices();
    for (const tab of [a.sync, a.tab()]) {
      a.use().edit('first');
      duringWrite = () => a.edit('meanwhile', tab);
      await a.sync.push();
      expect(pending(a)).toBeDefined();
      await a.sync.push();
      expect(pending(a)).toBeUndefined();
    }
  });

  it('during the first setup', async () => {
    const a = new Device('shared').use();
    duringWrite = () => a.edit('meanwhile');
    await a.sync.setup(PASS);
    expect(pending(a)).toBeDefined();
  });

  it('just before an import, which is then refused', async () => {
    const { a, b } = await twoDevices();
    b.edit('of b');
    await b.sync.push();
    const other = a.use().tab();
    a.beforeImport = () => a.edit('meanwhile', other);
    await expect(a.sync.pull()).rejects.toThrow(SyncConflictError);
    expect(a.rows).toEqual(['shared', 'meanwhile']);
    expect(pending(a)).toBeDefined();
  });

  it('just after an import', async () => {
    const { a, b } = await twoDevices();
    b.edit('of b');
    await b.sync.push();
    a.use().afterImport = () => a.edit('meanwhile');
    await a.sync.pull();
    expect(a.rows).toEqual(['shared', 'of b', 'meanwhile']);
    expect(pending(a)).toBeDefined();
  });
});

describe('a page over plain http', () => {
  it('can still save edits, though it has no randomUUID', () => {
    const a = new Device().use();
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => {
      throw new TypeError('crypto.randomUUID is not a function');
    });
    a.edit('first');
    const mark = storage.get('test.sync.changeMark');
    a.edit('second');
    vi.restoreAllMocks();
    expect(mark).toBeDefined();
    expect(storage.get('test.sync.changeMark')).not.toBe(mark);
  });
});

describe('catching up', () => {
  it('sends an edit of an earlier visit, else takes what is new', async () => {
    const { a, b } = await twoDevices();
    b.edit('offline');
    await b.tab().catchUp(); // after a reload
    expect(pending(b)).toBeUndefined();
    await a.use().sync.catchUp();
    expect(a.rows).toEqual(['shared', 'offline']);
  });

  it('waits for the user in a conflict, and does nothing when not linked', async () => {
    const { a } = await diverged();
    requests = [];
    await a.sync.catchUp();
    await new Device().use().sync.catchUp();
    expect(requests).toEqual([]);
  });
});

describe('a snapshot', () => {
  it('of a newer build is refused, of an older one is taken', async () => {
    const a = new Device('shared').use();
    const { keyId } = await a.tab(2).setup(PASS);
    const b = new Device('own').use();
    await expect(b.sync.link(keyId, PASS)).rejects.toThrow(/newer version of Test/);
    expect(b.rows).toEqual(['own']);
    await b.tab(3).link(keyId, PASS);
    expect(b.rows).toEqual(['shared']);
  });

  it('that is too large is never sent, and said so until it fits', async () => {
    const { a } = await twoDevices();
    const noise = Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))).toString('base64');
    a.use().edit(Array.from({ length: 6 }, () => noise).join(''));
    a.rows.push(
      ...Array.from({ length: 6 }, () =>
        Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))).toString('base64')
      )
    );
    requests = [];
    await expect(a.sync.push()).rejects.toThrow(/too large to sync/);
    expect(requests.filter(r => r.startsWith('PUT'))).toEqual([]);
    expect(a.sync.status().tooLarge).toMatch(/too large/);
    a.rows = ['small'];
    await a.sync.push();
    expect(a.sync.status().tooLarge).toBeUndefined();
  });
});

describe('the state', () => {
  it('has the names that linked devices of Wealth Atlas already hold', async () => {
    const a = new Device('shared').use();
    const { keyId } = await a.tab(1, 'sync.').setup(PASS);
    a.tab(1, 'sync.').markChanged();
    expect(storage.get('sync.keyId')).toBe(keyId);
    expect(storage.get('sync.passphrase')).toBe(PASS);
    expect(storage.get('sync.lastRemoteVersion')).toBe('1');
    expect([...storage.keys()].sort()).toEqual([
      'sync.changeMark',
      'sync.keyId',
      'sync.lastRemoteVersion',
      'sync.lastSyncAt',
      'sync.passphrase',
      'sync.pendingChangeSince',
    ]);
  });

  it('of two apps at one address is apart', async () => {
    const a = new Device('shared').use();
    await a.tab(1, 'one.').setup(PASS);
    expect(a.tab(1, 'two.').status().enabled).toBe(false);
  });

  it('is gone after unlinking, also with a push on its way', async () => {
    const { a } = await twoDevices();
    a.use().edit('of a');
    const push = a.sync.push();
    await a.sync.unlink();
    await push;
    expect(a.sync.status()).toEqual({ enabled: false, needsRelink: false });
  });
});
