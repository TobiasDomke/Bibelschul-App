// Leseweg service for the home server: device sync and reading groups.
//
// Runs the same request handlers as the Cloudflare worker (worker/sync.ts,
// worker/groups.ts) on Node with a local SQLite file. It listens on localhost
// only; Tailscale Funnel terminates HTTPS and forwards requests. Reminders
// stay with the Cloudflare worker, so every other path is refused here.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { handleRequest, type Env } from "../worker/index";
import { isGroupPath } from "../worker/groups";
import { isSyncPath, MAX_SYNC_BODY } from "../worker/sync";

/** Enough for family, friends and a class; keeps strangers from filling the disk. */
export const MAX_SELF_HOSTED_ACCOUNTS = 500;

/** The part of Cloudflare's D1 interface the handlers use, on node:sqlite. */
export function d1(db: DatabaseSync) {
  const prepare = (sql: string) => {
    const statement = db.prepare(sql);
    let values: any[] = [];
    const run = () => {
      const { changes } = statement.run(...values);
      return { results: [], success: true, meta: { changes: Number(changes) } };
    };
    const query = {
      bind(...args: any[]) {
        values = args;
        return query;
      },
      all: async () => ({ results: statement.all(...values) }),
      first: async () => statement.get(...values) ?? null,
      run: async () => run(),
      runSync: run,
    };
    return query;
  };
  return {
    prepare,
    // D1 runs a batch as one transaction. Everything here is synchronous, so
    // no other request can slip in between.
    async batch(statements: ReturnType<typeof prepare>[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => statement.runSync());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

export function openDatabase(file: string, migrations: string) {
  if (file !== ":memory:") mkdirSync(dirname(resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
  db.exec("CREATE TABLE IF NOT EXISTS applied_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const applied = new Set(
    db.prepare("SELECT name FROM applied_migrations").all().map((row) => row.name),
  );
  for (const name of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
    if (applied.has(name)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(readFileSync(join(migrations, name), "utf8"));
      db.prepare("INSERT INTO applied_migrations VALUES (?, ?)").run(name, Date.now());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return db;
}

/** Sliding window per key, like the worker's rate-limit bindings. */
export function limiter(limit: number, periodMs: number, now = Date.now) {
  const hits = new Map<string, number[]>();
  let swept = now();
  return {
    async limit({ key }: { key: string }) {
      const time = now();
      if (time - swept > periodMs) {
        swept = time;
        for (const [k, times] of hits)
          if (times[times.length - 1] <= time - periodMs) hits.delete(k);
      }
      const recent = (hits.get(key) ?? []).filter((t) => t > time - periodMs);
      if (recent.length >= limit) return { success: false };
      recent.push(time);
      hits.set(key, recent);
      return { success: true };
    },
  };
}

export interface Options {
  db: DatabaseSync;
  /** Web addresses of the app. The native app sends no Origin header. */
  origins: string[];
  now?: () => number;
}

export function createService({ db, origins, now = Date.now }: Options) {
  const env = {
    DB: d1(db),
    API_LIMIT: limiter(20, 60_000, now),
    GROUP_LIMIT: limiter(60, 60_000, now),
    SYNC_LIMIT: limiter(120, 60_000, now),
    VAPID_PUBLIC_KEY: "",
    VAPID_PRIVATE_KEY: "",
  };
  const requests = limiter(600, 60_000, now);
  // A whole class may sit behind one school address.
  const creations = limiter(60, 3_600_000, now);
  return async (request: Request, ip: string) => {
    const origin = request.headers.get("Origin");
    const allowed = origin !== null && origins.includes(origin);
    const reply = (data: unknown, status: number) =>
      new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          Vary: "Origin",
          ...(allowed ? { "Access-Control-Allow-Origin": origin } : {}),
        },
      });
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return reply({ ok: true }, 200);
    if (!isSyncPath(path) && !isGroupPath(path)) return reply({ error: "not_found" }, 404);
    if (!(await requests.limit({ key: ip })).success)
      return reply({ error: "rate_limited" }, 429);
    if (request.method === "POST" && (path === "/sync/account" || path === "/groups")) {
      const accounts = db.prepare("SELECT COUNT(*) AS n FROM sync_accounts").get() as { n: number };
      if (path === "/sync/account" && accounts.n >= MAX_SELF_HOSTED_ACCOUNTS)
        return reply({ error: "capacity_reached" }, 503);
      if (!(await creations.limit({ key: ip })).success)
        return reply({ error: "rate_limited" }, 429);
    }
    const response = await handleRequest(
      request,
      { ...env, APP_ORIGIN: allowed ? origin : origins[0] } as unknown as Env,
      undefined,
      now(),
    );
    if (request.method === "OPTIONS" && allowed)
      response.headers.set("Access-Control-Max-Age", "7200");
    return response;
  };
}

/** Only the local proxy can connect, so its forwarded address is trustworthy. */
function clientIp(incoming: IncomingMessage) {
  const forwarded = incoming.headers["x-forwarded-for"];
  const list = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",");
  return list[list.length - 1].trim() || incoming.socket.remoteAddress || "unknown";
}

async function readBody(incoming: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (size > MAX_SYNC_BODY) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function listen(options: Options, port: number, host = "127.0.0.1") {
  const service = createService(options);
  const server = createServer(async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    const send = async (response: Response) => {
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    };
    try {
      const ip = clientIp(incoming);
      const headers = new Headers();
      for (const name of ["authorization", "content-type", "origin"]) {
        const value = incoming.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      headers.set("CF-Connecting-IP", ip);
      const method = incoming.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readBody(incoming);
      if (!body) {
        outgoing.setHeader("Connection", "close");
        await send(Response.json({ error: "too_large" }, { status: 413 }));
        return;
      }
      await send(
        await service(
          new Request(new URL(incoming.url ?? "/", "http://leseweg.local"), {
            method,
            headers,
            body: body.length ? new Uint8Array(body) : undefined,
          }),
          ip,
        ),
      );
    } catch (error) {
      // Never log request contents: they are personal reading data.
      console.error("request_failed", error instanceof Error ? error.name : "Error");
      if (!outgoing.headersSent) await send(Response.json({ error: "unavailable" }, { status: 503 }));
      else outgoing.end();
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 15_000;
  server.maxConnections = 500;
  return new Promise<typeof server>((ready) => server.listen(port, host, () => ready(server)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const db = openDatabase(
    process.env.LESEWEG_DB ?? "leseweg.db",
    process.env.LESEWEG_MIGRATIONS ?? "migrations",
  );
  const origins = (process.env.LESEWEG_ORIGINS ?? "https://leseweg.pages.dev")
    .split(",").map((value: string) => value.trim()).filter(Boolean);
  const port = Number(process.env.PORT ?? 8787);
  const server = await listen({ db, origins }, port);
  console.log(`Leseweg service on 127.0.0.1:${port}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      server.close(() => {
        db.close();
        process.exit(0);
      });
      server.closeIdleConnections();
    });
}
