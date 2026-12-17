// The wait for the service at the end of scripts/deploy-server.sh. The real
// script runs in a copy of the folder, with stand-ins for every program that
// would build, connect or change a system, and with a simulated clock.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = fs.mkdtempSync(join(tmpdir(), "leseweg-deploy-"));
const at = (...parts) => join(root, ...parts);
const program = (path, lines) => fs.writeFileSync(path, `#!/bin/sh\n${lines}\n`, { mode: 0o755 });
for (const dir of ["scripts", "worker/migrations", "server", "dist", "node_modules/.bin", "bin"])
  fs.mkdirSync(at(dir), { recursive: true });
fs.copyFileSync("scripts/deploy-server.sh", at("scripts/deploy-server.sh"));
fs.chmodSync(at("scripts/deploy-server.sh"), 0o755);
for (const file of fs.readdirSync("server").filter((name) => name.startsWith("leseweg")))
  fs.copyFileSync(join("server", file), at("server", file));
fs.writeFileSync(at("worker/migrations/0001.sql"), "");
fs.writeFileSync(at("dist/index.html"), "");

const now = `now=$(cat "$STATE/clock")`;
program(at("node_modules/.bin/esbuild"), "exit 0");
for (const name of ["npm", "node"]) program(at("bin", name), "exit 0");
program(at("bin/tar"), `case "$1" in -t*|-x*) ;; *) echo paket ;; esac`);
// The last argument is the remote command; it runs here, with the stand-ins.
program(at("bin/ssh"), `for last; do :; done\nexec "$REMOTE_SHELL" -c "$last"`);
// Only answers; nothing is ever run with real rights.
program(at("bin/sudo"), `
echo "$*" >> "$STATE/sudo"
case "$1" in
  systemctl) shift; exec systemctl "$@" ;;
  sh) echo vorhanden ;;
  node) echo "Sicherung erstellt und geprüft" ;;
  journalctl) echo PROTOKOLL; exit "\${JOURNAL_STATUS:-0}" ;;
esac`);
program(at("bin/date"), `cat "$STATE/clock"`);
program(at("bin/sleep"), `${now}; echo $((now + $1)) > "$STATE/clock"`);
// CURL_SECONDS: how long an attempt without an answer takes.
program(at("bin/curl"), `
${now}; started=$(cat "$STATE/started"); echo x >> "$STATE/attempts"
if [ $((now - started)) -ge "$READY_AFTER" ]; then printf '{"ok":true}'; exit 0; fi
echo $((now + CURL_SECONDS)) > "$STATE/clock"; exit 7`);
// Like systemd: three seconds after each crash it starts again and counts,
// on top of what was counted before this update.
program(at("bin/systemctl"), `
case "$*" in
  "restart leseweg") cp "$STATE/clock" "$STATE/started" ;;
  "show --property=NRestarts --value leseweg")
    ${now}; n=$(((now - $(cat "$STATE/started")) / 3))
    [ "$n" -le "$CRASHES" ] || n=$CRASHES
    echo $((7 + n)) ;;
esac`);

let runs = 0;
const deploy = (shell, { readyAfter, crashes = 0, curlSeconds = 0, journal = 0 }) => {
  const state = at(`state-${++runs}`);
  fs.mkdirSync(state);
  fs.writeFileSync(join(state, "clock"), "1000000");
  const run = spawnSync(at("scripts/deploy-server.sh"), ["nutzer@server.test", "-i", "schluessel"], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      PATH: `${at("bin")}:/usr/bin:/bin`, TMPDIR: root, STATE: state, REMOTE_SHELL: shell,
      READY_AFTER: String(readyAfter), CRASHES: String(crashes), CURL_SECONDS: String(curlSeconds),
      JOURNAL_STATUS: String(journal),
    },
  });
  const read = (name) => fs.readFileSync(join(state, name), "utf8").trim();
  return {
    status: run.status, out: run.stdout, err: run.stderr,
    seconds: Number(read("clock")) - Number(read("started")),
    attempts: read("attempts").split("\n").length,
    sudo: read("sudo"),
  };
};
const works = (run) => {
  assert.equal(run.status, 0, run.out + run.err);
  assert.match(run.out, /\{"ok":true\} Leseweg läuft\n$/);
  assert.equal(run.err, "");
  assert.ok(!run.out.includes("PROTOKOLL"));
};
const fails = (run, reason) => {
  assert.equal(run.status, 1, run.out + run.err);
  assert.ok(!run.out.includes("Leseweg läuft"));
  assert.match(run.out, /PROTOKOLL/);
  assert.match(run.err, /^Die neuen Dateien sind schon aufgespielt, aber /);
  assert.match(run.err, reason);
};
const NEVER = 1e9;

try {
  // dash knows nothing beyond POSIX; the server's login shell may be another.
  for (const shell of ["/bin/dash", "/bin/bash"].filter((path) => fs.existsSync(path))) {
    const fast = deploy(shell, { readyAfter: 0 });
    works(fast);
    assert.deepEqual([fast.seconds, fast.attempts], [0, 1], "no waiting if the service is there");
    assert.match(fast.sudo, /tar -xzf \S+paket\.tar\.gz -C \/opt\/leseweg/, "the block ran up to the end");

    const slow = deploy(shell, { readyAfter: 20 });
    works(slow);
    assert.equal(slow.seconds, 20, "done as soon as it answers");
    works(deploy(shell, { readyAfter: 119, curlSeconds: 2 }));
    works(deploy(shell, { readyAfter: 30, crashes: 1 }));

    // The limit is a time, whether an attempt fails at once or takes long.
    const late = deploy(shell, { readyAfter: NEVER, curlSeconds: shell === "/bin/dash" ? 0 : 2 });
    fails(late, /nicht innerhalb von 120 Sekunden geantwortet/);
    assert.ok(late.seconds >= 120 && late.seconds <= 123, `${late.seconds} s`);
    const crash = deploy(shell, { readyAfter: NEVER, crashes: 99 });
    fails(crash, /zweimal abgestürzt/);
    assert.ok(crash.seconds < 15, `${crash.seconds} s`);
    fails(deploy(shell, { readyAfter: NEVER, crashes: 99, journal: 4 }), /abgestürzt/);
  }
  console.log("Deploy script: slow start, time limit and crashes verified");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
