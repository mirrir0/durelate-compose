# durelate-compose

A graph Durable Object with **two engines**: Relate for Cypher, DuckDB for SQL.
It is the composition the two libraries exist for, and a recomposition of what
`durelate` does —

- [`relate-do`](../relate-do) — Relate's wasm bundle on Durable Object SQLite,
- [`duck-do`](../duck-do) — DuckDB's wasm build, in-thread, with a quack server.

One Durable Object owns one graph: `relate_files`/`relate_chunks` in SQLite for
the graph, prefixed key-value chunks for DuckDB's image, and a quack server that
lets a local DuckDB read and write the relational side.

```sh
pnpm install
cp .dev.vars.example .dev.vars   # ADMIN_TOKEN=dev-token
pnpm dev                         # http://localhost:8787
```

```sh
# Cypher
curl -s localhost:8787/g/proof/cypher -H 'authorization: Bearer dev-token' \
  -H 'content-type: application/json' \
  -d '{"script":"MERGE (n:Person {name: '"'"'Ada'"'"'}) RETURN n.name AS name"}'

# SQL
curl -s localhost:8787/g/proof/sql -H 'authorization: Bearer dev-token' \
  -H 'content-type: application/json' \
  -d '{"sql":"SELECT 42 AS answer"}'

# The quack address a local DuckDB uses for the relational side
curl -s localhost:8787/g/proof/token -H 'authorization: Bearer dev-token'
```

`node examples/proof.mjs http://localhost:8787 dev-token` runs all three and
prints the local attach command; `--connect` tries a local DuckDB 2.0.1.

## Routes

| route | auth | what |
|---|---|---|
| `POST /g/<graph>/cypher` | admin | `{ script, params? }` → Relate envelopes |
| `POST /g/<graph>/sql` | admin | `{ sql, async? }` → `{ columns, rows }` |
| `POST /g/<graph>/sql/batch` | admin | `{ statements, async? }` — several statements on one connection |
| `POST /g/<graph>/query` | admin | the `relate` extension's wire: `{ cypher, accessMode? }` |
| `GET /g/<graph>/token` | admin | the quack address and token |
| `POST /g/<graph>/quack` | quack token | the quack protocol |
| `POST /g/<graph>/checkpoint` | admin | fold the Relate WAL and persist DuckDB |
| `GET /g/<graph>/health` | none | liveness |

The admin token is `ADMIN_TOKEN`. The quack token is generated per object and
checked by the quack server; they are not interchangeable.

## How the two engines coexist

```
GraphObject (Durable Object, SQLite-backed)
├── relate-do  ── opfs://graph ── ctx.storage.sql
│                  relate_files, relate_chunks
└── duck-do    ── /data/graph.duckdb ── ctx.storage (KV chunks)
                   graph:duck:*, graph:quack:token
```

Relate's store is files in SQLite; DuckDB's is a chunked image in KV. They share
the object's storage and its single thread, not its tables. `/quack` is the
DuckDB side's protocol; `/cypher` is the Relate side's.

## Cypher via quack

The cross-engine proof: a local DuckDB, over quack, makes the **remote DuckDB**
write Cypher.

```sh
node examples/cypher-via-quack.mjs http://localhost:8788 dev-token --connect
```

What happens:

```
local duckdb ──quack──▶ remote DuckDB (graph "analyst")
                           └─ cypher('…/g/social', 'MERGE …', 'read_write')
                                └─ POST /g/social/query ──▶ remote Relate
```

The script creates a relate secret and two views on the `analyst` DuckDB graph,
deletes the target node, then the local duck scans `remote.cypher_add`. The
remote DuckDB runs `cypher(…, 'read_write')`, posts to `/g/social/query`, and
Relate writes the node. The script verifies it is back on `social`.

This is why `duck-do`'s `0020` patch exists: the quack handler is a JSPI export,
so a quack statement can itself suspend on the `fetch` that `cypher()` makes.

## Deploy

```sh
pnpm deploy
```

`scripts/deploy.sh` checks `wrangler whoami`, prompts for an admin token,
deploys, sets the `ADMIN_TOKEN` secret, saves `.dev.vars`, and offers to run the
proof.

The Worker bundles DuckDB's ~7.7 MB gzipped module, so a Workers paid plan is
required.

## Dependencies

```json
"duck-do": "file:../duck-do",
"relate-do": "file:../relate-do"
```

Both are source packages with `exports`; the bundler resolves them and applies
the `CompiledWasm` / `Data` rules to their assets.

## Tests

```sh
pnpm typecheck
pnpm test
```

The in-`workerd` suite runs both real engines in one Durable Object and asserts
they do not interfere.

## License

MIT. The two engines are MIT licensed; the patches and packaging live in
`../duck-do` and `../relate-do`.
