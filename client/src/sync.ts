import {
  decidePull,
  decidePush,
  SyncConflictError,
  type SyncConflict,
  type SyncDirection,
} from './conflict.js';
import { decryptJson, encryptJson, type CryptoMeta } from './crypto.js';
import { createState } from './state.js';

export interface SyncOptions<Data> {
  /** Of the `localStorage` keys and the lock. Two apps at one origin must differ. */
  prefix: string;
  /** The backend; undefined when this build has none. */
  apiUrl: string | undefined;
  /** For the user: "written by a newer version of ..." */
  appName: string;
  /** Of `data`. A snapshot with a higher one is refused, an older one is handed to `replace` as it is. */
  schemaVersion: number;
  /** Everything that is synced, of one moment. */
  read: () => Promise<Data>;
  /**
   * Puts `data` in the place of what is there, in one read-write transaction. It has to call `check` in it,
   * after the first request has been answered: only then does the transaction hold its lock. When an edit
   * came meanwhile, `check` throws, and nothing may be saved. These writes are no edits: they must not
   * reach `markChanged`.
   */
  replace: (data: Data, check: () => void) => Promise<void>;
  log?: Pick<Console, 'info' | 'warn'>;
}

export interface SyncStatus {
  enabled: boolean;
  keyId?: string;
  lastSyncAt?: string;
  /** When this device first changed something the cloud has not seen. */
  pendingChangeSince?: string;
  /** A refused sync awaiting the user's decision. */
  conflict?: SyncConflict;
  /** Why this device's data no longer fits in the cloud. */
  tooLarge?: string;
  /** Linked but no passphrase stored: syncs nothing until it is linked again. */
  needsRelink: boolean;
}

export interface Snapshot<Data = unknown> {
  schemaVersion: number;
  data: Data;
}

interface Remote {
  keyId: string;
  version: number;
  payload: string;
  meta: CryptoMeta;
  updatedAt?: string;
}

/**
 * The backend keeps a snapshot in one DynamoDB item, capped at 400 KB; this leaves room for the key and
 * metadata beside the payload.
 */
const MAX_PAYLOAD_CHARS = 380_000;
/** Edits that follow each other go in one push. */
const PUSH_DELAY = 2000;
const POLL_INTERVAL = 5 * 60_000;

export class SyncApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'SyncApiError';
  }
}

class SnapshotTooLargeError extends Error {}

const now = () => new Date().toISOString();

export type Sync = ReturnType<typeof createSync>;

export function createSync<Data>(options: SyncOptions<Data>) {
  const { prefix, apiUrl, appName, schemaVersion, log = console } = options;
  const listeners = new Set<() => void>();
  const state = createState(prefix, () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        log.warn('A sync listener failed:', error);
      }
    }
  });

  // --- the backend

  async function api<T>(path: string, init?: RequestInit): Promise<T> {
    if (!apiUrl) throw new Error('Sync is not configured for this build: it has no backend URL.');
    // Content-Type only with a body: on a GET it forces a CORS preflight, doubling billed calls.
    const headers = init?.body ? { 'Content-Type': 'application/json' } : undefined;
    const res = await fetch(apiUrl.replace(/\/$/, '') + path, { ...init, headers });
    if (!res.ok) throw new SyncApiError(res.status, `API ${res.status}: ${await res.text()}`);
    return res.json() as Promise<T>;
  }

  const at = (keyId: string) => `/data/${encodeURIComponent(keyId)}`;
  const fetchRemote = (keyId: string) => api<Remote>(at(keyId));
  /** The pointer alone, never the blob. */
  const fetchVersion = async (keyId: string) =>
    (await api<{ version: number }>(`${at(keyId)}/version`)).version;

  /** Where the cloud is, for the conflict. Best effort: a failure must not stop it being raised. */
  async function probeRemote(keyId: string): Promise<Partial<Remote>> {
    try {
      return await fetchRemote(keyId);
    } catch (error) {
      log.warn('Could not read the current state of the cloud copy:', error);
      return {};
    }
  }

  // --- one at a time

  let queue: Promise<unknown> = Promise.resolve();

  /**
   * Remote operations never interleave, in one tab or between tabs: a pull inside a push would upload a
   * half-replaced database, and compare-and-swap cannot catch a race of a device with itself.
   */
  function runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (locks) return locks.request(`${prefix}remote`, operation) as Promise<T>;
    const result = queue.then(operation);
    // Never carry a rejection forward, or one failed sync fails every later one.
    queue = result.catch(() => undefined);
    return result;
  }

  function linked(): { keyId: string; passphrase: string } {
    const keyId = state.keyId.get();
    const passphrase = state.passphrase.get();
    if (!keyId) throw new Error('Sync not set up');
    if (!passphrase) throw new Error('No passphrase stored');
    return { keyId, passphrase };
  }

  function raiseConflict(
    direction: SyncDirection,
    baseVersion: number | undefined,
    remoteVersion: number,
    remoteUpdatedAt: string | undefined
  ): never {
    const conflict: SyncConflict = {
      direction,
      baseVersion,
      remoteVersion,
      pendingSince: state.pendingSince(),
      remoteUpdatedAt,
      detectedAt: now(),
    };
    state.conflict.set(conflict);
    log.warn(`Sync ${direction} refused: base v${baseVersion ?? '?'}, remote v${remoteVersion}`);
    throw new SyncConflictError(conflict);
  }

  // --- push

  /** What to upload, and the mark of the last edit before it was read. */
  async function seal(passphrase: string) {
    const mark = state.changeMark();
    const snapshot: Snapshot<Data> = { schemaVersion, data: await options.read() };
    const { payload, meta } = await encryptJson(snapshot, passphrase, schemaVersion);
    if (payload.length > MAX_PAYLOAD_CHARS) {
      const kb = (chars: number) => Math.ceil(chars / 1000);
      throw new SnapshotTooLargeError(
        `Your data is too large to sync (${kb(payload.length)} KB of a ` +
          `${kb(MAX_PAYLOAD_CHARS)} KB limit). Changes stay on this device only; ` +
          'export a backup to keep a second copy.'
      );
    }
    return { mark, payload, meta };
  }

  async function pushSnapshot({ force }: { force: boolean }): Promise<{ version: number }> {
    const { keyId, passphrase } = linked();
    const baseVersion = state.lastRemoteVersion.get();

    // Before encrypting and uploading, so a stale device never spends a PUT to find out. A forced push
    // (the user chose this device in a conflict) overwrites whatever version is there now.
    const remoteVersion = await fetchVersion(keyId);
    if (!force && decidePush({ baseVersion, remoteVersion }) === 'conflict')
      raiseConflict('push', baseVersion, remoteVersion, (await probeRemote(keyId)).updatedAt);

    const { mark, payload, meta } = await seal(passphrase).catch(error => {
      if (error instanceof SnapshotTooLargeError) state.tooLarge.set(error.message);
      throw error;
    });

    let saved: Remote;
    try {
      saved = await api<Remote>(at(keyId), {
        method: 'PUT',
        body: JSON.stringify({ payload, meta, expectedVersion: remoteVersion }),
      });
    } catch (error) {
      // Another device wrote between the check and this PUT; nothing was stored.
      if (error instanceof SyncApiError && error.status === 409) {
        const remote = await probeRemote(keyId);
        raiseConflict('push', baseVersion, remote.version ?? -1, remote.updatedAt);
      }
      throw error;
    }

    state.lastRemoteVersion.set(saved.version);
    state.lastSyncAt.set(now());
    state.settle(mark);
    return { version: saved.version };
  }

  // --- pull

  /**
   * Replaces what is on this device. `refuse`: called when an edit came after this was decided; it throws.
   * Without it, the user has asked for the cloud copy.
   */
  async function importRemote(remote: Remote, passphrase: string, refuse?: () => never) {
    const decided = state.changeMark();
    // Decrypted first: a wrong passphrase must change nothing.
    const snapshot = await decryptJson<Snapshot<Data>>(remote.payload, remote.meta, passphrase);
    // It would lose the fields that this build cannot name, and the next push would write that back.
    if (snapshot.schemaVersion > schemaVersion)
      throw new Error(
        `The cloud copy was written by a newer version of ${appName} ` +
          `(snapshot v${snapshot.schemaVersion} where this device reads v${schemaVersion}). ` +
          'Update this device before syncing. Nothing here has been changed.'
      );

    let replaced: { mark: string | undefined } | undefined;
    await options.replace(snapshot.data, () => {
      replaced = { mark: state.changeMark() };
      if (refuse && replaced.mark !== decided) refuse();
    });
    if (!replaced) throw new Error('`replace` has to call `check` in its transaction');

    state.lastRemoteVersion.set(remote.version);
    state.lastSyncAt.set(now());
    return replaced;
  }

  async function pullSnapshot({ force }: { force: boolean }): Promise<{ version: number | null }> {
    const { keyId, passphrase } = linked();
    const baseVersion = state.lastRemoteVersion.get();

    // Most polls find nothing new: settled on the pointer, not the blob.
    if (!force && (await fetchVersion(keyId)) === baseVersion) return { version: null };

    const remote = await fetchRemote(keyId);
    const refuse = () => raiseConflict('pull', baseVersion, remote.version, remote.updatedAt);
    if (!force) {
      const decision = decidePull({
        baseVersion,
        remoteVersion: remote.version,
        hasUnpushedChanges: Boolean(state.pendingSince()),
      });
      if (decision === 'skip') return { version: null };
      if (decision === 'conflict') refuse();
    }
    const { mark } = await importRemote(remote, passphrase, force ? undefined : refuse);
    state.settle(mark);
    return { version: remote.version };
  }

  // --- by itself

  const pull = () => runExclusive(() => pullSnapshot({ force: false }));
  const push = () => runExclusive(() => pushSnapshot({ force: false }));

  /** Never throws: a conflict is recorded, anything else is tried again later. */
  async function quietly(operation: () => Promise<{ version: number | null }>) {
    if (!state.keyId.get() || !state.passphrase.get()) return { version: null };
    try {
      return await operation();
    } catch (error) {
      if (error instanceof SyncConflictError)
        log.warn('Sync stopped: this device and the cloud have both changed');
      else log.warn('Sync failed:', error);
      return { version: null };
    }
  }

  const pullQuietly = () => quietly(pull);

  /** Sends what is unsent, also of an earlier visit; else takes what is new. Waits while there is a conflict. */
  const catchUp = () =>
    quietly(async () => {
      if (state.conflict.get()) return { version: null };
      return state.pendingSince() ? push() : pull();
    });

  let pushTimer: ReturnType<typeof setTimeout> | undefined;

  /** After an edit. A conflict waits for the user: another try would only get the same answer. */
  function schedulePush(): void {
    if (!state.keyId.get() || state.conflict.get()) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => void quietly(push), PUSH_DELAY);
  }

  let stop: (() => void) | undefined;

  /** Looks for other devices' changes; a hidden tab skips its turns and catches up when it is shown. */
  function startPolling(look: () => Promise<unknown> = pullQuietly): void {
    if (stop) return;
    let looking = false;
    const poll = async () => {
      if (looking || document.visibilityState !== 'visible') return;
      looking = true;
      try {
        await look();
      } finally {
        looking = false;
      }
    };
    const run = () => void poll();
    const timer = setInterval(run, POLL_INTERVAL);
    document.addEventListener('visibilitychange', run);
    window.addEventListener('online', run);
    stop = () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', run);
      window.removeEventListener('online', run);
    };
  }

  return {
    status: (): SyncStatus => ({
      enabled: Boolean(state.keyId.get()),
      keyId: state.keyId.get(),
      lastSyncAt: state.lastSyncAt.get(),
      pendingChangeSince: state.pendingSince(),
      conflict: state.conflict.get(),
      tooLarge: state.tooLarge.get(),
      needsRelink: Boolean(state.keyId.get()) && !state.passphrase.get(),
    }),
    /** Of a conflict or of data that is too large, raised or settled in this tab. Returns the way to stop. */
    onStatusChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    /** Puts this device's data in the cloud, under a new key. */
    setup: (passphrase: string): Promise<{ keyId: string; version: number }> =>
      runExclusive(async () => {
        const { mark, payload, meta } = await seal(passphrase);
        const { keyId, version } = await api<Remote>('/data', {
          method: 'POST',
          body: JSON.stringify({ payload, meta }),
        });
        state.keyId.set(keyId);
        state.passphrase.set(passphrase);
        state.lastRemoteVersion.set(version);
        state.lastSyncAt.set(now());
        state.settle(mark);
        return { keyId, version };
      }),
    /** Adopts an existing key, replacing this device's data with the cloud copy. Warn the user first. */
    link: (keyId: string, passphrase: string): Promise<void> =>
      runExclusive(async () => {
        const { mark } = await importRemote(await fetchRemote(keyId), passphrase);
        state.keyId.set(keyId);
        state.passphrase.set(passphrase);
        state.settle(mark);
      }),
    /** Behind any sync in flight, which would otherwise write its version back. */
    unlink: (): Promise<void> => runExclusive(async () => state.forget()),

    push,
    /** Refused while this device holds unsent edits. `version`: null when there was nothing new. */
    pull,
    /** `pull` that logs instead of throwing, and does nothing on a device that is not linked. */
    pullQuietly,
    catchUp,
    /** The only exit from a conflict: the user keeps one copy and the other is overwritten. */
    resolve: (keep: 'keep-local' | 'take-remote'): Promise<void> =>
      runExclusive(async () => {
        if (!state.conflict.get()) return;
        await (keep === 'take-remote' ? pullSnapshot : pushSnapshot)({ force: true });
      }),

    /**
     * An edit that has to reach the cloud. Call it in the edit's transaction, or a push or pull may miss it:
     * this mark is what stops a pull from erasing the edit. Then `schedulePush`.
     */
    markChanged: state.markChanged,
    schedulePush,
    startPolling,
    stopPolling(): void {
      stop?.();
      stop = undefined;
    },
  };
}
