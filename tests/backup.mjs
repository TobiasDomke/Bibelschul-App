// Backup and restore of the home server, with the real programs, the real
// server as its own process and a stand-in for systemctl.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const bundle = (entry, outfile) =>
  build({ entryPoints: [entry], bundle: true, platform: "node", target: "node22", format: "esm", outfile });
await bundle("server/index.ts", ".test-runtime/backup/server.mjs");
await bundle("server/backup-cli.ts", ".test-runtime/backup/cli.mjs");
await bundle("server/backup.ts", ".test-runtime/backup/backup.mjs");
const { weeklyDue, prune } = await import("../.test-runtime/backup/backup.mjs");
const CLI = resolve(".test-runtime/backup/cli.mjs");
const SERVER = resolve(".test-runtime/backup/server.mjs");
const QUIET = "--disable-warning=ExperimentalWarning";
const NAME = /^leseweg-\d{8}T\d{6}Z\.tar\.gz$/;
const SECRET = "geheimer-testschluessel";

const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "leseweg-backup-")));
const at = (...parts) => join(root, ...parts);
const live = at("state", "leseweg.db");
const envFile = at("leseweg.env");
const backups = at("backups");
for (const dir of ["state", "migrations", "control"]) fs.mkdirSync(at(dir));
fs.chmodSync(at("state"), 0o700);
const envText = `VAPID_PUBLIC_KEY=${"B".repeat(87)}\nVAPID_PRIVATE_KEY=${SECRET}\n`;
fs.writeFileSync(envFile, envText, { mode: 0o600 });
for (const file of fs.readdirSync("worker/migrations").filter((name) => name.endsWith(".sql")))
  fs.copyFileSync(join("worker/migrations", file), at("migrations", file));
if (!fs.existsSync(at("migrations", "0004_server_state.sql")))
  fs.writeFileSync(
    at("migrations", "0004_server_state.sql"),
    "CREATE TABLE IF NOT EXISTS server_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);\n",
  );

const port = await new Promise((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
const url = `http://127.0.0.1:${port}`;

// Stand-in for systemctl. Files in control/ switch on faults.
fs.writeFileSync(at("systemctl.mjs"), `
import fs from "node:fs"; import { spawn } from "node:child_process";
const at = (name) => ${JSON.stringify(at("control"))} + "/" + name;
const has = (name) => fs.existsSync(at(name));
const once = (name) => has(name) && (fs.rmSync(at(name)), true);
const pid = () => has("pid") ? Number(fs.readFileSync(at("pid"), "utf8")) : 0;
const alive = () => { try { return pid() > 0 && (process.kill(pid(), 0), true); } catch { return false; } };
const command = process.argv[2];
if (command !== "show") fs.appendFileSync(at("log"), command + "\\n");
if (command === "stop") {
  if (has("interrupt")) for (const signal of ["SIGINT", "SIGHUP", "SIGTERM"]) process.kill(process.ppid, signal);
  if (has("refuse-stop")) process.exit(1);
  if (alive()) process.kill(pid(), has("hard-stop") ? "SIGKILL" : "SIGTERM");
  while (alive()) await new Promise((done) => setTimeout(done, 20));
}
if (command === "start" && once("lock-work"))
  for (const name of fs.readdirSync(${JSON.stringify(at("state"))}).filter((name) => name.startsWith("wieder")))
    fs.chmodSync(${JSON.stringify(at("state"))} + "/" + name, 0o500);
if (command === "start" && !alive()) {
  if (once("break-start") || has("never-start")) process.exit(1);
  const log = fs.openSync(at("server.log"), "a");
  const child = spawn(process.execPath, [${JSON.stringify(QUIET)}, ${JSON.stringify(SERVER)}], {
    detached: true, stdio: ["ignore", log, log],
    env: { PATH: process.env.PATH, PORT: "${port}", LESEWEG_DB: ${JSON.stringify(live)},
      LESEWEG_MIGRATIONS: ${JSON.stringify(at("migrations"))} },
  });
  fs.writeFileSync(at("pid"), String(child.pid));
  child.unref();
}
if (command === "show") console.log(alive() ? "active" : "inactive");
`);
const systemctl = at("systemctl");
fs.writeFileSync(systemctl, `#!/bin/sh\nexec "${process.execPath}" "${at("systemctl.mjs")}" "$@"\n`, { mode: 0o755 });
const fault = (name, on = true) => (on ? fs.writeFileSync(at("control", name), "") : fs.rmSync(at("control", name), { force: true }));
const serviceLog = () => (fs.existsSync(at("control", "log")) ? fs.readFileSync(at("control", "log"), "utf8") : "");

const settings = (extra = {}) => ({
  ...process.env, LESEWEG_DB: live, LESEWEG_ENV_FILE: envFile, LESEWEG_BACKUPS: backups,
  LESEWEG_SYSTEMCTL: systemctl, LESEWEG_URL: url, LESEWEG_WAIT_MS: "15000", ...extra,
});
const cli = (args, { env, input = "" } = {}) => {
  const run = spawnSync(process.execPath, [QUIET, CLI, ...args], { encoding: "utf8", env: settings(env), input });
  const text = run.stdout + run.stderr;
  assert.ok(!text.includes(SECRET) && !text.includes("Testperson"), "no keys or contents in messages");
  return { ok: run.status === 0, text };
};
const succeed = (args, options) => {
  const run = cli(args, options);
  assert.ok(run.ok, run.text);
  return run.text;
};
const fail = (args, pattern, options) => {
  const run = cli(args, options);
  assert.ok(!run.ok, `should fail: ${args.join(" ")}\n${run.text}`);
  assert.match(run.text, pattern);
  return run.text;
};
const list = (folder) => (fs.existsSync(join(backups, folder)) ? fs.readdirSync(join(backups, folder)).sort() : []);
const newest = (folder) => join(backups, folder, list(folder).filter((name) => NAME.test(name)).at(-1));
const hash = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const tidy = () => {
  assert.deepEqual(fs.readdirSync(backups).filter((name) => name.endsWith(".teil")), [], "no unfinished files");
  for (const folder of ["taeglich", "woechentlich", "vor-aufspielen"])
    for (const name of list(folder)) assert.ok(!name.endsWith(".teil"));
};
let opened = 0;
const unpack = (archive) => {
  const dir = at(`unpacked-${++opened}`);
  fs.mkdirSync(dir);
  execFileSync("tar", ["-xzf", archive, "-C", dir]);
  return dir;
};
const query = (file, sql) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const epochOf = (file) => query(file, "SELECT value FROM server_state WHERE key = 'epoch'")[0]?.value;

// A connection of its own each time: fetch would reuse one from before a restart.
const call = (path, method, who, body) =>
  new Promise((done, failed) => {
    const headers = { Authorization: `Bearer ${who}`, ...(body ? { "Content-Type": "application/json" } : {}) };
    const sent = request(url + path, { method, headers, agent: false }, async (response) => {
      let text = "";
      for await (const chunk of response.setEncoding("utf8")) text += chunk;
      done({ status: response.statusCode, data: JSON.parse(text) });
    });
    sent.on("error", failed).end(body && JSON.stringify(body));
  });
const token = () => randomBytes(32).toString("base64url");
const phone = token();
const doc = (text) => JSON.stringify({ text });
const reading = async () => {
  const { data } = await call("/sync", "GET", phone);
  return { ...data, data: data.data && JSON.parse(data.data).text };
};
// The server may number differently after a restore, so always ask first.
const save = async (text) => {
  const { data } = await call("/sync", "GET", phone);
  const body = { baseRevision: data.revision, data: doc(text) };
  assert.equal((await call("/sync", "PUT", phone, body)).status, 200);
};
const control = (command) => execFileSync(systemctl, [command, "leseweg"], { encoding: "utf8" });
const started = async () => {
  control("start");
  for (let i = 0; i < 100; i++) {
    if (await call("/health", "GET", "").then((r) => r.status === 200, () => false)) return;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.fail(fs.readFileSync(at("control", "server.log"), "utf8"));
};

try {
  // ---------- Backups while the real server runs and another process writes
  await started();
  assert.equal((await call("/sync/account", "POST", phone, { name: "Testperson", deviceName: "iPhone" })).status, 201);
  await save("Stand 1");
  // Each transaction adds one group and one member; a torn copy has unequal numbers.
  const writer = spawn(process.execPath, [QUIET, "--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite"; import fs from "node:fs";
    const db = new DatabaseSync(${JSON.stringify(live)});
    // Everything stays in -wal, where a plain copy of the file would miss it.
    db.exec("PRAGMA busy_timeout = 10000; PRAGMA wal_autocheckpoint = 0");
    for (let i = 0; ; i++) {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("INSERT INTO groups VALUES (?, ?, ?, 0)").run("g" + i, "c" + i, "x".repeat(3000));
      db.prepare("INSERT INTO members (group_id, member_id, token_hash, name, joined_at, updated_at) VALUES (?, 'm', 't', 'n', 0, 0)").run("g" + i);
      db.exec("COMMIT");
      fs.writeSync(1, i + "\\n");
      if (i % 5 === 0) await new Promise((done) => setTimeout(done, 1));
    }`], { stdio: ["ignore", "pipe", "inherit"] });
  let confirmed = -1;
  writer.stdout.on("data", (data) => (confirmed = Number(String(data).trim().split("\n").at(-1))));
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  while (confirmed < 50) await wait(10);
  let last = 0;
  for (let i = 0; i < 4; i++) {
    const before = confirmed;
    const run = spawn(process.execPath, [QUIET, CLI, "vor-aufspielen"], { env: settings(), stdio: "ignore" });
    assert.equal(await new Promise((done) => run.once("exit", done)), 0);
    const db = join(unpack(newest("vor-aufspielen")), "leseweg.db");
    const groups = query(db, "SELECT COUNT(*) AS n FROM groups")[0].n;
    assert.equal(query(db, "SELECT COUNT(*) AS n FROM members")[0].n, groups, "one consistent moment");
    assert.ok(groups > before && groups > last, "contains everything confirmed before it began");
    last = groups;
  }
  writer.kill("SIGKILL");
  await new Promise((done) => writer.once("close", done));
  assert.equal(list("vor-aufspielen").length, 4);

  // ---------- The agreed format
  const first = newest("vor-aufspielen");
  const content = unpack(first);
  assert.deepEqual(fs.readdirSync(content).sort(), ["leseweg.db", "leseweg.env", "manifest.json"]);
  const manifest = JSON.parse(fs.readFileSync(join(content, "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest).sort(), ["createdAt", "files", "format", "reason"]);
  assert.equal(manifest.format, 1);
  assert.equal(manifest.reason, "vor-aufspielen");
  assert.equal(`leseweg-${manifest.createdAt.slice(0, 19).replace(/[-:]/g, "")}Z.tar.gz`, basename(first));
  assert.deepEqual(manifest.files, {
    "leseweg.db": hash(join(content, "leseweg.db")),
    "leseweg.env": hash(join(content, "leseweg.env")),
  });
  assert.equal(fs.readFileSync(join(content, "leseweg.env"), "utf8"), envText);
  assert.equal(fs.readFileSync(join(content, "leseweg.db"))[18], 1, "no WAL needed to read it");
  assert.equal(fs.statSync(first).mode & 0o777, 0o600);
  for (const dir of [backups, join(backups, "vor-aufspielen")]) assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  tidy();

  // ---------- Daily and weekly
  succeed(["taeglich"]);
  succeed(["taeglich"]);
  assert.equal(list("taeglich").length, 2);
  assert.equal(list("woechentlich").length, 1, "one weekly, not one per night");
  const day = 86_400_000;
  const weekly = Date.UTC(...((n) => [n.slice(8, 12), n.slice(12, 14) - 1, n.slice(14, 16), n.slice(17, 19), n.slice(19, 21), n.slice(21, 23)])(basename(newest("woechentlich"))).map(Number));
  assert.equal(weeklyDue(backups, weekly + 6 * day), false);
  assert.equal(weeklyDue(backups, weekly + 7 * day - 5000), true, "a few seconds early still counts");
  assert.equal(weeklyDue(backups, weekly - 30 * day), true, "a date in the future does not block it");

  // ---------- Retention: only exact names, only after success
  const stampName = (i) => `leseweg-2025${String(1 + Math.floor(i / 28)).padStart(2, "0")}${String(1 + (i % 28)).padStart(2, "0")}T023000Z.tar.gz`;
  const strangers = ["leseweg-20250101T023000Z.tar.gz.teil2", "leseweg-2025.tar.gz", "notiz.txt", "xleseweg-20250101T023000Z.tar.gz"];
  for (const folder of ["taeglich", "woechentlich", "vor-aufspielen"]) {
    for (let i = 0; i < 20; i++) fs.writeFileSync(join(backups, folder, stampName(i)), "alt");
    for (const name of strangers) fs.writeFileSync(join(backups, folder, name), "fremd");
    fs.mkdirSync(join(backups, folder, "leseweg-20240101T000000Z.tar.gz"));
  }
  const snapshot = () => JSON.stringify(["taeglich", "woechentlich", "vor-aufspielen"].map(list));
  const full = snapshot();
  const liveHash = hash(live);
  // Everything that can fail: nothing is deleted, nothing half done remains.
  fail(["taeglich"], /gibt es nicht/, { env: { LESEWEG_ENV_FILE: at("fehlt.env") } });
  fail(["taeglich"], /gibt es nicht/, { env: { LESEWEG_DB: at("fehlt.db") } });
  fs.writeFileSync(at("leer.env"), "");
  fail(["taeglich"], /VAPID_PUBLIC_KEY/, { env: { LESEWEG_ENV_FILE: at("leer.env") } });
  fs.writeFileSync(at("kaputt.db"), fs.readFileSync(join(content, "leseweg.db")).fill(0xff, 4096, 40_000));
  fail(["taeglich"], /nicht kopieren|beschädigt|nicht lesbar/, { env: { LESEWEG_DB: at("kaputt.db") } });
  const foreign = new DatabaseSync(at("fremd.db"));
  foreign.exec("CREATE TABLE irgendwas (x)");
  foreign.close();
  fail(["taeglich"], /fehlen Tabellen/, { env: { LESEWEG_DB: at("fremd.db") } });
  // A full disk, imitated by a limit for the size of written files.
  const limited = spawnSync("/bin/sh", ["-c", 'ulimit -f 100; exec "$@"', "sh", process.execPath, QUIET, CLI, "taeglich"], { env: settings(), encoding: "utf8" });
  assert.notEqual(limited.status, 0, "writing fails");
  assert.equal(snapshot(), full, "failures leave every old backup alone");
  assert.equal(hash(live), liveHash, "and never touch the database");
  succeed(["vor-aufspielen"]); // also clears what the failed write left
  assert.equal(list("vor-aufspielen").filter((name) => NAME.test(name)).length, 10 + 1 /* the folder */);
  assert.equal(list("taeglich").filter((name) => NAME.test(name)).length, 22 + 1);
  for (const name of strangers) assert.ok(list("vor-aufspielen").includes(name), name);
  succeed(["taeglich"]);
  assert.equal(list("taeglich").filter((name) => NAME.test(name)).length, 14 + 1);
  assert.equal(list("woechentlich").filter((name) => NAME.test(name)).length, 21 + 1, "not due, not touched");
  tidy();
  // With a wrong clock the new backup may look like the oldest.
  fs.mkdirSync(at("uhr"));
  for (let i = 0; i < 5; i++) fs.writeFileSync(at("uhr", stampName(i + 5)), "");
  fs.writeFileSync(at("uhr", stampName(0)), "");
  prune(at("uhr", stampName(0)), 3);
  assert.deepEqual(fs.readdirSync(at("uhr")).sort(), [stampName(0), stampName(8), stampName(9)]);

  // ---------- Killed in the middle
  const big = at("gross.db");
  fs.copyFileSync(join(content, "leseweg.db"), big);
  const filler = new DatabaseSync(big);
  const row = filler.prepare("INSERT INTO groups VALUES (?, ?, ?, 0)");
  filler.exec("BEGIN");
  for (let i = 0; i < 60; i++) row.run("big" + i, "big" + i, randomBytes(500_000).toString("hex"));
  filler.exec("COMMIT");
  filler.close();
  const complete = snapshot();
  for (const ms of [0, 120, 350]) {
    const run = spawn(process.execPath, [QUIET, CLI, "vor-aufspielen"], { env: settings({ LESEWEG_DB: big }), stdio: "ignore" });
    while (!fs.readdirSync(backups).some((name) => name.endsWith(".teil"))) await wait(2);
    await wait(ms);
    run.kill("SIGKILL");
    await new Promise((done) => run.once("exit", done));
    assert.equal(snapshot(), complete, "an interrupted backup never gets a final name");
    assert.ok(fs.readdirSync(backups).some((name) => name.endsWith(".teil")), "killed while working");
  }
  // Two at once: one waits for the other.
  const both = await Promise.all([1, 2].map(() => {
    const run = spawn(process.execPath, [QUIET, CLI, "vor-aufspielen"], { env: settings(), stdio: "ignore" });
    return new Promise((done) => run.once("exit", done));
  }));
  assert.deepEqual(both, [0, 0]);
  tidy();
  fs.rmSync(big);

  // ---------- Restoring: refused without a sound backup or a clear yes
  const source = newest("vor-aufspielen"); // reading progress "Stand 1"
  assert.equal((await reading()).data, "Stand 1");
  await save("Stand 2");
  fs.rmSync(at("control", "log"));
  const pack = (name, change, files = ["leseweg.db", "leseweg.env", "manifest.json"]) => {
    const dir = unpack(source);
    change(dir);
    execFileSync("tar", ["-czf", at(name), "-C", dir, ...files], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    return at(name);
  };
  const remanifest = (dir, change) => {
    const file = join(dir, "manifest.json");
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    change(value);
    fs.writeFileSync(file, JSON.stringify(value));
  };
  const changeDatabase = (sql) => (dir) => {
    const db = new DatabaseSync(join(dir, "leseweg.db"));
    db.exec(sql);
    db.close();
    remanifest(dir, (m) => (m.files["leseweg.db"] = hash(join(dir, "leseweg.db"))));
  };
  // As backups looked before the migration that introduced the epoch.
  const good = pack("alt.tar.gz", changeDatabase(
    "DROP TABLE IF EXISTS server_state; DELETE FROM applied_migrations WHERE name >= '0004'",
  ));
  const bytes = fs.readFileSync(good);
  const flipped = Buffer.from(bytes);
  flipped[Math.floor(bytes.length / 2)] ^= 0xff;
  fs.writeFileSync(at("gekippt.tar.gz"), flipped);
  fs.writeFileSync(at("halb.tar.gz"), bytes.subarray(0, Math.floor(bytes.length / 2)));
  const bad = [
    [at("gekippt.tar.gz"), /./],
    [at("halb.tar.gz"), /./],
    [at("fehlt.tar.gz"), /gibt es nicht/],
    [pack("geaendert.tar.gz", (dir) => fs.appendFileSync(join(dir, "leseweg.env"), "X=1\n")), /Prüfsumme/],
    [pack("format.tar.gz", (dir) => remanifest(dir, (m) => (m.format = 2))), /passt nicht/],
    [pack("grund.tar.gz", (dir) => remanifest(dir, (m) => (m.reason = "toString"))), /passt nicht/],
    [pack("mehr.tar.gz", (dir) => fs.writeFileSync(join(dir, "mehr"), ""), ["leseweg.db", "leseweg.env", "manifest.json", "mehr"]), /erwarteten Dateien/],
    [pack("weniger.tar.gz", () => {}, ["leseweg.db", "manifest.json"]), /erwarteten Dateien/],
    [pack("verweis.tar.gz", (dir) => { fs.rmSync(join(dir, "leseweg.env")); fs.symlinkSync(envFile, join(dir, "leseweg.env")); }), /anderes als Dateien/],
    [pack("innen.tar.gz", (dir) => {
      const db = join(dir, "leseweg.db");
      fs.writeFileSync(db, fs.readFileSync(db).fill(0xff, 4096, 40_000));
      remanifest(dir, (m) => (m.files["leseweg.db"] = hash(db)));
    }), /beschädigt|nicht lesbar/],
  ];
  for (const [file, pattern] of bad) fail(["wiederherstellen", file, "--ja"], pattern);
  fail(["wiederherstellen", good, "--unsinn"], /nicht verstanden/);
  for (const input of ["", "nein\n", "j\n"])
    assert.match(succeed(["wiederherstellen", good], { input }), /nichts verändert/);
  const check = succeed(["wiederherstellen", basename(source), "--pruefen"]);
  assert.match(check, /1 Konto, 1 Gerät, \d+ Gruppen/);
  assert.equal(serviceLog(), "", "the service was never stopped");
  assert.equal((await reading()).data, "Stand 2");
  assert.deepEqual(fs.readdirSync(at("state")).filter((name) => name.startsWith("wieder")), []);

  // ---------- A complete restore of a backup older than server_state
  fs.chmodSync(live, 0o640);
  const migrationsOf = (file) => query(file, "SELECT name, applied_at FROM applied_migrations ORDER BY name");
  const oldMigrations = migrationsOf(join(unpack(good), "leseweg.db"));
  assert.ok(!oldMigrations.some(({ name }) => name.startsWith("0004")));
  fault("interrupt"); // Ctrl-C, a lost connection and "kill" while it works
  const done = succeed(["wiederherstellen", good], { input: "ja\n" });
  fault("interrupt", false);
  assert.match(done, /läuft noch/);
  assert.match(done, /Fertig\./);
  assert.equal((await reading()).data, "Stand 1");
  const epoch = epochOf(live);
  assert.match(epoch, /^[0-9a-f]{32}$/);
  assert.equal(fs.statSync(live).mode & 0o777, 0o640, "same mode as before");
  assert.equal(fs.statSync(live).uid, fs.statSync(at("state")).uid);
  const nowMigrations = migrationsOf(live);
  assert.deepEqual(nowMigrations.filter(({ name }) => name < "0004"), oldMigrations, "list of migrations untouched");
  assert.ok(nowMigrations.some(({ name }) => name === "0004_server_state.sql"), "the service caught up");
  assert.deepEqual(fs.readdirSync(at("state")).filter((name) => name.startsWith("wieder")), [], "nothing left over");
  assert.equal(fs.readFileSync(envFile, "utf8"), envText);
  // The replaced state is a backup of its own, with the last saved change.
  const replaced = newest("vor-aufspielen");
  assert.notEqual(replaced, source);
  assert.equal(query(join(unpack(replaced), "leseweg.db"), "SELECT data FROM sync_accounts")[0].data, doc("Stand 2"));
  tidy();
  await save("Stand 3"); // the service can write

  // "neueste" brings that state back, again with a new identity.
  succeed(["wiederherstellen", "neueste", "--ja"]);
  assert.equal((await reading()).data, "Stand 2");
  assert.notEqual(epochOf(live), epoch);
  // Chosen by number from the list.
  const other = succeed(["wiederherstellen", "--pruefen"], { input: "1\n" });
  assert.match(other, /vollständig und fehlerfrei/);

  // ---------- Failure after the exchange: back to the state before
  await save("Stand 4");
  const current = epochOf(live);
  const quick = { env: { LESEWEG_WAIT_MS: "2500" } };
  fault("hard-stop"); // the last changes are still in -wal only
  fault("break-start");
  const newKeys = pack("schluessel.tar.gz", (dir) => {
    fs.writeFileSync(join(dir, "leseweg.env"), envText.replace("BBB", "CCC"));
    remanifest(dir, (m) => (m.files["leseweg.env"] = hash(join(dir, "leseweg.env"))));
  });
  fail(["wiederherstellen", newKeys, "--ja", "--mit-schluesseln"], /läuft wieder mit dem vorigen Stand/, quick);
  assert.equal((await reading()).data, "Stand 4", "changes from -wal included");
  assert.equal(epochOf(live), current);
  assert.equal(fs.readFileSync(envFile, "utf8"), envText, "keys are back as well");
  const leftover = () => fs.readdirSync(at("state")).filter((name) => name.startsWith("wieder"));
  assert.equal(leftover().length, 1, "files for troubleshooting");
  fs.rmSync(at("state", leftover()[0]), { recursive: true });
  // The service starts and /health says "ok", but it cannot use this database.
  const unusable = pack("unbrauchbar.tar.gz", changeDatabase("ALTER TABLE sync_devices RENAME COLUMN token_hash TO anders"));
  fail(["wiederherstellen", unusable, "--ja"], /läuft wieder mit dem vorigen Stand/, quick);
  assert.equal((await reading()).data, "Stand 4");
  fs.rmSync(at("state", leftover()[0]), { recursive: true });
  // Without open changes the very same bytes come back.
  fault("hard-stop", false);
  control("stop");
  const exact = hash(live);
  fault("never-start");
  fail(["wiederherstellen", good, "--ja"], /Dienst antwortet nicht/, quick);
  assert.equal(hash(live), exact);
  assert.ok(!fs.existsSync(`${live}-wal`));
  fs.rmSync(at("state", leftover()[0]), { recursive: true });
  fault("never-start", false);
  await started();
  assert.equal((await reading()).data, "Stand 4");
  // A service that does not stop: nothing is exchanged.
  fault("refuse-stop");
  fail(["wiederherstellen", good, "--ja"], /nichts verändert/i, quick);
  fault("refuse-stop", false);
  assert.equal((await reading()).data, "Stand 4");
  assert.deepEqual(leftover(), []);

  // Trouble with tidying up afterwards does not undo a restore that worked.
  fault("lock-work");
  assert.match(succeed(["wiederherstellen", good, "--ja"]), /Fertig[^]*nicht mehr gebraucht/);
  assert.equal((await reading()).data, "Stand 1");
  fs.chmodSync(at("state", leftover()[0]), 0o700);
  fs.rmSync(at("state", leftover()[0]), { recursive: true });

  // ---------- Keys only on request
  succeed(["wiederherstellen", newKeys, "--ja"]);
  assert.equal(fs.readFileSync(envFile, "utf8"), envText);
  succeed(["wiederherstellen", newKeys, "--ja", "--mit-schluesseln"]);
  assert.match(fs.readFileSync(envFile, "utf8"), /CCC/);
  assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  fs.rmSync(envFile);
  fail(["wiederherstellen", good, "--ja"], /--mit-schluesseln/);
  succeed(["wiederherstellen", good, "--ja", "--mit-schluesseln"]);
  assert.equal(fs.readFileSync(envFile, "utf8"), envText);
  fs.rmSync(at("state", leftover()[0]), { recursive: true }); // kept: no keys, so no archive

  // ---------- The current database is damaged
  fault("hard-stop");
  await save("Stand 5");
  control("stop");
  const broken = fs.readFileSync(live).fill(0xff, 0, 30_000);
  fs.writeFileSync(live, broken);
  fs.writeFileSync(`${live}-wal`, "keine gültigen Änderungen");
  fault("never-start");
  fail(["wiederherstellen", good, "--ja"], /nicht als Sicherung ablegen/, quick);
  assert.ok(fs.readFileSync(live).equals(broken), "put back exactly as it was");
  assert.equal(fs.readFileSync(`${live}-wal`, "utf8"), "keine gültigen Änderungen");
  fs.rmSync(at("state", leftover()[0]), { recursive: true });
  fault("never-start", false);
  fault("hard-stop", false);
  succeed(["wiederherstellen", good, "--ja"]);
  assert.equal((await reading()).data, "Stand 1");
  const kept = at("state", leftover()[0]);
  assert.ok(fs.readFileSync(join(kept, "vorher.db")).equals(broken), "the damaged files stay");
  assert.equal(fs.readFileSync(join(kept, "vorher.db-wal"), "utf8"), "keine gültigen Änderungen");

  // ---------- A new computer without a database
  control("stop");
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(live + suffix, { force: true });
  succeed(["wiederherstellen", good, "--ja"]);
  assert.equal((await reading()).data, "Stand 1");
  assert.equal(fs.statSync(live).mode & 0o777, 0o600);
  tidy();
  console.log("Backup: consistent copies, retention, refusals, restore and way back verified");
} finally {
  fault("interrupt", false);
  fault("hard-stop");
  try {
    control("stop");
  } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}
