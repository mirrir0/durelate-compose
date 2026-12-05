/**
 * The Worker is a router: `/g/<graph>/…` selects a Durable Object, and the
 * object owns both engines.
 *
 * Public:
 *   POST /g/<graph>/quack  — the quack protocol (token inside the protocol)
 *
 * Admin (`Authorization: Bearer $ADMIN_TOKEN`):
 *   POST /g/<graph>/cypher      — { script, params? } -> { results }
 *   POST /g/<graph>/sql         — { sql, async? } -> { columns, rows }
 *   GET  /g/<graph>/token       — the quack address and token
 *   POST /g/<graph>/checkpoint  — fold the Relate WAL and persist DuckDB
 *   GET  /g/<graph>/health      — liveness
 */

import type { Env } from "./env.ts";

export { GraphObject } from "./graph-do.ts";

const GRAPH = /^\/g\/([A-Za-z0-9_-]{1,64})(\/.*)$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/") return landing();
    if (url.pathname === "/health") return json({ ok: true });

    // Quack's client always posts to `/quack`; the graph travels in a header
    // the attach secret adds. This route is public: the quack token is checked
    // inside the protocol.
    if (url.pathname === "/quack") {
      if (request.method !== "POST") return json({ error: "use POST" }, 405);
      const graph = request.headers.get("x-graph") ?? "default";
      const stub = env.GRAPH.get(env.GRAPH.idFromName(graph));
      const headers = new Headers(request.headers);
      headers.set("x-peer", request.headers.get("cf-connecting-ip") ?? "unknown");
      return stub.fetch(
        new Request(new URL("/quack", url), {
          method: "POST",
          headers,
          body: await request.arrayBuffer(),
        }),
      );
    }

    const match = url.pathname.match(GRAPH);
    if (!match) return json({ error: "use /g/<graph>/…" }, 404);

    const [, graph, rest] = match;
    // The quack token is checked inside the protocol; a quack client has no
    // ADMIN_TOKEN. Everything else is the host's admin surface.
    if (rest !== "/quack" && !authorized(request, env)) return unauthorized();

    const stub = env.GRAPH.get(env.GRAPH.idFromName(graph));
    const target = new URL(rest, url);
    const headers = new Headers(request.headers);

    if (rest === "/token") {
      target.searchParams.set("host", url.host);
      target.searchParams.set("secure", url.protocol === "https:" ? "1" : "0");
      target.searchParams.set("graph", graph);
    }
    if (rest === "/quack") {
      headers.set("x-peer", request.headers.get("cf-connecting-ip") ?? "unknown");
    }

    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    return stub.fetch(
      new Request(target, {
        method: request.method,
        headers,
        ...(hasBody ? { body: await request.arrayBuffer() } : {}),
      }),
    );
  },
} satisfies ExportedHandler<Env>;

function authorized(request: Request, env: Env): boolean {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return false;
  const header = request.headers.get("authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return timingSafeEqual(given, expected);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function landing(): Response {
  return json({
    name: "durelate-compose",
    what: "A graph Durable Object hosting Relate (Cypher) and DuckDB (SQL), from duck-do and relate-do.",
    routes: {
      "POST /g/<graph>/cypher": "admin: Cypher via Relate",
      "POST /g/<graph>/sql": "admin: SQL via DuckDB",
      "GET /g/<graph>/token": "admin: the quack address and token",
      "POST /g/<graph>/quack": "the quack protocol",
      "POST /g/<graph>/checkpoint": "admin: checkpoint both engines",
      "GET /g/<graph>/health": "liveness",
    },
  });
}

function unauthorized(): Response {
  return json({ error: "unauthorized: send `Authorization: Bearer <ADMIN_TOKEN>`" }, 401);
}

function json(body: unknown, status = 200): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
