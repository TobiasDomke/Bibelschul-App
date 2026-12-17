// The home-server service over real HTTP: storage, limits, CORS, restart.
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

await build({
  entryPoints: ["server/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: ".test-runtime/server.mjs",
});
const { createService, listen, openDatabase, limiter } = await import("../.test-runtime/server.mjs");
await build({
  entryPoints: ["server/app-files.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: ".test-runtime/app-files.mjs",
});
const { loadApp } = await import("../.test-runtime/app-files.mjs");
const dir = await mkdtemp(join(tmpdir(), "leseweg-server-"));
const file = join(dir, "leseweg.db");
const APP = "https://leseweg.pages.dev";
const token = () => randomBytes(32).toString("base64url");
const start = async () => {
  const db = openDatabase(file, "worker/migrations");
  const server = await listen({ db, origins: [APP, "https://preview.example"] }, 0);
  return { db, server, base: `http://127.0.0.1:${server.address().port}` };
};
let run = await start();
const call = async (path, method = "GET", body, who, extra = {}) => {
  const response = await fetch(run.base + path, {
    method,
    headers: {
      ...(who ? { Authorization: "Bearer " + who } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...extra,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, data: text ? JSON.parse(text) : null };
};
try {
  assert.deepEqual((await call("/health")).data, { ok: true });
  // Without the built app and keys: no pages and no reminders.
  for (const path of ["/", "/syncx"]) assert.equal((await call(path)).status, 404, path);
  assert.equal((await call("/config")).data.available, false);
  assert.equal((await call("/sync")).status, 401);
  assert.equal((await call("/groups")).status, 401);

  // Browser access: the app's addresses only, including the preflight.
  const preflight = await call("/sync", "OPTIONS", undefined, undefined, { Origin: APP });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), APP);
  assert.match(preflight.headers.get("access-control-allow-methods"), /PUT/);
  assert.match(preflight.headers.get("access-control-allow-headers"), /Authorization/);
  const second = await call("/sync", "GET", undefined, token(), { Origin: "https://preview.example" });
  assert.equal(second.headers.get("access-control-allow-origin"), "https://preview.example");
  const foreign = await call("/sync", "GET", undefined, token(), { Origin: "https://evil.example" });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);

  // Two devices, one account.
  const phone = token(), tablet = token();
  const created = await call("/sync/account", "POST", { name: "Test", deviceName: "iPhone" }, phone);
  assert.equal(created.status, 201);
  const doc = JSON.stringify({ app: "leseweg-sync", text: "Grüße, Пётр 📖" });
  assert.equal((await call("/sync", "PUT", { baseRevision: 0, data: doc }, phone)).data.revision, 1);
  const pair = await call("/sync/pair", "POST", undefined, phone);
  assert.equal((await call("/sync/join", "POST", { code: pair.data.code, deviceName: "iPad" }, tablet)).status, 200);
  assert.equal((await call("/sync", "GET", undefined, tablet)).data.data, doc);
  // Simultaneous writes: exactly one wins, the others see the conflict.
  const writes = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      call("/sync", "PUT", { baseRevision: 1, data: `{"n":${i}}` }, i % 2 ? phone : tablet)),
  );
  assert.equal(writes.filter((r) => r.status === 200).length, 1);
  assert.equal(writes.filter((r) => r.data.error === "conflict").length, 11);
  // Large documents pass, oversized ones do not.
  const big = JSON.stringify({ x: "a".repeat(900_000) });
  assert.equal((await call("/sync", "PUT", { baseRevision: 2, data: big }, phone)).status, 200);
  const huge = await call("/sync", "PUT", JSON.stringify({ baseRevision: 3, data: "a".repeat(1_500_000) }), phone).catch(() => null);
  assert.ok(huge === null || huge.status === 413);

  // Groups: a friend joins and both see each other's numbers.
  const stats = (chapters) => ({ chapters, total: 260, weekChapters: 3, streak: 2, minutes: 90, wpm: 180, lastRead: "2026-12-16", plan: "NT", progress: 1234 });
  const friend = token();
  const group = (await call("/groups", "POST", { groupName: "Freunde", name: "Anna", stats: stats(10), visible: true }, phone)).data.group;
  const joined = (await call("/groups/join", "POST", { code: group.code, name: "Ben", stats: stats(20), visible: true }, friend)).data.group;
  assert.deepEqual(joined.members.map((m) => [m.name, m.stats.chapters]), [["Anna", 10], ["Ben", 20]]);

  // Everything survives a restart, and migrations are not applied twice.
  const { epoch } = (await call("/sync", "GET", undefined, tablet)).data;
  assert.match(epoch, /^[0-9a-f]{32}$/);
  run.server.closeAllConnections();
  await new Promise((done) => run.server.close(done));
  run.db.close();
  run = await start();
  assert.equal((await call("/sync", "GET", undefined, tablet)).data.revision, 3);
  assert.equal((await call("/sync", "GET", undefined, tablet)).data.epoch, epoch, "a restart keeps the epoch");
  const write = (epoch, baseRevision) => call(`/sync?epoch=${epoch}`, "PUT", { baseRevision, data: big }, phone);
  assert.equal((await write("0".repeat(32), 3)).data.error, "conflict", "fetched before a backup was restored");
  assert.equal((await write(epoch, 3)).data.revision, 4);
  assert.equal((await call(`/groups/${group.id}`, "GET", undefined, friend)).data.group.members.length, 2);

  // A database from before the epoch is upgraded in place and keeps its data.
  const threeMigrations = async (file) => {
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE applied_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
    for (const name of ["0001_reminders.sql", "0002_groups.sql", "0003_sync.sql"]) {
      old.exec(await readFile(join("worker/migrations", name), "utf8"));
      old.prepare("INSERT INTO applied_migrations VALUES (?, 1)").run(name);
    }
    old.prepare("INSERT INTO sync_accounts VALUES ('a', 'Test', 'h', '{}', 7, 1, 1)").run();
    return old;
  };
  const opened = (file) => {
    const db = openDatabase(file, "worker/migrations");
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM applied_migrations").get().n, 4);
      const state = Object.fromEntries(db.prepare("SELECT key, value FROM server_state").all().map((row) => [row.key, row.value]));
      return { ...state, revision: db.prepare("SELECT revision FROM sync_accounts").get().revision };
    } finally {
      db.close();
    }
  };
  const old = join(dir, "old.db");
  (await threeMigrations(old)).close();
  const upgraded = opened(old);
  assert.match(upgraded.epoch, /^[0-9a-f]{32}$/);
  assert.notEqual(upgraded.epoch, epoch);
  assert.deepEqual(upgraded, { epoch: upgraded.epoch, revisions: `${upgraded.epoch} 0`, revision: 7 });
  assert.deepEqual(opened(old), upgraded, "unchanged by a restart");
  // The restore script may create the table before the migration runs. After
  // each restore the revisions continue above all earlier ones, once.
  const restored = join(dir, "restored.db");
  (await threeMigrations(restored)).close();
  let highest = Math.floor(Date.now() / 1000) * 1000 - 1;
  for (const letter of ["e", "f"]) {
    const copy = new DatabaseSync(restored);
    copy.exec("CREATE TABLE IF NOT EXISTS server_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    copy.prepare("INSERT OR REPLACE INTO server_state VALUES ('epoch', ?)").run(letter.repeat(32));
    copy.close();
    const first = opened(restored);
    assert.ok(first.revision > highest && Number.isSafeInteger(first.revision));
    assert.deepEqual(first, { epoch: letter.repeat(32), revisions: `${letter.repeat(32)} ${first.revision}`, revision: first.revision });
    assert.deepEqual(opened(restored), first, "raised only once");
    highest = first.revision;
  }

  // Creating accounts is limited per address, not per device.
  const from = (ip) => ({ "X-Forwarded-For": ip });
  const results = [];
  for (let i = 0; i < 62; i++)
    results.push((await call("/sync/account", "POST", { name: "x", deviceName: "y" }, token(), from("203.0.113.9"))).status);
  assert.equal(results.filter((s) => s === 201).length, 60);
  assert.equal(results.at(-1), 429);
  assert.equal((await call("/sync/account", "POST", { name: "x", deviceName: "y" }, token(), from("203.0.113.10"))).status, 201);
  // Guessing pairing codes is limited per address.
  const guesses = [];
  for (let i = 0; i < 25; i++)
    guesses.push((await call("/sync/join", "POST", { code: "AAAA-AAAA", deviceName: "y" }, token(), from("203.0.113.20"))).status);
  assert.equal(guesses.filter((s) => s === 404).length, 20);
  assert.equal(guesses.at(-1), 429);

  // The app itself: same paths, types and headers as the static hosting.
  const site = join(dir, "app");
  await mkdir(join(site, "assets"), { recursive: true });
  const script = "console.log(1);".repeat(500);
  for (const [name, text] of Object.entries({
    "index.html": "<!doctype html><title>Leseweg</title>",
    "sw.js": "self.x = 1;",
    "manifest.webmanifest": "{}",
    "icon.png": "png",
    "assets/index-abc.js": script,
    "geheim.env": "SECRET",
    _headers: "/*\n  X-Content-Type-Options: nosniff\n  Content-Security-Policy: default-src 'self'; connect-src 'self' https://a.example\n/sw.js\n  Cache-Control: no-cache\n/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n",
  }))
    await writeFile(join(site, name), text);
  const home = "https://home.example";
  const keys = { publicKey: "B".repeat(87), privateKey: "c".repeat(43) };
  const web = await listen({ db: run.db, origins: [home, APP], app: loadApp(site), vapid: keys }, 0);
  const base = `http://127.0.0.1:${web.address().port}`;
  try {
    const get = (path, headers = {}, method = "GET") => fetch(base + path, { headers, method, redirect: "manual" });
    const page = await get("/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /^text\/html/);
    assert.equal(page.headers.get("cache-control"), "no-cache");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.equal(page.headers.get("content-security-policy"), "default-src 'self'; connect-src 'self' https://a.example");
    assert.equal(await (await get("/index.html")).text(), await page.text());
    const asset = await get("/assets/index-abc.js", { "Accept-Encoding": "br, gzip" });
    assert.equal(asset.headers.get("content-encoding"), "br");
    assert.match(asset.headers.get("content-type"), /^text\/javascript/);
    assert.match(asset.headers.get("cache-control"), /immutable/);
    assert.equal(await asset.text(), script);
    assert.equal(await (await get("/assets/index-abc.js", { "Accept-Encoding": "identity" })).text(), script);
    assert.equal((await get("/assets/index-abc.js", { "If-None-Match": asset.headers.get("etag") })).status, 304);
    const head = await get("/sw.js", {}, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("cache-control"), "no-cache");
    assert.equal((await get("/manifest.webmanifest")).headers.get("content-type"), "application/manifest+json");
    assert.match((await get("/eine-seite")).headers.get("content-type"), /^text\/html/);
    assert.match(await (await get("/_headers")).text(), /<title>Leseweg/);
    for (const path of ["/geheim.env", "/../leseweg.db", "/%2e%2e/leseweg.db", "/assets/fehlt.js"])
      assert.equal((await get(path)).status, 404, path);
    assert.equal((await get("/", {}, "POST")).status, 404);

    // Browsers send no Origin for a GET to the same address. Reminders still
    // work there, but not from the former address.
    assert.deepEqual(await (await get("/config")).json(), { publicKey: keys.publicKey, available: true });
    const reader = { Authorization: "Bearer " + token() };
    assert.deepEqual(await (await get("/subscription", reader)).json(), { enabled: false });
    assert.equal((await get("/subscription", { ...reader, Origin: APP })).status, 403);
    assert.equal((await get("/sync", { ...reader, Origin: APP })).status, 404, "sync stays open to the former address");
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const body = JSON.stringify({
      time: "07:30", timezone: "Europe/Berlin", language: "de",
      subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: { p256dh: ecdh.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") } },
    });
    const saved = await fetch(base + "/subscription", { method: "PUT", headers: { ...reader, "Content-Type": "application/json", Origin: home }, body });
    assert.equal(saved.status, 200);
    assert.equal((await (await get("/subscription", reader)).json()).enabled, true);
    run.db.exec("UPDATE reminders SET next_run = 0 WHERE next_run > 0");
    run.db.prepare("UPDATE reminders SET next_run = ?").run(Date.now() - 1000);
    const service = createService({ db: run.db, origins: [home, APP], vapid: keys });
    const sent = [];
    const sender = async (row, env) => {
      sent.push([row.time, env.APP_ORIGIN]);
      await new Promise((done) => setTimeout(done, 20));
      return 201;
    };
    await Promise.all([service.remind(sender), service.remind(sender)]);
    await service.remind(sender);
    assert.deepEqual(sent, [["07:30", home]], "once, for the own address");
  } finally {
    web.closeAllConnections();
    web.close();
  }

  let clock = 0;
  const limit = limiter(2, 1000, () => clock);
  assert.equal((await limit.limit({ key: "a" })).success, true);
  assert.equal((await limit.limit({ key: "a" })).success, true);
  assert.equal((await limit.limit({ key: "a" })).success, false);
  assert.equal((await limit.limit({ key: "b" })).success, true);
  clock = 1001;
  assert.equal((await limit.limit({ key: "a" })).success, true);
  console.log("Home server: app delivery, reminders, sync, groups, limits and restart verified");
} finally {
  run.server.closeAllConnections();
  run.server.close();
  run.db.close();
  await rm(dir, { recursive: true, force: true });
}
