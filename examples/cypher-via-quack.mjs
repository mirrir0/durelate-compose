#!/usr/bin/env node
/**
 * The cross-engine proof: a local DuckDB, over quack, makes the remote DuckDB
 * write Cypher.
 *
 *   local duckdb ──quack──▶ remote DuckDB (graph "analyst")
 *                              └─ cypher('…/g/social', 'MERGE …', 'read_write')
 *                                   └─ POST /g/social/query ──▶ remote Relate
 *
 * The local duck only speaks quack. The `cypher()` call is planned and executed
 * by the **remote** DuckDB, which is why the remote module has the relate
 * extension linked and its quack export is wrapped with `WebAssembly.promising`.
 *
 * Usage:
 *   node examples/cypher-via-quack.mjs <url> <admin-token> [--connect]
 */

import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const connect = args.includes("--connect");
const positional = args.filter((arg) => !arg.startsWith("--"));
const base = positional[0] ?? process.env.DURELATE_URL;
const admin = positional[1] ?? process.env.ADMIN_TOKEN;
const ANALYST = process.env.DURELATE_ANALYST ?? "analyst";
const SOCIAL = process.env.DURELATE_SOCIAL ?? "social";

if (!base || !admin) {
  console.error("usage: node examples/cypher-via-quack.mjs <url> <admin-token> [--connect]");
  process.exit(1);
}

const origin = new URL(base).origin;
const auth = { authorization: `Bearer ${admin}` };
const nodeName = `via-quack-${Date.now()}`;

async function request(path, init = {}) {
  const response = await fetch(new URL(path, origin), init);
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

const sql = (path, body) =>
  request(path, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const socialNames = async () => {
  const result = await request(`/g/${SOCIAL}/cypher`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ script: "MATCH (n:Person) RETURN n.name AS name ORDER BY name" }),
  });
  return result.results[0].rows.map((row) => row.name);
};

console.log(`== cypher-via-quack at ${origin} ==`);
console.log(`analyst: ${ANALYST}, social: ${SOCIAL}, node: ${nodeName}\n`);

// One connection, one request: the relate secret and the views must exist
// together, and the secret is in-memory.
const batch = await sql(`/g/${ANALYST}/sql/batch`, {
  async: true,
  statements: [
    `CREATE OR REPLACE SECRET relate_social (TYPE relate, TOKEN '${admin}', SCOPE '${origin}/g/${SOCIAL}')`,
    `CREATE OR REPLACE VIEW cypher_people AS SELECT * FROM cypher('${origin}/g/${SOCIAL}', 'MATCH (n:Person) RETURN n.name AS name')`,
    // The view's bind runs the statement once; the local duck's scan runs it
    // again. That is why the script deletes the node in between.
    `CREATE OR REPLACE VIEW cypher_add AS SELECT * FROM cypher('${origin}/g/${SOCIAL}', 'MERGE (n:Person {name: "${nodeName}"}) RETURN n.name AS name', 'read_write')`,
  ],
});
if (!batch.persisted) throw new Error("the analyst object did not persist its views");

console.log("after view creation:", await socialNames());

await sql(`/g/${SOCIAL}/cypher`, {
  script: `MATCH (n:Person {name: '${nodeName}'}) DELETE n`,
});
console.log("after delete:      ", await socialNames());

const info = await request(`/g/${ANALYST}/token`, { headers: auth });
console.log(`\nquack address: ${info.address}`);
console.log(`quack token:   ${info.token}\n`);

const localSql = [
  "INSTALL quack;",
  "LOAD quack;",
  `CREATE SECRET (TYPE quack, TOKEN '${info.token}', EXTRA_HTTP_HEADERS MAP {'X-Graph': '${ANALYST}'});`,
  `ATTACH '${info.address}' AS remote (TYPE quack);`,
  "SELECT * FROM remote.cypher_people;",
  "SELECT * FROM remote.cypher_add;",
].join("\n");

console.log("local DuckDB:");
console.log(
  localSql
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n"),
);
console.log();

if (!connect) {
  console.log("Run with --connect to execute it, then check the node is back.");
  process.exit(0);
}

const cli = spawnSync("duckdb", ["--version"], { encoding: "utf8" });
if (cli.status !== 0) {
  console.log("The `duckdb` CLI is not on PATH; the SQL above is the proof.");
  process.exit(0);
}
const version = cli.stdout.trim();
console.log(`local CLI: ${version}`);
if (!version.includes("v2.0.1")) {
  console.log("quack's protocol must match the server (2.0.1); a different CLI will not attach.");
  process.exit(1);
}

const run = spawnSync("duckdb", ["-no-agent", "-c", localSql], { stdio: "inherit" });
if (run.status !== 0) process.exit(run.status ?? 1);

const names = await socialNames();
console.log("\nafter local duck:  ", names);
if (!names.includes(nodeName)) {
  console.error(`\nFAILED: the remote Relate graph has no ${nodeName}`);
  process.exit(1);
}
console.log(`\nOK: the local duck made the remote DuckDB write ${nodeName} through cypher().`);
