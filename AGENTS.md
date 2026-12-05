# AGENTS.md

Onboarding for an agent (or a human) who has just opened this repository.

## What this is

A **composition**: one Durable Object that hosts two engines.

- **Relate** (`relate-do`) owns the graph — Cypher, the catalog, a durable store
  on `ctx.storage.sql`.
- **DuckDB** (`duck-do`) owns the relational side — SQL, snapshots, and a quack
  server that lets a local DuckDB read and write it.

This repository is the host: routing, the two stores, the token handoff, and the
proof. The engine work lives in the two dependencies.

## Golden rules

- **Do not patch the engines here.** A DuckDB change belongs in `../duck-do`; a
  Relate change in `../relate-do`. This repo only composes them.
- **One object, one graph.** `/g/<graph>` selects a Durable Object; its storage
  is its graph.
- **`ctx.storage.sql` only exists on a SQLite-backed object.** The migration is
  `new_sqlite_classes`.
- **Use `queryAsync` for DuckDB statements that can reach the network**
  (`ATTACH 'quack:…'`). `query` is the synchronous entry point.
- **Run `pnpm typecheck` and `pnpm test` before calling a change done.**

## Layout

```
src/worker.ts        /g/<graph>/… router and admin auth
src/graph-do.ts      GraphObject: Relate + DuckDB, one storage, one thread
src/env.ts           bindings
examples/proof.mjs   Cypher + SQL + quack address, optional local attach
scripts/deploy.sh    deploy, set ADMIN_TOKEN, prompt to run the proof
test/workerd/        both real engines in one Durable Object
```

## Setup

```sh
pnpm install
cp .dev.vars.example .dev.vars   # ADMIN_TOKEN=dev-token
pnpm typecheck
pnpm test
```

The two dependencies are `file:../duck-do` and `file:../relate-do`. They must be
present (and installed) next to this directory.

## Run it

```sh
pnpm dev     # http://localhost:8787
node examples/proof.mjs http://localhost:8787 dev-token
```

The proof writes a person through Cypher, an event through SQL, prints the quack
address, and with `--connect` attaches a local DuckDB 2.0.1 over quack.

## Deploy

```sh
pnpm deploy
```

Checks `wrangler whoami`, prompts for an admin token, deploys, sets
`ADMIN_TOKEN`, saves `.dev.vars`, and offers the proof. The bundle includes
DuckDB's ~7.7 MB gzipped module, so a Workers paid plan is required.

## The system in one page

`GraphObject` opens both engines lazily:

```
Relate   openGraph(ctx.storage, "graph")        → opfs://graph on SQLite
DuckDB   new DuckDBStore({ storage, path, … })  → /data/graph.duckdb in KV chunks
```

Both are serialised by the object's single thread. Relate's store is files in
SQLite (`relate_files`, `relate_chunks`); DuckDB's image is chunks under
`graph:duck:*`. They do not share tables.

Routes on the object:

| route | engine | what |
|---|---|---|
| `POST /cypher` | Relate | `{ script, params? }` → envelopes |
| `POST /sql` | DuckDB | `{ sql, async? }` → `{ columns, rows }` |
| `POST /quack` | DuckDB | the quack protocol (a JSPI export) |
| `POST /query` | Relate | the `relate` extension's wire: `{ cypher, accessMode? }` |
| `POST /sql/batch` | DuckDB | several statements on one connection |
| `GET /token` | DuckDB | quack address + token |
| `POST /checkpoint` | both | fold the Relate WAL, persist DuckDB |
| `GET /health` | — | liveness |

The Worker adds `/g/<graph>` and checks `ADMIN_TOKEN` on everything except
`/quack`, which is authorised by the quack token inside the protocol.

## Common tasks

| task | do this |
|---|---|
| run the tests | `pnpm test` |
| run locally | `cp .dev.vars.example .dev.vars && pnpm dev` |
| deploy + proof | `pnpm deploy` |
| add a Cypher route | edit `#cypher` in `src/graph-do.ts` |
| add a SQL table | add a `CREATE TABLE IF NOT EXISTS` after `store.open()` |
| get a quack address | `curl -s "$URL/g/proof/token" -H "authorization: Bearer $ADMIN_TOKEN"` |
| rotate the admin token | `pnpm exec wrangler secret put ADMIN_TOKEN` |
| change an engine | edit `../relate-do` or `../duck-do`, then `pnpm install` here |

## Gotchas

- **The dependencies are source packages.** They export `.ts`; the bundler
  resolves them. If `pnpm install` has not linked them, imports fail.
- **The wasm assets come from the dependencies.** `wrangler.jsonc` must keep the
  `CompiledWasm` and `Data` rules; `duck-do` brings a `.wasm` and a `.data`,
  `relate-do` brings a `.wasm`.
- **The local DuckDB must be 2.0.1.** quack's wire format is versioned; a 1.5.x
  CLI installs quack and then fails to deserialize. `--connect` falls back to a
  2.0.1 Python client.
- **A quack statement can reach the network.** The quack handler is a JSPI
  export (`duck-do` patch `0020`), so a remote DuckDB running
  `cypher(url, …)` can suspend on the fetch. The host awaits
  `quackHandleAsync`; there is no synchronous handle.
- **The `relate` extension's wire is `/g/<graph>/query`.** `cypher(url, …)`
  posts `{ cypher, accessMode }` there with a bearer token; the host runs it on
  the graph's Relate engine.
- **`/quack` is public.** That is deliberate: the quack token is checked inside
  the protocol. Do not put `ADMIN_TOKEN` in front of it.
- **A quack write is persisted on an alarm.** DuckDB's image is checkpointed
  1.5 s after a quack conversation; `/checkpoint` forces it.
- **`checkpoint()` on Relate is explicit.** There is no background thread on
  wasm; the store is durable without it, but the WAL grows until it is folded.
