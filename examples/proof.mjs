#!/usr/bin/env node
/**
 * The composition proof.
 *
 * 1. Cypher through Relate.
 * 2. SQL through DuckDB.
 * 3. The quack address and token a local DuckDB uses for the relational side.
 * 4. With `--connect`, a local DuckDB 2.0.1 attaches over quack and writes.
 *
 * Usage:
 *   node examples/proof.mjs <url> <admin-token> [--connect]
 *   DURELATE_URL=… ADMIN_TOKEN=… node examples/proof.mjs --connect
 */

import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const connect = args.includes("--connect");
const positional = args.filter((arg) => !arg.startsWith("--"));
const base = positional[0] ?? process.env.DURELATE_URL;
const admin = positional[1] ?? process.env.ADMIN_TOKEN;
const graph = process.env.DURELATE_GRAPH ?? "proof";

if (!base || !admin) {
  console.error(
    [
      "usage: node examples/proof.mjs <url> <admin-token> [--connect]",
      "   or: DURELATE_URL=… ADMIN_TOKEN=… node examples/proof.mjs [--connect]",
    ].join("\n"),
  );
  process.exit(1);
}

const origin = new URL(base).origin;
const auth = { authorization: `Bearer ${admin}` };

async function request(path, init = {}) {
  const response = await fetch(new URL(`/g/${graph}${path}`, origin), init);
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!response.ok) {
    throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  }
  return body;
}

const cypher = (script) =>
  request("/cypher", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ script }),
  });

const sql = (statement) =>
  request("/sql", {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ sql: statement }),
  });

console.log(`== durelate-compose at ${origin}, graph "${graph}" ==\n`);

await cypher("MERGE (n:Person {name: 'Ada'})");
const people = await cypher("MATCH (n:Person) RETURN n.name AS name ORDER BY name");
console.log("Cypher (Relate):");
console.log(JSON.stringify(people.results[0].rows, null, 2), "\n");

await sql("DELETE FROM events WHERE id = 1");
await sql("INSERT INTO events (id, note) VALUES (1, 'hello from the graph')");
const events = await sql("SELECT id, note FROM events ORDER BY id");
console.log("SQL (DuckDB):");
console.log(JSON.stringify(events.rows, null, 2), "\n");

const info = await request("/token", { headers: auth });
console.log("Quack address:");
console.log(`  ${info.address}`);
console.log("Quack token:");
console.log(`  ${info.token}\n`);
console.log("Local DuckDB:");
console.log(
  info.local
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n"),
);
console.log();

if (connect) {
  const sqlText = [
    "INSTALL quack;",
    "LOAD quack;",
    info.attach,
    "SELECT count(*) FROM remote.events;",
    "DELETE FROM remote.events WHERE id = 3;",
    "INSERT INTO remote.events (id, note) VALUES (3, 'hello from local duckdb');",
    "SELECT id, note FROM remote.events ORDER BY id;",
  ].join("\n");

  const py = [
    "import sys, duckdb",
    "token, address = sys.argv[1], sys.argv[2]",
    "con = duckdb.connect()",
    "con.execute('INSTALL quack')",
    "con.execute('LOAD quack')",
    "con.execute(f\"ATTACH '{address}' AS remote (TYPE quack, TOKEN '{token}')\")",
    "con.execute('SELECT count(*) FROM remote.events')",
    "con.execute('DELETE FROM remote.events WHERE id = 3')",
    "con.execute(\"INSERT INTO remote.events (id, note) VALUES (3, 'hello from local duckdb')\")",
    "print(con.execute('SELECT id, note FROM remote.events ORDER BY id').fetchall())",
  ].join("\n");

  const cli = spawnSync("duckdb", ["--version"], { encoding: "utf8" });
  if (cli.status === 0) {
    const version = cli.stdout.trim();
    console.log(`Local CLI: ${version}`);
    if (version.includes("v2.0.1")) {
      const run = spawnSync("duckdb", ["-no-agent", "-c", sqlText], { stdio: "inherit" });
      if (run.status === 0) process.exit(0);
    } else {
      console.log("The CLI is not 2.0.1, so its quack extension speaks a different");
      console.log("wire format. Looking for a 2.0.1 Python client...\n");
    }
  }

  const candidates = [process.env.DUCK_DO_PYTHON, ".venv/bin/python", "python3"].filter(Boolean);
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ["-c", "import duckdb; print(duckdb.__version__)"], {
      encoding: "utf8",
    });
    if (check.status !== 0) continue;
    const version = check.stdout.trim();
    console.log(`Local Python: ${candidate} (duckdb ${version})`);
    if (version !== "2.0.1") continue;
    const run = spawnSync(candidate, ["-c", py, info.token, info.address], { stdio: "inherit" });
    if (run.status === 0) process.exit(0);
  }

  console.log(
    [
      "",
      "The local DuckDB could not attach over quack.",
      "",
      "quack's protocol must match the server's DuckDB (2.0.1). Get a matching",
      "client:",
      "",
      "  python3 -m venv .venv",
      "  .venv/bin/pip install duckdb==2.0.1",
      "  node examples/proof.mjs <url> <admin-token> --connect",
      "",
      `The address and token are still valid: ${info.address}`,
    ].join("\n"),
  );
  process.exit(1);
}
