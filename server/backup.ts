// Backups of the home server: one consistent, verified archive per run.
//
// The database is in WAL mode and in use, so copying the file would lose or
// tear data. VACUUM INTO writes a complete single file from one read snapshot
// while the service keeps running. An archive gets its final name only after
// it was unpacked, compared with its checksums and opened again.
//
// Messages are for the operator and the journal: never any contents or keys.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, chownSync, closeSync, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Reason = "taeglich" | "woechentlich" | "vor-aufspielen";
/** How many archives stay, per folder. */
export const KEEP: Record<Reason, number> = { taeglich: 14, woechentlich: 8, "vor-aufspielen": 10 };
export const ARCHIVE_NAME = /^leseweg-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z\.tar\.gz$/;
const DB = "leseweg.db";
const ENV = "leseweg.env";
const MANIFEST = "manifest.json";
/**
 * The tables every version so far has. A later migration that drops one must
 * wait until no backup of the older version is needed: the new program also
 * backs up the old database before an update.
 */
const TABLES = [
  "applied_migrations", "groups", "members", "reminders",
  "sync_accounts", "sync_devices", "sync_pairings",
];

export interface Paths {
  db: string;
  env: string;
  backups: string;
}
export interface Counts {
  accounts: number;
  devices: number;
  groups: number;
}
export interface Manifest {
  format: 1;
  createdAt: string;
  reason: Reason;
  files: Record<string, string>;
}
export interface Checked {
  manifest: Manifest;
  counts: Counts;
  /** The unpacked files, for whoever goes on with them. */
  db: string;
  env: string;
}
/** An expected problem with a message for the operator. */
export class BackupError extends Error {}

export const errorText = (error: unknown) =>
  error instanceof BackupError
    ? error.message
    : error instanceof Error
      ? `${(error as NodeJS.ErrnoException).code ?? error.name}: ${error.message}`
      : "Unbekannter Fehler";

export function syncToDisk(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function sha256(path: string) {
  const hash = createHash("sha256");
  const chunk = Buffer.alloc(1 << 20);
  const fd = openSync(path, "r");
  try {
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0; ) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

export const randomHex = (bytes: number) => Buffer.from(randomBytes(bytes)).toString("hex");
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Opens without ever changing the database file itself. */
export function readDatabase<T>(file: string, use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    return use(db);
  } finally {
    db.close();
  }
}

export function countRows(db: DatabaseSync): Counts {
  const count = (table: string) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
  return { accounts: count("sync_accounts"), devices: count("sync_devices"), groups: count("groups") };
}

/** Throws unless the database is intact and has the tables of this service. */
export function checkDatabase(file: string): Counts {
  try {
    return readDatabase(file, (db) => {
      const result = db.prepare("PRAGMA integrity_check").all();
      if (result.length !== 1 || result[0].integrity_check !== "ok")
        throw new BackupError("Die Datenbank ist beschädigt (integrity_check).");
      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
      );
      const missing = TABLES.filter((name) => !tables.has(name));
      if (missing.length) throw new BackupError(`Der Datenbank fehlen Tabellen: ${missing.join(", ")}.`);
      return countRows(db);
    });
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError(`Die Datenbank ist nicht lesbar (${errorText(error)}).`);
  }
}

function checkEnv(file: string) {
  const text = readFileSync(file, "utf8");
  for (const name of ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY"])
    if (!new RegExp(`^${name}=\\S+`, "m").test(text))
      throw new BackupError(`In der Schlüsseldatei fehlt ${name}.`);
}

function tar(args: string[]) {
  // COPYFILE_DISABLE: no extra ._ files when the tests run on a Mac.
  const { status, stdout, stderr, error } = spawnSync("tar", args, {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", COPYFILE_DISABLE: "1" },
  });
  if (error || status !== 0)
    throw new BackupError(`tar ist fehlgeschlagen: ${(error ? errorText(error) : stderr.trim()) || status}`);
  return stdout;
}

function readManifest(file: string): Manifest {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new BackupError("Das Verzeichnis der Sicherung (manifest.json) ist nicht lesbar.");
  }
  const files = manifest?.files;
  if (
    manifest?.format !== 1 ||
    !Object.hasOwn(KEEP, manifest.reason) ||
    typeof manifest.createdAt !== "string" ||
    Number.isNaN(Date.parse(manifest.createdAt)) ||
    !files || Object.keys(files).sort().join() !== [DB, ENV].join()
  )
    throw new BackupError("Das Verzeichnis der Sicherung (manifest.json) passt nicht zu diesem Programm.");
  return manifest;
}

/** Unpacks an archive into a new folder and checks all of it. */
export function checkArchive(archive: string, into: string): Checked {
  if (!existsSync(archive)) throw new BackupError(`Die Sicherung ${archive} gibt es nicht.`);
  const names = tar(["-tzf", archive]).split("\n").filter(Boolean).sort();
  if (names.join() !== [DB, ENV, MANIFEST].join())
    throw new BackupError("Die Sicherung enthält nicht genau die erwarteten Dateien.");
  mkdirSync(into, { mode: 0o700 });
  tar(["-xzf", archive, "-C", into, "--no-same-owner", "--no-same-permissions"]);
  for (const name of names)
    if (!lstatSync(join(into, name)).isFile())
      throw new BackupError("Die Sicherung enthält etwas anderes als Dateien.");
  const manifest = readManifest(join(into, MANIFEST));
  for (const [name, expected] of Object.entries(manifest.files))
    if (sha256(join(into, name)) !== expected)
      throw new BackupError(`Die Prüfsumme von ${name} stimmt nicht.`);
  checkEnv(join(into, ENV));
  return { manifest, counts: checkDatabase(join(into, DB)), db: join(into, DB), env: join(into, ENV) };
}

/**
 * One program at a time: the nightly run, an update and a restore. The lock is
 * an open SQLite transaction, which the system releases even after a crash.
 */
export async function withLock<T>(backups: string, use: () => T | Promise<T>, waitMs = 600_000): Promise<T> {
  ownFolder(backups);
  const lock = new DatabaseSync(join(backups, ".sperre"));
  try {
    chmodSync(join(backups, ".sperre"), 0o600);
    try {
      lock.exec(`PRAGMA busy_timeout = ${waitMs}; BEGIN EXCLUSIVE`);
    } catch (error) {
      throw (error as { errcode?: number }).errcode === 5
        ? new BackupError("Eine andere Sicherung oder Wiederherstellung läuft noch.")
        : error;
    }
    // Whatever an interrupted run left behind; nobody else is working now.
    for (const name of readdirSync(backups))
      if (/^arbeit-[0-9a-f]+\.teil$/.test(name)) rmSync(join(backups, name), { recursive: true, force: true });
    return await use();
  } finally {
    lock.close();
  }
}

function ownFolder(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** A private folder for unfinished files; removed in any case. */
export async function withWorkFolder<T>(backups: string, use: (folder: string) => T | Promise<T>): Promise<T> {
  const folder = join(backups, `arbeit-${randomHex(6)}.teil`);
  mkdirSync(folder, { mode: 0o700 });
  try {
    return await use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Reading as root may create -wal and -shm. SQLite gives them the owner of the
 * database; make sure of it, or the service could no longer write.
 */
function keepOwner(db: string) {
  const { uid, gid } = statSync(db);
  for (const path of [`${db}-wal`, `${db}-shm`])
    try {
      const now = statSync(path);
      if (now.uid !== uid || now.gid !== gid) chownSync(path, uid, gid);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

const archiveName = (time: Date) =>
  `leseweg-${time.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z.tar.gz`;

/** Creates and checks one archive. Deletes nothing; call inside withLock(). */
export async function createBackup(paths: Paths, reason: Reason): Promise<{ file: string; counts: Counts }> {
  if (!existsSync(paths.db)) throw new BackupError(`Die Datenbank ${paths.db} gibt es nicht.`);
  if (!existsSync(paths.env))
    throw new BackupError(
      `Die Schlüsseldatei ${paths.env} gibt es nicht. Aus einer Sicherung zurückholen: ` +
        "leseweg-wiederherstellen --mit-schluesseln",
    );
  const folder = join(paths.backups, reason);
  ownFolder(folder);
  return withWorkFolder(paths.backups, (work) => {
    const content = join(work, "inhalt");
    mkdirSync(content, { mode: 0o700 });
    try {
      readDatabase(paths.db, (db) => db.prepare("VACUUM INTO ?").run(join(content, DB)));
    } catch (error) {
      throw new BackupError(`Die Datenbank ließ sich nicht kopieren (${errorText(error)}).`);
    } finally {
      keepOwner(paths.db);
    }
    copyFileSync(paths.env, join(content, ENV));
    let time = new Date();
    while (existsSync(join(folder, archiveName(time)))) {
      sleep(200);
      time = new Date();
    }
    const manifest: Manifest = {
      format: 1,
      createdAt: time.toISOString(),
      reason,
      files: { [DB]: sha256(join(content, DB)), [ENV]: sha256(join(content, ENV)) },
    };
    writeFileSync(join(content, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
    for (const name of [DB, ENV, MANIFEST]) chmodSync(join(content, name), 0o600);
    const name = archiveName(time);
    const unfinished = join(work, `${name}.teil`);
    tar(["-czf", unfinished, "-C", content, DB, ENV, MANIFEST]);
    chmodSync(unfinished, 0o600);
    syncToDisk(unfinished);
    const { counts } = checkArchive(unfinished, join(work, "pruefung"));
    const file = join(folder, name);
    linkSync(unfinished, file); // Unlike a rename, never replaces a file.
    syncToDisk(folder);
    syncToDisk(paths.backups);
    return { file, counts };
  });
}

export function archives(folder: string) {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => ARCHIVE_NAME.test(name) && lstatSync(join(folder, name)).isFile())
    .sort();
}

export function archiveTime(name: string) {
  const part = ARCHIVE_NAME.exec(name)!;
  return Date.UTC(+part[1], +part[2] - 1, +part[3], +part[4], +part[5], +part[6]);
}

/** Removes the oldest archives beyond the limit, never the one just created. */
export function prune(created: string, keep: number) {
  const folder = dirname(created);
  const others = archives(folder).filter((name) => join(folder, name) !== created);
  for (const name of others.slice(0, Math.max(0, others.length - (keep - 1)))) unlinkSync(join(folder, name));
}

const WEEK = 7 * 86_400_000;

/** Half a day of slack, or a few seconds would push the weekly one back a day. */
export function weeklyDue(backups: string, now: number) {
  return !archives(join(backups, "woechentlich")).some((name) => {
    const age = now - archiveTime(name);
    return age > -60_000 && age < WEEK - 43_200_000;
  });
}

export const describe = ({ accounts, devices, groups }: Counts) =>
  `${accounts} ${accounts === 1 ? "Konto" : "Konten"}, ${devices} ${devices === 1 ? "Gerät" : "Geräte"}, ` +
  `${groups} ${groups === 1 ? "Gruppe" : "Gruppen"}`;

/** A whole run: create, check, then tidy up. The nightly one adds the weekly. */
export function runBackup(paths: Paths, reason: Reason, say: (line: string) => void) {
  return withLock(paths.backups, async () => {
    const reasons: Reason[] = [reason];
    if (reason === "taeglich" && weeklyDue(paths.backups, Date.now())) reasons.push("woechentlich");
    const files: string[] = [];
    for (const each of reasons) {
      const { file, counts } = await createBackup(paths, each);
      say(`Sicherung erstellt und geprüft: ${file} (${describe(counts)})`);
      prune(file, KEEP[each]);
      files.push(file);
    }
    return files;
  });
}
