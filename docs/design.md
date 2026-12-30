# Wealth Sync: design

Status: agreed 30 December 2026. All three steps are built; the try between the laptop and the phone is left.

One sync client and one backend for `wealth-atlas` and `stock-baskets`. An app's whole database is one encrypted blob behind a
version that the server counts. Why it works this way is in `../CLAUDE.md`. What Stock Baskets syncs, and when, is in its own repo (`docs/sync.md`).

## Parts

| Folder | What | From |
|---|---|---|
| `client/` | Encryption, API, conflict rules, push and pull, debounce, polling. No Dexie, no React, no table names | `wealth-atlas/src/platform/sync/` |
| `backend/` | One Lambda, one DynamoDB table | `wealth-atlas/sync/` |

**The AWS service keeps the name `wealth-atlas-sync`**, and the stage its name. Another name makes a new, empty table. Nothing has to be
deployed for this work: the backend knows no app, and each app has its own key ID.

## The client

```ts
const sync = createSync({
  prefix,          // of the localStorage keys and the lock
  apiUrl,          // undefined: this build has no sync
  appName,         // for "written by a newer version of ..."
  schemaVersion,   // a newer snapshot is refused
  read,            // () => Promise<data>, of one moment
  replace,         // (data, check) => Promise<void>, one transaction
  log,
});
```

It gives `status`, `setup`, `link`, `unlink`, `push`, `pull`, `pullQuietly`, `catchUp`, `resolve`, `markChanged`, `schedulePush`, `startPolling`,
`stopPolling` and `onStatusChanged`.

- **`replace` calls `check` after its first request in the transaction.** Only then does it hold the lock, so an edit from another tab
  is either seen by `check` or comes after the import. `check` throws when there was an edit, and everything rolls back.
- **`markChanged` is called inside the transaction of the edit, after its writes.**
- **`catchUp`** pushes when there are unsent edits and no conflict, else pulls. Without it, an edit made offline waits for the next edit.
  Only Stock Baskets uses it at first; Wealth Atlas keeps its behaviour.

### Three fixes on the way

All are safe for Wealth Atlas and have a test:

1. **Edits are seen across tabs.** Before, each tab counted its own, so a push from one could clear the mark of an edit in another. The count
   becomes a random mark in `localStorage`, and the queue of remote operations a `navigator.locks` lock (a promise chain where there is none).
2. **An import clears the mark of unsent edits only if there was no edit since its `check`.** Before, it always cleared it.
3. **An edit during the first setup stays unsent.** Before, an edit on a device that was not linked yet was not marked at all.

### Delivery

CI builds the client to JavaScript with types and attaches `wealth-sync-<version>.tgz` to a GitHub release. The apps depend on that
address; the lockfile holds its hash. To try a change before a release: `pnpm link`.

## Wealth Atlas

- `prefix` is `sync.`, so every device stays linked. The blob format and snapshot version 31 stay.
- `src/platform/sync/` keeps `AutoSyncService` (the Dexie hooks, `withoutScheduling`, `discardCurrentTransaction`), `RowChanges`, and one
  file that calls `createSync`. The rest is deleted, and so is `sync/` with its CI job.
- `SyncE2E.test.ts` stays. Its imports may change, its scenarios and expectations may not.

## Steps

Each is finished and checked before the next.

1. **`wealth-sync`:** the client with its unit tests and the three fixes, the backend, CI, `CLAUDE.md`, README. Create the public GitHub repo, push,
   release 1.0.0. Add it to the workspace's `mani.yaml`, `.gitignore` and table.
2. **Wealth Atlas:** switch, all tests, `invariant-reviewer`. Before the push: export a backup. After it: an edit on the laptop arrives on the
   phone and the other way round, without linking again.
3. **Stock Baskets,** by the design in its repo.

## Accepted

- The passphrase is in `localStorage`, and any script of either app at that origin can read it (`wealth-atlas` issue 67).
- The backend has no login: who has a key ID can overwrite that blob, not read it (issue 66). The open sync issues move to the new repo.
