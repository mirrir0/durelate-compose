# durelate-compose

A graph Durable Object that hosts two engines — Relate for Cypher, DuckDB for
SQL — composed from `relate-do` and `duck-do`. This is the vocabulary the
project uses for that.

## Language

**Graph**:
One Durable Object's data: a Cypher store and a relational store that share an
object but not tables.
_Avoid_: database, tenant, instance

**Engine**:
One query surface with its own storage. Relate is the graph engine; DuckDB is
the relational engine.
_Avoid_: backend, driver, adapter

**Host**:
This repository: it routes, opens both engines, and owns the token handoff. It
does not implement either engine.
_Avoid_: server, platform, app

**Store**:
Relate's durable data, addressed as `opfs://<id>` and implemented as files in
Durable Object SQLite.
_Avoid_: database, graph file

**Image**:
DuckDB's database file as the host holds it, chunked into key-value storage.
_Avoid_: snapshot, blob

**Checkpoint**:
Folding Relate's write-ahead log into the store's snapshot. On wasm it is
explicit; there is no background thread.
_Avoid_: commit, flush, save

**Quack peer**:
A remote DuckDB that attaches to this object's relational side and writes
through it during the statement.
_Avoid_: remote, federation, link

**Admin token**:
The host's credential for `/cypher`, `/sql`, `/token` and `/checkpoint`.
_Avoid_: API key, password

**Quack token**:
The credential a quack peer checks inside the protocol. It is generated per
object and is not the admin token.
_Avoid_: API key, secret

**Proof**:
The script that writes through both engines and returns the quack address a
local DuckDB uses.
_Avoid_: demo, sample
