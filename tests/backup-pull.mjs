// The Mac's backup pull (scripts/mac) with a stand-in for ssh and the server.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

if (process.platform !== "darwin") {
  console.log("backup pull: skipped, only runs on macOS");
  process.exit(0);
}

const DAY = 86_400_000;
const FOLDERS = ["taeglich", "woechentlich", "vor-aufspielen"];
const root = realpathSync(mkdtempSync(join(tmpdir(), "leseweg abholung-")));
const bin = join(root, "bin");
const sshLog = join(root, "ssh.log");
const modeFile = join(root, "modus");
const notes = join(root, "mitteilungen.log");
const launchLog = join(root, "launchctl.log");
const script = (name, body) => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
  return join(bin, name);
};
const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;

mkdirSync(join(bin, "server"), { recursive: true });
script("server/sudo", `[ "$1" = -n ] && shift; exec "$@"`);
// Runs the remote command locally; the mode file makes it misbehave.
const fakeSsh = script("ssh", `
for last; do :; done
printf '%s\\n' "$*" >>${quote(sshLog)}
export PATH=${quote(join(bin, "server"))}:$PATH
mode=$(cat ${quote(modeFile)})
case "$mode:$last" in
  down:*) echo "ssh: connect to host: Operation timed out" >&2; exit 255 ;;
  denied:*) echo "Permission denied (publickey)." >&2; exit 255 ;;
  hostkey:*) echo "Host key verification failed." >&2; exit 255 ;;
  nosudo:*) exit 3 ;;
  cutlist:*find*) sh -c "$last" | sed '$d'; exit 0 ;;
  cut:*" cat "*) sh -c "$last" | head -c 300; exit 255 ;;
  short:*" cat "*) sh -c "$last" | head -c 300; exit 0 ;;
  hang:*" cat "*) sh -c "$last" | head -c 300; exec sleep 60 ;;
esac
exec sh -c "$last"`);
const fakeNotify = script("osascript", `for last; do :; done; printf '%s\\n' "$last" >>${quote(notes)}`);
const brokenNotify = script("osascript-broken", "exit 1");
const fakeLaunchctl = script("launchctl", `printf '%s\\n' "$*" >>${quote(launchLog)}`);

const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const mode = (value) => writeFileSync(modeFile, value);
const stamp = (time) => new Date(time).toISOString().replace(/[-:]|\.\d+/g, "");
const fileName = (daysAgo) => `leseweg-${stamp(Date.now() - daysAgo * DAY)}.tar.gz`;
const sha = (data) => createHash("sha256").update(data).digest("hex");
const permissions = (path) => (statSync(path).mode & 0o777).toString(8);
const SECRET = "streng-geheim-123";

// A fresh Mac account and an empty server for each scenario.
let count = 0;
const setup = ({ settings = "" } = {}) => {
  const home = join(root, `Mac ${++count} für Ö'Neil & <Co>`);
  const server = join(root, `server ${count}`);
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh/schluessel"), "nur ein Platzhalter");
  writeFileSync(join(home, ".ssh/known_hosts"), "server.test ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEVnd3VzZmFrZWtleWZvcnRlc3Rpbmdvbmx5MTIz\n");
  const base = join(home, "Library/Application Support/Leseweg");
  const env = { ...process.env, HOME: home, LESEWEG_LAUNCHCTL: fakeLaunchctl, LESEWEG_LABEL: "de.leseweg.test" };
  const mac = {
    home, base, server, env,
    store: join(base, "Sicherungen"),
    log: join(home, "Library/Logs/Leseweg/sicherung-abholen.log"),
    agent: join(home, "Library/LaunchAgents/de.leseweg.test.plist"),
    script: join(base, "sicherung-abholen.sh"),
    install: (...args) => spawnSync("scripts/mac/install.sh", args, { env, encoding: "utf8" }),
    uninstall: () => spawnSync("scripts/mac/uninstall.sh", [], { env, encoding: "utf8" }),
    // launchd passes on next to nothing, so neither do these runs.
    run: () => spawnSync(join(base, "sicherung-abholen.sh"), [], { env: { HOME: "/nirgendwo" }, encoding: "utf8" }),
    local: (folder) => readdirSync(join(base, "Sicherungen", folder)).sort(),
    logText: () => (existsSync(join(home, "Library/Logs/Leseweg/sicherung-abholen.log")) ? readFileSync(join(home, "Library/Logs/Leseweg/sicherung-abholen.log"), "utf8") : ""),
  };
  // The first install would show a real notification, so the state exists already.
  mkdirSync(join(base, "Status"), { recursive: true });
  writeFileSync(join(base, "Status/installiert"), String(Math.floor(Date.now() / 1000)));
  const result = mac.install("leser@server.test", join(home, ".ssh/schluessel"));
  assert.equal(result.status, 0, result.stderr);
  appendFileSync(join(base, "abholung.conf"),
    `ssh_bin=${quote(fakeSsh)}\nnotify_bin=${quote(fakeNotify)}\nremote_root=${quote(server)}\nretry_waits=""\n${settings}\n`);
  for (const file of [sshLog, notes]) rmSync(file, { force: true });
  mode("ok");
  return mac;
};

// Writes one backup following the agreement with the server side.
const backup = (mac, folder, name, change = {}) => {
  const dir = mkdtempSync(join(root, "inhalt-"));
  const db = join(dir, "leseweg.db");
  execFileSync("/usr/bin/sqlite3", [db, `create table konten(id, wert); create index suche on konten(wert);
    with recursive n(i) as (select 1 union all select i + 1 from n where i < 400)
    insert into konten select i, hex(randomblob(40)) from n;`]);
  change.db?.(db);
  writeFileSync(join(dir, "leseweg.env"), `VAPID_PRIVATE_KEY=${SECRET}\n`);
  const manifest = {
    format: 1,
    createdAt: new Date().toISOString(),
    reason: folder,
    files: { "leseweg.db": sha(readFileSync(db)), "leseweg.env": sha(readFileSync(join(dir, "leseweg.env"))) },
  };
  change.manifest?.(manifest);
  writeFileSync(join(dir, "manifest.json"), change.manifestText ?? JSON.stringify(manifest));
  const entries = change.entries?.(dir) ?? ["leseweg.db", "leseweg.env", "manifest.json"];
  mkdirSync(join(mac.server, folder), { recursive: true });
  const file = join(mac.server, folder, name);
  execFileSync("/usr/bin/tar", ["-czf", file, "-C", dir, ...(change.tarOptions ?? []), ...entries], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  rmSync(dir, { recursive: true });
  return file;
};
const fetches = () => lines(sshLog).filter((line) => line.includes(" cat ")).length;
const nothingLeft = (mac) => {
  assert.ok(!existsSync(join(mac.base, "Arbeit")), "the work folder is gone");
  for (const folder of FOLDERS) for (const name of mac.local(folder)) assert.match(name, /^leseweg-\d{8}T\d{6}Z\.tar\.gz$/);
};
const test = async (name, body) => {
  try {
    await body();
  } catch (error) {
    console.error(`✗ ${name}`);
    throw error;
  }
};

try {
  for (const file of ["pull-backups.sh", "install.sh", "uninstall.sh"]) execFileSync("/bin/bash", ["-n", join("scripts/mac", file)]);

  await test("first pull, then only what is new", () => {
    const mac = setup();
    const names = { taeglich: fileName(1), woechentlich: fileName(4), "vor-aufspielen": fileName(2) };
    for (const folder of FOLDERS) backup(mac, folder, names[folder]);
    writeFileSync(join(mac.server, "taeglich", fileName(0) + ".teil"), "unfertig");
    writeFileSync(join(mac.server, "taeglich", "leseweg-20269917T023000Z.tar.gz"), "kein Datum");
    writeFileSync(join(mac.server, "taeglich", "leseweg-x;touch y.tar.gz"), "kein Name");
    mkdirSync(join(mac.server, "sonstiges"));
    writeFileSync(join(mac.server, "sonstiges", fileName(1)), "falscher Ordner");
    const result = mac.run();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stderr, "");
    for (const folder of FOLDERS) {
      assert.deepEqual(mac.local(folder), [names[folder]]);
      const copy = join(mac.store, folder, names[folder]);
      assert.deepEqual(readFileSync(copy), readFileSync(join(mac.server, folder, names[folder])));
      assert.equal(permissions(copy), "600");
      assert.equal(permissions(dirname(copy)), "700");
    }
    assert.equal(permissions(mac.store), "700");
    assert.equal(permissions(mac.base), "700");
    assert.equal(fetches(), 3);

    assert.equal(mac.run().status, 0);
    assert.equal(fetches(), 3, "nothing is fetched twice");
    const newer = fileName(0);
    backup(mac, "taeglich", newer);
    assert.equal(mac.run().status, 0);
    assert.equal(fetches(), 4);
    assert.deepEqual(mac.local("taeglich"), [names.taeglich, newer]);
    nothingLeft(mac);
    assert.ok(!mac.logText().includes(SECRET));
    assert.deepEqual(lines(notes), []);
    for (const call of lines(sshLog).filter((line) => line.startsWith("-F"))) {
      assert.match(call, /^-F \/dev\/null .*BatchMode=yes .*StrictHostKeyChecking=yes .*ConnectTimeout=\d+ .*leser@server\.test /);
    }
  });

  await test("broken transfers leave nothing behind and are made up for", async () => {
    const mac = setup();
    const [older, newer] = [fileName(2), fileName(1)];
    backup(mac, "taeglich", older);
    backup(mac, "taeglich", newer);
    mode("cut");
    assert.equal(mac.run().status, 2);
    assert.equal(fetches(), 1, "the run stops when the connection breaks");
    assert.deepEqual(mac.local("taeglich"), []);
    nothingLeft(mac);
    mode("short");
    assert.equal(mac.run().status, 1);
    assert.deepEqual(mac.local("taeglich"), []);
    nothingLeft(mac);

    mode("hang");
    const start = async () => {
      const child = spawn(mac.script, [], { env: {}, stdio: "ignore" });
      const ended = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)));
      const part = join(mac.base, "Arbeit", newer + ".teil");
      for (let i = 0; i < 100 && !(existsSync(part) && statSync(part).size > 0); i++) await sleep(50);
      assert.ok(existsSync(part), "the transfer has begun");
      return { child, ended };
    };
    const running = await start();
    const second = mac.run();
    assert.equal(second.status, 0);
    assert.match(second.stdout, /läuft schon/);
    running.child.kill("SIGTERM");
    assert.equal(await running.ended, 143);
    nothingLeft(mac);
    const killed = await start();
    killed.child.kill("SIGKILL");
    assert.equal(await killed.ended, "SIGKILL");
    assert.deepEqual(mac.local("taeglich"), [], "not even a hard kill leaves half a backup");

    mode("ok");
    assert.equal(mac.run().status, 0);
    assert.deepEqual(mac.local("taeglich"), [older, newer]);
    nothingLeft(mac);
  });

  await test("a transfer that never ends is cut off", () => {
    const mac = setup({ settings: "fetch_limit=1" });
    backup(mac, "taeglich", fileName(1));
    mode("hang");
    assert.equal(mac.run().status, 2);
    assert.deepEqual(mac.local("taeglich"), []);
    nothingLeft(mac);
  });

  await test("only complete, healthy backups are accepted", () => {
    const mac = setup();
    const corrupt = (db) => {
      const data = readFileSync(db);
      data.fill(0xff, 4096 * 2, 4096 * 3);
      writeFileSync(db, data);
    };
    const link = (make) => (dir) => {
      rmSync(join(dir, "leseweg.env"));
      make(dir);
      return ["leseweg.db", "leseweg.env", "manifest.json"];
    };
    const extra = (name) => (dir) => {
      writeFileSync(join(dir, name), "x");
      return ["leseweg.db", "leseweg.env", "manifest.json", name];
    };
    const cases = [
      ["Prüfsumme", { manifest: (m) => (m.files["leseweg.db"] = sha("anders")) }],
      ["Prüfsumme", { manifest: (m) => (m.files["leseweg.env"] = sha("anders")) }],
      ["manifest", { manifest: (m) => (m.format = 2) }],
      ["manifest", { manifest: (m) => (m.reason = "irgendwas") }],
      ["manifest", { manifest: (m) => delete m.files["leseweg.env"] }],
      ["manifest", { manifestText: "{kaputt" }],
      ["Inhalt", { entries: () => ["leseweg.db", "manifest.json"] }],
      ["Inhalt", { entries: extra("mehr.txt") }],
      ["Inhalt", { entries: extra("zeile\nleseweg.db") }],
      ["Inhalt", { entries: () => ["leseweg.db", "leseweg.env", "manifest.json", "leseweg.db"] }],
      ["Inhalt", { tarOptions: ["-s", "|^leseweg.env|../leseweg.env|", "-P"] }],
      ["Inhalt", { tarOptions: ["-s", "|^|/tmp/|", "-P"] }],
      ["Inhalt", { entries: link((dir) => symlinkSync("/etc/hosts", join(dir, "leseweg.env"))) }],
      ["Inhalt", { entries: link((dir) => linkSync(join(dir, "leseweg.db"), join(dir, "leseweg.env"))) }],
      ["Inhalt", { entries: link((dir) => mkdirSync(join(dir, "leseweg.env"))) }],
      // Checksums match in these, only the database itself is bad.
      ["Datenbank", { db: corrupt }],
      ["Datenbank", { db: (db) => writeFileSync(db, "gar keine Datenbank, aber lang genug".repeat(50)) }],
      ["Datenbank", { db: (db) => writeFileSync(db, "") }],
    ];
    for (const [reason, change] of cases) {
      const file = backup(mac, "taeglich", fileName(1), change);
      const result = mac.run();
      assert.equal(result.status, 1, `${reason}: ${result.stdout}`);
      assert.match(result.stdout, new RegExp(`Nicht übernommen.*${reason}`), String(Object.values(change)[0]));
      assert.deepEqual(mac.local("taeglich"), []);
      nothingLeft(mac);
      rmSync(file);
    }
    const garbage = join(mac.server, "taeglich", fileName(1));
    writeFileSync(garbage, "kein Archiv");
    assert.match(mac.run().stdout, /Archiv unvollständig oder unlesbar/);
    // A bad file does not keep the good ones from arriving.
    const good = fileName(3);
    backup(mac, "taeglich", good);
    const weekly = fileName(5);
    backup(mac, "woechentlich", weekly);
    assert.equal(mac.run().status, 1);
    assert.deepEqual(mac.local("taeglich"), [good]);
    assert.deepEqual(mac.local("woechentlich"), [weekly]);
    assert.ok(!mac.logText().includes(SECRET));
  });

  await test("a database that was once in WAL mode is fine", () => {
    const mac = setup();
    backup(mac, "taeglich", fileName(1), {
      db: (db) => execFileSync("/usr/bin/sqlite3", [db, "pragma journal_mode=wal; pragma wal_checkpoint(truncate);"]),
    });
    assert.equal(mac.run().status, 0);
    assert.equal(mac.local("taeglich").length, 1);
  });

  await test("an empty or unreachable server changes nothing here", () => {
    const mac = setup();
    assert.equal(mac.run().status, 0, "the backup folder does not exist yet");
    assert.match(mac.logText(), /noch keine Sicherungen/);
    const name = fileName(1);
    backup(mac, "taeglich", name);
    assert.equal(mac.run().status, 0);
    rmSync(join(mac.server, "taeglich", name));
    assert.equal(mac.run().status, 0);
    rmSync(mac.server, { recursive: true });
    assert.equal(mac.run().status, 0);
    for (const [value, status, text] of [
      ["down", 2, /nicht erreichbar/], ["denied", 1, /lehnt den SSH-Schlüssel ab/], ["hostkey", 1, /Host-Schlüssel/],
      ["nosudo", 1, /nicht auflisten/], ["cutlist", 1, /unvollständig/],
    ]) {
      mode(value);
      const result = mac.run();
      assert.equal(result.status, status, value);
      assert.match(result.stdout, text);
    }
    assert.deepEqual(mac.local("taeglich"), [name]);
    assert.deepEqual(lines(notes), [], "short outages stay silent");
  });

  await test("an unreachable server is tried again within a run", () => {
    const mac = setup({ settings: 'retry_waits="0 0"' });
    mode("down");
    assert.equal(mac.run().status, 2);
    assert.equal(lines(sshLog).filter((line) => line.startsWith("-F")).length, 3);
  });

  await test("old backups are cleaned up only after a successful pull", () => {
    const mac = setup();
    mac.run();
    const keep = { taeglich: 30, woechentlich: 26, "vor-aufspielen": 10 };
    const own = {};
    for (const folder of FOLDERS) {
      own[folder] = Array.from({ length: keep[folder] + 3 }, (_, i) => fileName(i + 2)).sort();
      for (const name of own[folder]) writeFileSync(join(mac.store, folder, name), "alt");
    }
    const foreign = ["notiz.txt", "leseweg-20200101T000000Z.tar.gz.bak", "leseweg-2020.tar.gz", "leseweg-20201301T000000Z.tar.gz"];
    for (const name of foreign) writeFileSync(join(mac.store, "taeglich", name), "bleibt");
    mkdirSync(join(mac.store, "taeglich/leseweg-20200102T000000Z.tar.gz"));

    const untouched = () => {
      for (const folder of FOLDERS) assert.equal(mac.local(folder).filter((n) => own[folder].includes(n)).length, own[folder].length);
    };
    assert.equal(mac.run().status, 0);
    untouched();
    mode("down");
    mac.run();
    untouched();
    mode("ok");
    const bad = backup(mac, "taeglich", fileName(1), { manifest: (m) => (m.files["leseweg.db"] = sha("x")) });
    assert.equal(mac.run().status, 1);
    untouched();
    rmSync(bad);

    // The server still has old ones: they must not come back after cleaning up.
    const newest = {};
    for (const folder of FOLDERS) {
      backup(mac, folder, fileName(60));
      backup(mac, folder, (newest[folder] = fileName(1)));
    }
    rmSync(sshLog);
    assert.equal(mac.run().status, 0);
    assert.equal(fetches(), 3);
    for (const folder of FOLDERS) {
      const expected = [...own[folder].slice(4), newest[folder]];
      assert.equal(expected.length, keep[folder]);
      assert.deepEqual(mac.local(folder).filter((n) => !foreign.includes(n) && !n.includes("20200102")), expected);
    }
    for (const name of foreign) assert.ok(existsSync(join(mac.store, "taeglich", name)), name);
    assert.ok(existsSync(join(mac.store, "taeglich/leseweg-20200102T000000Z.tar.gz")));
    assert.equal(mac.run().status, 0);
    assert.equal(fetches(), 3);
  });

  await test("dates in the future are ignored", () => {
    const mac = setup();
    backup(mac, "taeglich", fileName(-400));
    const real = fileName(1);
    backup(mac, "taeglich", real);
    assert.equal(mac.run().status, 0);
    assert.deepEqual(mac.local("taeglich"), [real]);
  });

  await test("one reminder a day after three days without a new backup", () => {
    const mac = setup();
    const installed = join(mac.base, "Status/installiert");
    const reminded = join(mac.base, "Status/erinnert");
    const daysAgo = (days) => String(Math.floor((Date.now() - days * DAY) / 1000));
    mode("down");
    writeFileSync(installed, daysAgo(2.9));
    mac.run();
    assert.deepEqual(lines(notes), []);
    writeFileSync(installed, daysAgo(3.1));
    mac.run();
    mac.run();
    assert.equal(lines(notes).length, 1);
    assert.match(lines(notes)[0], /Seit 3 Tagen keine neue Sicherung\. Ist der Heimserver an/);
    writeFileSync(reminded, "2026-01-01\n");
    mac.run();
    assert.equal(lines(notes).length, 2, "the next day reminds again");

    // Once there is a backup, its age counts and not the installation.
    rmSync(reminded);
    mode("ok");
    backup(mac, "taeglich", fileName(2));
    mac.run();
    assert.equal(lines(notes).length, 2);
    rmSync(join(mac.store, "taeglich"), { recursive: true });
    rmSync(join(mac.server, "taeglich"), { recursive: true });
    backup(mac, "vor-aufspielen", fileName(5));
    mac.run();
    assert.equal(lines(notes).length, 3);
    assert.match(lines(notes)[2], /Seit 5 Tagen .* obwohl der Heimserver antwortet/);

    // A reminder that could not be shown does not count as today's.
    rmSync(reminded);
    const settings = join(mac.base, "abholung.conf");
    const before = readFileSync(settings);
    appendFileSync(settings, `notify_bin=${quote(brokenNotify)}\n`);
    mac.run();
    writeFileSync(settings, before);
    mac.run();
    assert.equal(lines(notes).length, 4);
  });

  await test("the log stays small", () => {
    const mac = setup();
    writeFileSync(mac.log, "2026-01-01 00:00:00 Nichts Neues.\n".repeat(10_000));
    mac.run();
    const text = mac.logText();
    assert.ok(text.length < 20_000);
    assert.match(text, /liegen noch keine Sicherungen/);
    assert.equal(permissions(mac.log), "644", "an existing file keeps its permissions");
  });

  await test("installing again updates, removing keeps the backups", () => {
    const mac = setup();
    const name = fileName(1);
    backup(mac, "taeglich", name);
    mac.run();
    const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", mac.agent], { encoding: "utf8" }));
    assert.equal(plist.Label, "de.leseweg.test");
    assert.deepEqual(plist.ProgramArguments, [mac.script]);
    assert.equal(plist.RunAtLoad, true);
    assert.ok(plist.StartCalendarInterval.length >= 4);
    assert.equal(plist.StartInterval, undefined);
    assert.equal(permissions(mac.agent), "644");
    execFileSync("/usr/bin/plutil", ["-lint", "-s", mac.agent]);
    for (const file of [mac.agent, mac.script]) {
      assert.ok(!execFileSync("/usr/bin/xattr", [file], { encoding: "utf8" }).includes("quarantine"), "launchd refuses quarantined files");
    }

    const settings = readFileSync(join(mac.base, "abholung.conf"), "utf8");
    const installed = readFileSync(join(mac.base, "Status/installiert"), "utf8");
    writeFileSync(mac.script, "alt");
    rmSync(launchLog);
    const again = mac.install();
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(readFileSync(mac.script), readFileSync("scripts/mac/pull-backups.sh"));
    assert.equal(readFileSync(join(mac.base, "abholung.conf"), "utf8"), settings);
    assert.equal(readFileSync(join(mac.base, "Status/installiert"), "utf8"), installed);
    assert.deepEqual(lines(launchLog).map((line) => line.split(" ")[0]), ["bootout", "bootstrap"]);
    assert.equal(mac.run().status, 0);

    // A first installation notes the time and shows one notification.
    rmSync(join(mac.base, "Status/installiert"));
    for (let i = 0; i < 2; i++) {
      assert.equal(mac.install().status, 0);
      const age = Date.now() / 1000 - Number(readFileSync(join(mac.base, "Status/installiert"), "utf8"));
      assert.ok(age >= 0 && age < 60);
      assert.deepEqual(lines(notes), ["Sicherungen vom Heimserver landen ab jetzt automatisch auf diesem Mac."]);
    }

    assert.notEqual(mac.install("kein-server").status, 0);
    assert.notEqual(mac.install("leser@unbekannt.test", join(mac.home, ".ssh/schluessel")).status, 0);
    assert.notEqual(mac.install("leser@server.test", "/gibt/es/nicht").status, 0);
    assert.equal(readFileSync(join(mac.base, "abholung.conf"), "utf8"), settings, "a failed attempt changes nothing");

    for (let i = 0; i < 2; i++) assert.equal(mac.uninstall().status, 0);
    assert.deepEqual(readdirSync(mac.base), ["Sicherungen"]);
    assert.deepEqual(mac.local("taeglich"), [name]);
    assert.ok(!existsSync(mac.agent));
    assert.ok(!existsSync(dirname(mac.log)));
    assert.notEqual(mac.install().status, 0, "without settings the server is needed again");
  });

  await test("the copy in the project does not run on its own", () => {
    const result = spawnSync("scripts/mac/pull-backups.sh", [], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Nicht eingerichtet/);
  });

  console.log("backup pull: all checks passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
