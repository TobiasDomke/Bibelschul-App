// Brings a backup back into service.
//
// Rules that keep the reading progress safe at every step:
// - The chosen backup is checked completely before anything changes.
// - The service is stopped before its state is secured, so nothing that a
//   device was told is saved can be missing from that copy.
// - The old files are kept as they are (hard links, no reading necessary, so it
//   works for a damaged database too) until a checked archive of them exists.
// - The database is replaced by renaming a finished file. There is no moment
//   without a database, in which a restart would begin with an empty one.
// - Afterwards the database has a new identity ("epoch"), so devices merge
//   with it instead of taking over the older state.
import { spawnSync } from "node:child_process";
import {
  chmodSync, chownSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, renameSync,
  rmSync, statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  archives, archiveTime, BackupError, checkArchive, checkDatabase, createBackup, describe, errorText, KEEP,
  randomHex, readDatabase, sha256, syncToDisk, withLock, withWorkFolder, type Counts, type Paths, type Reason,
} from "./backup";

export interface Service {
  stop(): void;
  start(): void;
  /** True once the service is certain to have let go of the database. */
  stopped(): boolean;
  /** Answers and can read its database. */
  healthy(): Promise<boolean>;
}
export interface RestoreOptions {
  paths: Paths;
  archive: string;
  /** Also put back /etc/leseweg.env. */
  keys: boolean;
  /** Only check and describe the backup. */
  checkOnly: boolean;
  confirm: () => Promise<boolean>;
  service: Service;
  say: (line: string) => void;
  waitMs: number;
}

const UNIT = "leseweg";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

export function systemdService(systemctl: string, base: string): Service {
  // Results are judged by the state afterwards, not by the exit code: Ctrl-C
  // also reaches these child processes, while systemd carries on.
  const run = (...args: string[]) => spawnSync(systemctl, args, { encoding: "utf8" });
  const state = () => run("show", "--property=ActiveState", "--value", UNIT).stdout?.trim();
  return {
    stop: () => void run("stop", UNIT),
    start() {
      run("reset-failed", UNIT);
      run("start", UNIT);
    },
    stopped: () => ["inactive", "failed"].includes(state()),
    async healthy() {
      if (state() !== "active") return false;
      try {
        const get = (path: string, headers = {}) =>
          fetch(base + path, { headers, signal: AbortSignal.timeout(3000) });
        if (!(await get("/health")).ok) return false;
        // An unknown device: "not linked" if the database works, else 503.
        const token = randomHex(32).slice(0, 43);
        return (await get("/sync", { Authorization: `Bearer ${token}` })).status < 500;
      } catch {
        return false;
      }
    },
  };
}

async function until(test: () => boolean | Promise<boolean>, waitMs: number) {
  for (const end = Date.now() + waitMs; ; await pause(250)) {
    if (await test()) return true;
    if (Date.now() >= end) return false;
  }
}

const present = (path: string) => existsSync(path) && statSync(path).size > 0;
const remove = (path: string) => rmSync(path, { force: true });
/** Files that belong to the previous database and would be applied to the next. */
const leftovers = ["-wal", "-shm", "-journal"];

/** Keeps the file itself where possible; a copy only across file systems. */
function keep(from: string, to: string) {
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
    syncToDisk(to);
  }
}

/** A separate copy with owner and mode of the original; a link if that fails. */
function duplicate(from: string, to: string) {
  try {
    const { uid, gid, mode } = statSync(from);
    copyFileSync(from, to);
    chownSync(to, uid, gid);
    chmodSync(to, mode & 0o777);
    syncToDisk(to);
  } catch {
    remove(to);
    linkSync(from, to);
  }
}

/** Takes the changes waiting in -wal into the file, so that one file is all. */
function foldWal(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA synchronous = FULL; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
  } finally {
    db.close();
  }
  checkDatabase(file);
  if (present(`${file}-wal`)) throw new BackupError("Offene Änderungen ließen sich nicht übernehmen.");
  for (const suffix of leftovers) remove(file + suffix);
  syncToDisk(file);
}

export function readEpoch(file: string) {
  return readDatabase(file, (db) =>
    db.prepare("SELECT value FROM server_state WHERE key = 'epoch'").get()?.value as string | undefined);
}

/** The identity devices compare: a different one means "merge, do not replace". */
export function setNewEpoch(file: string) {
  const epoch = randomHex(16);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL");
    // Same statement as migration 0004, for backups older than that. The list
    // of applied migrations stays as it is; the service catches up on start.
    db.exec("CREATE TABLE IF NOT EXISTS server_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.prepare(
      "INSERT INTO server_state (key, value) VALUES ('epoch', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(epoch);
  } finally {
    db.close();
  }
  if (readEpoch(file) !== epoch) throw new BackupError("Die neue Kennung ließ sich nicht setzen.");
  return epoch;
}

function replaceFile(from: string, to: string, like: string) {
  const next = `${to}.neu`;
  const { uid, gid, mode } = existsSync(like) ? statSync(like) : { uid: 0, gid: 0, mode: 0o600 };
  remove(next);
  copyFileSync(from, next);
  if (process.getuid?.() === 0) chownSync(next, uid, gid);
  chmodSync(next, mode & 0o777);
  syncToDisk(next);
  renameSync(next, to);
  syncToDisk(dirname(to));
}

const localTime = (time: string | number) =>
  new Date(time).toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "full", timeStyle: "medium" });

/** All backups on this server, newest first. */
export function listArchives(backups: string) {
  return (Object.keys(KEEP) as Reason[])
    .flatMap((reason) => archives(join(backups, reason)).map((name) => ({ reason, file: join(backups, reason, name) })))
    .sort((a, b) => basename(b.file).localeCompare(basename(a.file)))
    .map((entry) => ({ ...entry, label: `${localTime(archiveTime(basename(entry.file)))}  (${entry.reason})` }));
}

/** Resolves to false if nothing was to be changed, throws if it did not work. */
export function restore(options: RestoreOptions): Promise<boolean> {
  const { paths, say } = options;
  return withLock(paths.backups, () =>
    withWorkFolder(paths.backups, async (work) => {
      const { manifest, counts, db, env } = checkArchive(options.archive, join(work, "auswahl"));
      say("Die Sicherung ist vollständig und fehlerfrei.");
      say(`  Datei:   ${options.archive}`);
      say(`  Stand:   ${localTime(manifest.createdAt)} (${manifest.reason})`);
      say(`  Umfang:  ${describe(counts)}`);
      const sameKeys = existsSync(paths.env) && sha256(paths.env) === sha256(env);
      if (options.checkOnly) return false;
      if (!existsSync(dirname(paths.db)))
        throw new BackupError(
          `Der Ordner ${dirname(paths.db)} fehlt. Erst Leseweg aufspielen (npm run server:deploy), dann wiederherstellen.`,
        );
      if (!existsSync(paths.env) && !options.keys)
        throw new BackupError(`${paths.env} fehlt. Mit dem Schalter --mit-schluesseln kommt sie aus der Sicherung zurück.`);
      say(
        options.keys
          ? sameKeys ? "  Schlüssel: unverändert" : "  Schlüssel: werden durch die aus der Sicherung ersetzt"
          : sameKeys
            ? "  Schlüssel: bleiben, gleich wie in der Sicherung"
            : "  Schlüssel: bleiben, WEICHEN aber von der Sicherung AB. Erinnerungen aus der Sicherung kommen dann nicht an.",
      );
      say("Alles, was der Server seit diesem Zeitpunkt gespeichert hat, wird ersetzt. Der jetzige Stand wird vorher gesichert.");
      if (!(await options.confirm())) {
        say("Abgebrochen. Es wurde nichts verändert.");
        return false;
      }
      await exchange(options, { db, env: options.keys && !sameKeys ? env : undefined, counts });
      return true;
    }));
}

async function exchange(
  { paths, service, say, waitMs }: RestoreOptions,
  chosen: { db: string; env?: string; counts: Counts },
) {
  const folder = dirname(paths.db);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
  // Beside the database: renaming is only atomic within one file system.
  const work = join(folder, `wiederherstellung-${stamp}`);
  mkdirSync(work, { mode: 0o700 });
  const next = join(work, "neu.db");
  const before = join(work, "vorher.db");
  const back = join(work, "zurueck.db");
  const envBefore = join(work, "vorher.env");

  // Everything that can go wrong with the new file should do so now.
  let epoch: string;
  try {
    copyFileSync(chosen.db, next);
    epoch = setNewEpoch(next);
    checkDatabase(next);
    // Owner as before, or the service could not open it. The folder stands in
    // for a missing database; systemd gives both to the service.
    const like = existsSync(paths.db) ? statSync(paths.db) : undefined;
    const owner = like ?? statSync(folder);
    chownSync(next, owner.uid, owner.gid);
    chmodSync(next, like ? like.mode & 0o777 : 0o600);
    syncToDisk(next);
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }

  // From here on the service is down; neither Ctrl-C nor a lost SSH
  // connection may stop the program half way.
  const ignore = () => say("Bitte warten, die Wiederherstellung läuft noch.");
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, ignore);
  let changed = false;
  let existed = false;
  let archive: string | undefined;
  try {
    say("Dienst wird angehalten …");
    service.stop();
    if (!(await until(service.stopped, waitMs))) throw new BackupError("Der Dienst ließ sich nicht anhalten.");

    existed = existsSync(paths.db);
    if (existed) {
      keep(paths.db, before);
      const pending = present(`${paths.db}-wal`);
      if (pending) keep(`${paths.db}-wal`, `${before}-wal`);
      if (present(`${paths.db}-journal`)) keep(`${paths.db}-journal`, `${before}-journal`);
      // The way back is prepared before it is needed.
      const prepareBack = () => {
        for (const suffix of ["", ...leftovers]) {
          remove(back + suffix);
          if (existsSync(before + suffix)) duplicate(before + suffix, back + suffix);
        }
      };
      prepareBack();
      if (pending)
        try {
          const { uid, gid, mode } = statSync(back);
          if (statSync(back).ino === statSync(before).ino) throw new BackupError("Keine eigene Kopie.");
          foldWal(back);
          chownSync(back, uid, gid);
          chmodSync(back, mode & 0o777);
        } catch {
          prepareBack(); // Damaged: then exactly the files as they were.
        }
      try {
        archive = (await createBackup({ ...paths, db: before }, "vor-aufspielen")).file;
        say(`Jetziger Stand gesichert: ${archive}`);
      } catch (error) {
        say(`Der jetzige Stand ließ sich nicht als Sicherung ablegen: ${errorText(error)}`);
        say(`Seine Dateien bleiben unverändert liegen: ${work}/vorher.db*`);
      }
    }
    if (existsSync(paths.env)) {
      copyFileSync(paths.env, envBefore);
      chmodSync(envBefore, 0o600);
    }
    syncToDisk(work);
    // Something else may have started it in the meantime.
    if (!service.stopped()) throw new BackupError("Der Dienst wurde währenddessen wieder gestartet.");

    changed = true;
    if (existed && existsSync(back) && !existsSync(`${back}-wal`) && present(`${paths.db}-wal`)) {
      // First the same state as a single file, so that removing -wal cannot
      // cost its changes, even if the power fails right now.
      const single = join(work, "einzeln.db");
      duplicate(back, single);
      renameSync(single, paths.db);
      syncToDisk(folder);
    }
    for (const suffix of leftovers) remove(paths.db + suffix);
    renameSync(next, paths.db);
    if (chosen.env) replaceFile(chosen.env, paths.env, paths.env);
    syncToDisk(folder);

    say("Sicherung eingesetzt, Dienst startet …");
    await startAndCheck(service, waitMs);
    if (readEpoch(paths.db) !== epoch) throw new BackupError("Der Dienst benutzt eine andere Datenbank.");
  } catch (error) {
    say(`Fehler: ${errorText(error)}`);
    if (changed)
      try {
        await goBack();
      } catch (failure) {
        throw new BackupError(
          `Der vorige Stand ließ sich nicht wieder einsetzen (${errorText(failure)}). ` +
            `Er liegt vollständig in ${work} (vorher.db*)${archive ? ` und in ${archive}` : ""}. Bitte nichts löschen.`,
        );
      }
    else {
      rmSync(work, { recursive: true, force: true });
      say("Es wurde nichts verändert. Der Dienst wird wieder gestartet …");
    }
    try {
      await startAndCheck(service, waitMs);
    } catch {
      throw new BackupError(
        "Die Wiederherstellung ist fehlgeschlagen, der vorige Stand ist wieder eingesetzt, " +
          `aber der Dienst antwortet nicht. Protokoll: journalctl -u ${UNIT} -n 50`,
      );
    }
    throw new BackupError("Die Wiederherstellung ist fehlgeschlagen. Der Dienst läuft wieder mit dem vorigen Stand.");
  } finally {
    for (const signal of signals) process.off(signal, ignore);
  }
  // Only now, outside the part that goes back on errors: a problem with tidying
  // up must not undo a restore that worked, least of all with half the files.
  say(`Fertig. Der Dienst läuft mit dem gesicherten Stand (${describe(chosen.counts)}).`);
  say("Die Geräte führen ihren Lesestand beim nächsten Abgleich damit zusammen.");
  if (existed && !archive) say(`Der vorige, nicht gesicherte Stand liegt weiter in ${work}. Bitte nicht löschen.`);
  else
    try {
      rmSync(work, { recursive: true, force: true });
    } catch (error) {
      say(`Der Arbeitsordner ${work} ließ sich nicht entfernen (${errorText(error)}). Er wird nicht mehr gebraucht.`);
    }

  async function goBack() {
    say("Der vorige Stand wird wieder eingesetzt …");
    service.stop();
    if (!(await until(service.stopped, waitMs)))
      throw new BackupError("Der Dienst lässt sich nicht anhalten.");
    // Devices may have written to it already, so it is kept as well.
    if (existsSync(paths.db)) keep(paths.db, join(work, "fehlgeschlagen.db"));
    if (present(`${paths.db}-wal`)) keep(`${paths.db}-wal`, join(work, "fehlgeschlagen.db-wal"));
    if (existsSync(envBefore)) replaceFile(envBefore, paths.env, paths.env);
    if (existed) {
      if (!existsSync(back)) throw new BackupError("Die vorbereitete Datei fehlt.");
      for (const suffix of leftovers) remove(paths.db + suffix);
      renameSync(back, paths.db);
      for (const suffix of ["-wal", "-journal"])
        if (existsSync(back + suffix)) renameSync(back + suffix, paths.db + suffix);
    } else for (const suffix of ["", ...leftovers]) remove(paths.db + suffix);
    syncToDisk(folder);
    say(`Zur Fehlersuche liegen die Dateien beider Stände in ${work}: ${readdirSync(work).sort().join(", ")}`);
  }
}

async function startAndCheck(service: Service, waitMs: number) {
  service.start();
  // Twice, with a pause: a service that keeps crashing also answers at times.
  const twice = async () => {
    if (!(await service.healthy())) return false;
    await pause(1500);
    return service.healthy();
  };
  if (!(await until(twice, waitMs))) throw new BackupError("Der Dienst antwortet nach dem Start nicht richtig.");
}
