# Wealth Sync

Keeps the data of a browser app the same on all devices of one person. The whole database is encrypted in the browser and stored as one
blob, which the server can't read. When two devices have both changed, the user picks a copy; nothing is merged.

| Folder | What |
|---|---|
| `client/` | The TypeScript client, without dependencies |
| `backend/` | The storage: one AWS Lambda and one DynamoDB table. Its API, cost and how to deploy: `backend/README.md` |

Used by [Wealth Atlas](https://github.com/WealthAtlas/wealth-atlas) and [Stock Baskets](https://github.com/WealthAtlas/stock-baskets).

## Use the client

```sh
pnpm add https://github.com/WealthAtlas/wealth-sync/releases/download/v1.0.1/wealth-sync-1.0.1.tgz
```

```ts
import { createSync } from 'wealth-sync';

const sync = createSync({
  prefix: 'my-app.sync.', // of its localStorage keys: two apps at one origin must differ
  apiUrl: import.meta.env.VITE_SYNC_API_URL,
  appName: 'My App',
  schemaVersion: 1,
  read: () => readEverything(),
  replace: (data, check) => replaceEverything(data, check),
});

await sync.setup(passphrase); // on the first device: gives the key ID
await sync.link(keyId, passphrase); // on any other: replaces what is there

sync.markChanged(); // in the transaction of each edit
sync.schedulePush(); // after it
sync.startPolling();
```

What `replace` has to do is said at `SyncOptions` in `client/src/sync.ts`. `sync.status().conflict` is a question for the user, answered with
`sync.resolve('keep-local' | 'take-remote')`.

## Develop

`pnpm install`, then `pnpm check`. To release, raise the version in `client/package.json`, commit, and push the tag `v<version>`.
