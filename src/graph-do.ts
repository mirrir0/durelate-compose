/**
 * One graph, two engines, one Durable Object.
 *
 * Relate owns the graph: Cypher, the catalog, the durable store on
 * `ctx.storage.sql`. DuckDB owns the relational side: SQL, snapshots, and the
 * quack server. They share the object's storage but not its tables — Relate
 * lives in `relate_files` / `relate_chunks`, DuckDB's image lives in prefixed
 * key-value chunks.
 *
 * This is the composition `duck-do` and `relate-do` exist for. The libraries do
 * the engine work; this object is the host.
 */

import { DurableObject } from "cloudflare:workers";
import { tableFromIPC } from "apache-arrow";
import { DuckDBStore } from "duck-do";
import { openGraph, parseEnvelope, type RelateDb, type ShimStorage } from "relate-do";
import type { Env } from "./env.ts";

/** One object, one Relate store. The name is the OPFS directory. */
const RELATE_STORE = "graph";
const SQL_PATH = "/data/graph.duckdb";
const TOKEN_KEY = "graph:quack:token";
const IMAGE_PREFIX = "graph:duck";
const PERSIST_DELAY_MS = 1_500;
const DEFAULT_MAX_ROWS = 1_000;

export class GraphObject extends DurableObject<Env> {
  #relate: RelateDb | null = null;
  #relateReady: Promise<RelateDb> | null = null;
  #duck: DuckDBStore | null = null;
  #duckReady: Promise<DuckDBStore> | null = null;

  async #relateDb(): Promise<RelateDb> {
    if (!this.#relateReady) {
      this.#relateReady = openGraph(this.ctx.storage as unknown as ShimStorage, RELATE_STORE)
        .then((db) => {
          this.#relate = db;
          return db;
        })
        .catch((error) => {
          this.#relateReady = null;
          throw error;
        });
    }
    await this.#relateReady;
    return this.#relate!;
  }

  async #duckStore(): Promise<DuckDBStore> {
    if (!this.#duckReady) {
      this.#duckReady = (async () => {
        const store = new DuckDBStore({
          storage: this.ctx.storage,
          path: SQL_PATH,
          tokenKey: TOKEN_KEY,
          imagePrefix: IMAGE_PREFIX,
        });
        const db = await store.open();
        // The relational side starts with one table so a fresh graph can answer
        // a SQL question before anything has created one.
        db.query(
          "CREATE TABLE IF NOT EXISTS events (id BIGINT, note VARCHAR, created_at TIMESTAMP DEFAULT current_timestamp)",
        );
        await store.persist();
        this.#duck = store;
        return store;
      })().catch((error) => {
        this.#duckReady = null;
        throw error;
      });
    }
    return this.#duckReady;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case "/health":
          return json({ ok: true });
        case "/cypher":
          return await this.#cypher(request);
        case "/query":
          return await this.#relateQuery(request);
        case "/sql":
          return await this.#sql(request);
        case "/sql/batch":
          return await this.#sqlBatch(request);
        case "/quack":
          return await this.#quack(request);
        case "/token":
          return await this.#tokenInfo(url);
        case "/checkpoint":
          return await this.#checkpoint();
        default:
          return json({ error: "not found" }, 404);
      }
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  async #cypher(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    const body = (await request.json()) as { script?: string; params?: string | null };
    if (typeof body.script !== "string") return json({ error: "`script` is required" }, 400);
    const db = await this.#relateDb();
    const envelopes = db.executeScript(body.script, body.params ?? null) as unknown as string[];
    return json({ results: envelopes.map(parseEnvelope) });
  }

  /**
   * The Relate wire the `relate` extension posts to.
   *
   * `cypher('http://host/g/<graph>', statement)` becomes
   * `POST /g/<graph>/query` with `{ cypher, accessMode }` and a bearer token.
   * The extension reads the engine's envelope straight from the body.
   */
  async #relateQuery(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    const body = (await request.json()) as { cypher?: string; accessMode?: string };
    if (typeof body.cypher !== "string") return json({ error: "`cypher` is required" }, 400);
    const db = await this.#relateDb();
    const readOnly = body.accessMode === "READ";
    db.set_access_mode(readOnly);
    try {
      return json(parseEnvelope(db.execute(body.cypher, null)));
    } finally {
      db.set_access_mode(false);
    }
  }

  async #sql(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    const body = (await request.json()) as { sql?: string; async?: boolean };
    if (typeof body.sql !== "string") return json({ error: "`sql` is required" }, 400);
    const store = await this.#duckStore();
    const maxRows = Number(this.env.MAX_ROWS ?? DEFAULT_MAX_ROWS) || DEFAULT_MAX_ROWS;
    const started = Date.now();
    try {
      const ipc = body.async ? await store.queryAsync(body.sql) : store.query(body.sql);
      const result = decode(ipc, maxRows);
      const persisted = await store.persist();
      return json({ ...result, elapsedMs: Date.now() - started, persisted });
    } catch (error) {
      return json(
        { error: error instanceof Error ? error.message : String(error), elapsedMs: Date.now() - started },
        400,
      );
    }
  }

  /** Several statements on one connection, so a secret and a view can be made together. */
  async #sqlBatch(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    const body = (await request.json()) as { statements?: string[]; async?: boolean };
    if (!Array.isArray(body.statements) || body.statements.some((s) => typeof s !== "string")) {
      return json({ error: "`statements` must be an array of strings" }, 400);
    }
    const store = await this.#duckStore();
    const maxRows = Number(this.env.MAX_ROWS ?? DEFAULT_MAX_ROWS) || DEFAULT_MAX_ROWS;
    const results = [];
    for (const statement of body.statements) {
      const ipc = body.async ? await store.queryAsync(statement) : store.query(statement);
      results.push(decode(ipc, maxRows));
    }
    const persisted = await store.persist();
    return json({ results, persisted });
  }

  async #quack(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "use POST" }, 405);
    const store = await this.#duckStore();
    const body = new Uint8Array(await request.arrayBuffer());
    const peer = request.headers.get("x-peer") ?? "unknown";
    const response = await store.quackHandleAsync(body, peer);
    this.#schedulePersist();
    return new Response(response, {
      status: 200,
      headers: { "content-type": "application/vnd.duckdb" },
    });
  }

  async #tokenInfo(url: URL): Promise<Response> {
    const store = await this.#duckStore();
    const host = url.searchParams.get("host") ?? "localhost:8787";
    const secure = url.searchParams.get("secure") === "1";
    const endpoint = host.includes(":") ? host : `${host}:${secure ? 443 : 80}`;
    const address = `quack:${endpoint}`;
    const graph = url.searchParams.get("graph") ?? "default";
    const token = await store.token();
    // Quack's client posts to `/quack`; the header is how this host knows
    // which object the address names.
    const attach = [
      `CREATE SECRET (TYPE quack, TOKEN '${token}', EXTRA_HTTP_HEADERS MAP {'X-Graph': '${graph}'});`,
      `ATTACH '${address}' AS remote (TYPE quack);`,
    ].join("\n");
    return json({
      address,
      token,
      attach,
      local: [
        "INSTALL quack;",
        "LOAD quack;",
        attach,
        "SELECT * FROM remote.events ORDER BY id;",
      ].join("\n"),
    });
  }

  async #checkpoint(): Promise<Response> {
    const [relate, duck] = await Promise.all([this.#relateDb(), this.#duckStore()]);
    relate.checkpoint();
    return json({ ok: true, persisted: await duck.persist() });
  }

  #schedulePersist(): void {
    void this.ctx.storage.setAlarm(Date.now() + PERSIST_DELAY_MS).catch(() => {});
  }

  async alarm(): Promise<void> {
    const duck = await this.#duckStore();
    if (!(await duck.persist())) this.#schedulePersist();
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function decode(
  ipc: Uint8Array,
  maxRows: number,
): { columns: string[]; rows: unknown[][]; truncated: boolean } {
  if (ipc.byteLength === 0) return { columns: [], rows: [], truncated: false };
  const table = tableFromIPC(ipc);
  const columns = table.schema.fields.map((field) => field.name);
  const truncated = table.numRows > maxRows;
  const rows: unknown[][] = [];
  let seen = 0;
  for (const row of table) {
    if (seen++ >= maxRows) break;
    rows.push(columns.map((name) => jsonValue((row as Record<string, unknown>)[name])));
  }
  return { columns, rows, truncated };
}

function jsonValue(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (ArrayBuffer.isView(value)) return Array.from(value as unknown as ArrayLike<number>);
  if (value && typeof value === "object") return String(value);
  return value;
}
