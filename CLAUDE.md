# Wealth Sync

One sync client (`client/`) and one backend (`backend/`, see its `CLAUDE.md`) for the apps in this workspace. The design and what is still to be done: `docs/design.md`.

**A mistake here deletes the user's data in every app.** Plan each change with that in mind, and test it in `client/src/sync.test.ts`.

```sh
pnpm check                          # format, types, tests, build
pnpm --filter wealth-sync test      # the client only
```

- **This repo is public.** No key ID, passphrase, account or address of the backend, and nothing about how a private app works inside.
- **The client knows no app:** no Dexie, React or table names. What differs between apps is an option of `createSync`.
- **Release:** version in `client/package.json`, commit, tag `v<version>`. The apps pin the release by address, so each has to be raised too.
- **Never change a name in `state.ts` or the blob format** so that a linked device or a stored blob can't be read any more.

## The rules of the design

The remote is one opaque blob behind a version that the **server** assigns. It can't merge, because it can't decrypt, so every sync replaces a whole database, and
every operation may delete one. Only the client can catch that. Merging by row was tried in Wealth Atlas and removed: its failures were silent, and two devices
editing at once is rare enough for one person to be a question.

- **A push may only overwrite the exact version it was based on** (`decidePush`). A remote version *below* the base means that the blob is another one: a conflict too, as
  is an unknown base. The server checks it again in one transaction with the write (`expectedVersion`, 409), because two devices can both pass the first check.
- **A pull may only replace a device without unsent edits** (`decidePull`). That refusal is the whole safeguard: there is no copy of what was replaced.
- **Every edit marks itself, inside its transaction** (`markChanged`). The mark is random and in `localStorage`, so that a sync sees an edit from any tab. A push or import
  clears "unsent" only if the mark is still the one from when it read or replaced the data (`settle`).
- **`replace` calls `check` when its transaction holds the lock.** An edit is then either seen by it or comes after the import. What it writes is no edit.
- **Remote operations run one at a time,** across tabs (`runExclusive`).
- **A conflict is stored and stops the automatic syncs** until the user answers (`resolve`). A reload is no answer.
- **A write that changes nothing should not be marked:** each push makes every other device stale, and its next edit a conflict. That is for the app to see to.
- **Size:** a snapshot is one DynamoDB item (400 KB). It is compressed, then refused before any write when it is too large.
- **A snapshot of a newer version is refused:** importing it would drop fields, and the next push would write that back.

Accepted: two devices that edit at once lose one side, the one that the user doesn't keep.
