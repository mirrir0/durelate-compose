/**
 * The composition: Relate and DuckDB in one Durable Object.
 *
 * The engines are the real vendored bundles, the store is the real Durable
 * Object SQLite, and every assertion goes through the Worker's public wire.
 */

import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const auth = { authorization: `Bearer ${env.ADMIN_TOKEN}` };

const post = (path: string, body: unknown) =>
  SELF.fetch(`https://durelate.test/g/test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify(body),
  });

describe("graph", () => {
  it("runs Cypher through Relate", async () => {
    const response = await post("/cypher", {
      script: "MERGE (n:Person {name: 'Ada'}) RETURN n.name AS name",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: Array<{ rows: unknown[]; error: string | null }> };
    expect(body.results[0].error).toBeNull();
    expect(body.results[0].rows).toEqual([{ name: "Ada" }]);
  });

  it("runs SQL through DuckDB", async () => {
    await post("/sql", { sql: "DELETE FROM events WHERE id = 1" });
    await post("/sql", { sql: "INSERT INTO events (id, note) VALUES (1, 'hello')" });
    const response = await post("/sql", { sql: "SELECT id, note FROM events WHERE id = 1" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { rows: unknown[] };
    expect(body.rows).toEqual([["1", "hello"]]);
  });

  it("keeps both engines in one object", async () => {
    await post("/cypher", { script: "MERGE (n:Person {name: 'Grace'})" });
    await post("/sql", { sql: "DELETE FROM events WHERE id = 2" });
    await post("/sql", { sql: "INSERT INTO events (id, note) VALUES (2, 'grace')" });

    const cypher = (await (await post("/cypher", {
      script: "MATCH (n:Person) RETURN n.name AS name ORDER BY name",
    })).json()) as { results: Array<{ rows: unknown[] }> };
    const sql = (await (await post("/sql", {
      sql: "SELECT note FROM events WHERE id IN (1, 2) ORDER BY id",
    })).json()) as { rows: unknown[] };

    expect(cypher.results[0].rows).toEqual([{ name: "Ada" }, { name: "Grace" }]);
    expect(sql.rows).toEqual([["hello"], ["grace"]]);
  });

  it("returns a quack address and token", async () => {
    const response = await SELF.fetch("https://durelate.test/g/test/token", { headers: auth });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { address: string; token: string; attach: string };
    expect(body.address).toBe("quack:durelate.test:443");
    expect(body.token).toMatch(/^[0-9a-f]{64}$/);
    expect(body.attach).toContain("TYPE quack");
  });

  it("checkpoints both engines", async () => {
    const response = await post("/checkpoint", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, persisted: true });
  });

  it("runs several statements on one connection", async () => {
    const response = await post("/sql/batch", {
      statements: ["SELECT 1 AS a", "SELECT 2 AS b"],
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: Array<{ rows: unknown[] }> };
    expect(body.results.map((r) => r.rows)).toEqual([[[1]], [[2]]]);
  });

  it("speaks the relate extension's wire at /query", async () => {
    const read = await post("/query", { cypher: "RETURN 1 AS n" });
    expect(read.status).toBe(200);
    const envelope = (await read.json()) as { rows: unknown[]; error: string | null };
    expect(envelope.error).toBeNull();
    expect(envelope.rows).toEqual([{ n: 1 }]);

    // A statement error rides the envelope, not the status: that is what the
    // extension checks before it reports a Cypher error as an empty result.
    const bad = await post("/query", { cypher: "MATCH (" });
    expect(bad.status).toBe(200);
    expect(((await bad.json()) as { error: string | null }).error).toBeTruthy();
  });

  it("requires the admin token for the host routes", async () => {
    const response = await SELF.fetch("https://durelate.test/g/test/sql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sql: "SELECT 1" }),
    });
    expect(response.status).toBe(401);
  });
});
