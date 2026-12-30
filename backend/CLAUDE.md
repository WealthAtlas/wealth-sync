# Backend

Shares no code with the client; the
contract is HTTP, documented endpoint by endpoint in `README.md`. *Why* the protocol looks like
this is in `../CLAUDE.md`: read it before changing semantics.

**The service keeps the name `wealth-atlas-sync`.** It names the DynamoDB table: another one would be new and empty.

```bash
pnpm --filter wealth-sync-backend type-check
pnpm --filter wealth-sync-backend test        # vitest, src/handler.test.ts
pnpm --filter wealth-sync-backend build       # esbuild → dist/handler.js (the only file packaged)
cd backend && AWS_PROFILE=<profile> ./deploy.sh [stage]   # refuses to run with no explicit creds;
                                                       # checks account against .deploy-account
```

One Lambda (`src/handler.ts`, routed on method + path) over one DynamoDB table
(`wealth-atlas-sync-<stage>`), Serverless Framework 3, node22 arm64, `us-east-1`. No auth: the key
id is an unguessable UUID and the payload is encrypted client-side, so the server stores an
**opaque blob** and never inspects it.

## Invariants

- **Two items per dataset**: `<keyId>` is the pointer `{version, updatedAt}`, `<keyId>#payload`
  the blob. `GET /data/{keyId}/version` reads only the pointer, because DynamoDB bills a read by
  the stored item size — a projection would not make it cheap.
- **`version` is a server-owned counter**, +1 per accepted write. Never replace it with a
  timestamp or let a client set it.
- **Every PUT names `expectedVersion`** (400 without it) and writes pointer and blob in one
  `TransactWriteCommand`, conditional on the stored version; a mismatch is **409** with the
  current `version`/`updatedAt` in the body, which the client turns into a `SyncConflict`.
- **Deploy order:** a client that sends something new goes out in both apps before a backend that
  requires it.
- Responses carry CORS headers on every route; new routes need their `options` event in
  `serverless.yml` too.
- `package.patterns` is an allow-list (`dist/handler.js` only) so local files such as
  `.deploy-account` never ship.
