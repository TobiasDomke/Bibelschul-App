// The home-server service over real HTTP: storage, limits, CORS, restart.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

await build({
  entryPoints: ["server/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: ".test-runtime/server.mjs",
});
const { listen, openDatabase, limiter } = await import("../.test-runtime/server.mjs");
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
  // Only sync and groups are served; reminders stay with the worker.
  for (const path of ["/", "/config", "/subscription", "/test", "/syncx"])
    assert.equal((await call(path)).status, 404, path);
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
  run.server.closeAllConnections();
  await new Promise((done) => run.server.close(done));
  run.db.close();
  run = await start();
  assert.equal((await call("/sync", "GET", undefined, tablet)).data.revision, 3);
  assert.equal((await call(`/groups/${group.id}`, "GET", undefined, friend)).data.group.members.length, 2);

  // Creating accounts is limited per address, not per device.
  const from = (ip) => ({ "X-Forwarded-For": ip });
  const results = [];
  for (let i = 0; i < 12; i++)
    results.push((await call("/sync/account", "POST", { name: "x", deviceName: "y" }, token(), from("203.0.113.9"))).status);
  assert.equal(results.filter((s) => s === 201).length, 10);
  assert.equal(results.at(-1), 429);
  assert.equal((await call("/sync/account", "POST", { name: "x", deviceName: "y" }, token(), from("203.0.113.10"))).status, 201);
  // Guessing pairing codes is limited per address.
  const guesses = [];
  for (let i = 0; i < 25; i++)
    guesses.push((await call("/sync/join", "POST", { code: "AAAA-AAAA", deviceName: "y" }, token(), from("203.0.113.20"))).status);
  assert.equal(guesses.filter((s) => s === 404).length, 20);
  assert.equal(guesses.at(-1), 429);

  let clock = 0;
  const limit = limiter(2, 1000, () => clock);
  assert.equal((await limit.limit({ key: "a" })).success, true);
  assert.equal((await limit.limit({ key: "a" })).success, true);
  assert.equal((await limit.limit({ key: "a" })).success, false);
  assert.equal((await limit.limit({ key: "b" })).success, true);
  clock = 1001;
  assert.equal((await limit.limit({ key: "a" })).success, true);
  console.log("Home server: sync, groups, limits and restart verified");
} finally {
  run.server.closeAllConnections();
  run.server.close();
  run.db.close();
  await rm(dir, { recursive: true, force: true });
}
