// Command line for backups, installed as /opt/leseweg/backup.mjs.
//
//   backup.mjs taeglich          nightly run, adds a weekly backup when due
//   backup.mjs vor-aufspielen    before an update (scripts/deploy-server.sh)
//   backup.mjs wiederherstellen  as "leseweg-wiederherstellen" on the server
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { BackupError, errorText, KEEP, runBackup, type Reason } from "./backup";
import { listArchives, restore, systemdService } from "./restore";

const HELP = `Aufruf: sudo leseweg-wiederherstellen [Sicherung] [Schalter]

  ohne Angabe        zeigt alle Sicherungen und fragt, welche es sein soll
  Sicherung          Dateiname, vollständiger Pfad oder "neueste"

  --pruefen          prüft die Sicherung nur und verändert nichts
  --mit-schluesseln  ersetzt auch /etc/leseweg.env (Schlüssel für Erinnerungen)
  --ja               bestätigt ohne Rückfrage`;

const { env } = process;
const paths = {
  // The service's own path is a link to this one (DynamicUser).
  db: env.LESEWEG_DB ?? "/var/lib/private/leseweg/leseweg.db",
  env: env.LESEWEG_ENV_FILE ?? "/etc/leseweg.env",
  backups: env.LESEWEG_BACKUPS ?? "/var/backups/leseweg",
};
// The output may disappear together with the SSH connection; the work goes on.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});
const say = (line: string) => console.log(line);

async function ask(question: string) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise<string>((done) => prompt.once("close", () => done("")));
  try {
    return (await Promise.race([prompt.question(question), closed])).trim();
  } finally {
    prompt.close();
  }
}

async function choose(wanted: string | undefined) {
  if (wanted?.includes("/")) return resolve(wanted);
  const all = listArchives(paths.backups);
  if (!wanted) {
    if (!all.length) throw new BackupError(`In ${paths.backups} liegt keine Sicherung.`);
    all.forEach((entry, index) => say(`${String(index + 1).padStart(3)}  ${entry.label}`));
    const answer = await ask("Nummer der Sicherung (leer = abbrechen): ");
    if (!answer) return undefined;
    const entry = /^\d+$/.test(answer) ? all[Number(answer) - 1] : undefined;
    if (!entry) throw new BackupError("Diese Nummer gibt es nicht.");
    return entry.file;
  }
  const found = wanted === "neueste" ? all[0] : all.find((entry) => basename(entry.file) === wanted);
  if (found) return found.file;
  if (existsSync(wanted)) return resolve(wanted);
  throw new BackupError("Diese Sicherung gibt es nicht.");
}

async function main([command, ...args]: string[]) {
  if (command !== "wiederherstellen") {
    if (!Object.hasOwn(KEEP, command ?? "") || args.length)
      throw new BackupError(`Aufruf: backup.mjs ${[...Object.keys(KEEP), "wiederherstellen"].join(" | ")}`);
    await runBackup(paths, command as Reason, say);
    return;
  }
  const switches = args.filter((arg) => arg.startsWith("-"));
  const names = args.filter((arg) => !arg.startsWith("-"));
  if (switches.includes("--hilfe") || switches.includes("--help")) return say(HELP);
  const unknown = switches.find((arg) => !["--pruefen", "--mit-schluesseln", "--ja"].includes(arg));
  if (unknown || names.length > 1) throw new BackupError(`${unknown ?? "Mehr als eine Sicherung"}: nicht verstanden.\n\n${HELP}`);
  const archive = await choose(names[0]);
  if (!archive) return say("Abgebrochen. Es wurde nichts verändert.");
  await restore({
    paths,
    archive,
    keys: switches.includes("--mit-schluesseln"),
    checkOnly: switches.includes("--pruefen"),
    confirm: async () =>
      switches.includes("--ja") || (await ask('Zum Wiederherstellen "ja" eingeben: ')).toLowerCase() === "ja",
    service: systemdService(env.LESEWEG_SYSTEMCTL ?? "systemctl", env.LESEWEG_URL ?? "http://127.0.0.1:8787"),
    say,
    waitMs: Number(env.LESEWEG_WAIT_MS ?? 120_000),
  });
}

try {
  if (process.getuid?.() !== 0 && !env.LESEWEG_DB) throw new BackupError("Bitte mit sudo aufrufen.");
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`Fehler: ${errorText(error)}`);
  process.exitCode = 1;
}
