import type { SyncConflict } from './conflict.js';

/**
 * What a device knows about its sync, in `localStorage`, so that it outlives the tab and every tab of the
 * app sees the same. The names are kept by devices that are already linked: changing one unlinks them.
 */
export function createState(prefix: string, changed: () => void) {
  const read = (name: string) => localStorage.getItem(prefix + name) || undefined;
  const write = (name: string, value: string | undefined) => {
    if (value) localStorage.setItem(prefix + name, value);
    else localStorage.removeItem(prefix + name);
  };
  const text = (name: string) => ({
    get: () => read(name),
    set: (value: string | undefined) => write(name, value),
  });

  /**
   * When this device first changed something it has not pushed: the answer to "would a pull delete
   * anything?". The oldest such change, because it is what the user is told they would lose.
   */
  const pending = text('pendingChangeSince');
  /** Another one with each edit, in whichever tab, so that a sync can tell whether one came meanwhile. */
  const mark = text('changeMark');
  const version = text('lastRemoteVersion');
  const conflict = text('conflict');
  const tooLarge = text('tooLarge');

  const state = {
    keyId: text('keyId'),
    passphrase: text('passphrase'),
    lastSyncAt: text('lastSyncAt'),

    lastRemoteVersion: {
      get: () => {
        const found = version.get();
        return found === undefined ? undefined : Number(found);
      },
      set: (value: number | undefined) =>
        version.set(value === undefined ? undefined : String(value)),
    },

    pendingSince: pending.get,
    changeMark: mark.get,
    /** An edit. On a device that is not linked it only moves the mark, for a setup that is uploading. */
    markChanged(): void {
      // Not randomUUID: it is missing on a page over plain http, where every edit would then fail.
      mark.set(crypto.getRandomValues(new Uint32Array(4)).join('-'));
      if (state.keyId.get() && !pending.get()) pending.set(new Date().toISOString());
    },
    /** This device and the cloud are the same, but for an edit that came after `since` was read. */
    settle(since: string | undefined): void {
      if (mark.get() === since) pending.set(undefined);
      else if (!pending.get()) pending.set(new Date().toISOString());
      state.conflict.clear();
      state.tooLarge.set(undefined);
    },

    /** Kept over a reload: that must not look like a resolution. */
    conflict: {
      get(): SyncConflict | undefined {
        const raw = conflict.get();
        if (!raw) return undefined;
        try {
          return JSON.parse(raw) as SyncConflict;
        } catch {
          conflict.set(undefined); // it would fail every later read the same way
          return undefined;
        }
      },
      set(value: SyncConflict): void {
        conflict.set(JSON.stringify(value));
        changed();
      },
      clear(): void {
        if (!conflict.get()) return;
        conflict.set(undefined);
        changed();
      },
    },

    /** Why the last push was too large to store, until one fits again. */
    tooLarge: {
      get: tooLarge.get,
      set(message: string | undefined): void {
        if (tooLarge.get() === message) return;
        tooLarge.set(message);
        changed();
      },
    },

    forget(): void {
      for (const x of [state.keyId, state.passphrase, state.lastSyncAt, version, pending])
        x.set(undefined);
      state.conflict.clear();
      state.tooLarge.set(undefined);
    },
  };
  return state;
}
