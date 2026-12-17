// Web app sync against the real service: several devices, one account.
import assert from "node:assert/strict";
import { build } from "esbuild";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
await build({
  entryPoints: ["server/index.ts", "lib/sync.ts", "lib/sync-merge.ts", "lib/service.ts", "lib/actions.ts", "lib/local-storage.ts", "lib/planner.ts", "lib/adaptive.ts"],
  outdir: ".test-runtime/sync",
  outExtension: { ".js": ".mjs" },
  entryNames: "[dir]/[name]",
  splitting: true,
  bundle: true,
  platform: "node",
  format: "esm",
  define: { "import.meta.env": "undefined" },
});
const load = (name) => import(`../.test-runtime/sync/${name}.mjs`);
const { createService, openDatabase } = await load("server/index");
const { DeviceSync } = await load("lib/sync");
const { decodeDocument, encodeDocument, mergeStates, isValidState } = await load("lib/sync-merge");
const { ServiceError, parseCode, parseRecoveryCode } = await load("lib/service");
const { applyAction } = await load("lib/actions");
const { today, bible52Units } = await load("lib/planner");
const { prepareState } = await load("lib/adaptive");

const db = openDatabase(":memory:", "worker/migrations");
const serve = (db) => createService({ db, origins: ["https://leseweg.pages.dev"] }).handle;
let service = serve(db);
const uuid = () => crypto.randomUUID();
const start = today("Europe/Berlin");
let online = true;

class Device {
  constructor(name) {
    this.name = name;
    this.record = { state: null, changedAt: 0, meta: null };
    this.applied = 0;
    this.before = null;
    this.request = async (method, path, token, body) => {
      if (this.before) await this.before(method, path);
      if (!online) throw new ServiceError("offline");
      const response = await service(
        new Request("https://service.example" + path, {
          method,
          headers: { Authorization: "Bearer " + token, Origin: "https://leseweg.pages.dev", ...(body ? { "Content-Type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        }),
        name,
      );
      const data = await response.json();
      if (this.after) await this.after(method, path);
      if (!response.ok) throw new ServiceError(data.error, data);
      return data;
    };
    this.sync = new DeviceSync(
      () => this.applied++,
      this.request,
      async (update) => {
        const next = update(structuredClone(this.record));
        if (next) this.record = structuredClone({ ...this.record, ...next });
        return structuredClone(this.record);
      },
    );
  }
  act(op) {
    const state = applyAction(this.record.state, { ...op, planId: this.record.state?.id ?? null, opId: uuid() });
    this.record = { ...this.record, state, changedAt: Math.max(Date.now(), this.record.changedAt + 1) };
    return state;
  }
  plan(config = {}) {
    return this.act({ action: "create", lang: "de", previouslyRead: [], config: { amount: 90, unit: "days", start, time: "07:30", timezone: "Europe/Berlin", scope: "nt", ...config } });
  }
  read(chapter) {
    return this.act({ action: "chapter", chapter, done: true });
  }
  get done() {
    return Object.keys(this.record.state?.done ?? {}).map(Number).sort((a, b) => a - b);
  }
}
const device = async (name) => {
  const d = new Device(name);
  await d.sync.open();
  return d;
};

// First device creates the account, the second one joins with a code.
const phone = await device("iPhone");
phone.plan();
const unit = phone.record.state.adaptive.days[0];
const later = phone.record.state.adaptive.days.slice(1).flat();
phone.read(unit[0]);
const recovery = await phone.sync.createAccount("Tobias", "iPhone");
assert.match(recovery, /^\w{4}(-\w{4}){5}$/);
assert.equal(phone.sync.view.error, "");
assert.equal(phone.record.meta.clean, phone.record.changedAt);
const tablet = await device("iPad");
const { code } = await phone.sync.pairingCode();
assert.equal(await tablet.sync.join({ code: parseCode(`Code: ${code.toLowerCase()}`) }, "iPad"), "done");
assert.deepEqual(tablet.done, [unit[0]]);
assert.equal(tablet.applied, 1);
assert.deepEqual((await phone.sync.devices()).map((d) => [d.name, d.me]), [["iPhone", true], ["iPad", false]]);
// The code works once.
const other = await device("Android");
assert.equal(await other.sync.join({ code }, "Android"), null);
assert.equal(other.sync.view.error, "invalid_code");
assert.equal(other.sync.view.account, null);

// One device reads, the other sees it; unticking travels too.
phone.read(unit[1]);
await phone.sync.syncNow();
await tablet.sync.syncNow();
assert.deepEqual(tablet.done, [unit[0], unit[1]].sort((a, b) => a - b));
tablet.act({ action: "chapter", chapter: unit[1], done: false });
await tablet.sync.syncNow();
await phone.sync.syncNow();
assert.deepEqual(phone.done, [unit[0]]);

// Both read offline: nothing is lost, and both end with the same plan.
online = false;
phone.act({ action: "timer", mode: "start", day: 0 });
phone.act({ action: "timer", mode: "pause", day: 0 });
phone.read(later[0]);
tablet.read(later[1]);
assert.equal(await phone.sync.syncNow(), false);
assert.equal(phone.sync.view.error, "offline");
assert.ok(phone.sync.view.account, "offline never signs out");
online = true;
for (const d of [phone, tablet, phone, tablet]) assert.equal(await d.sync.syncNow(), true);
for (const d of [phone, tablet]) {
  for (const id of [unit[0], later[0], later[1]]) assert.ok(d.done.includes(id));
  assert.ok(isValidState(d.record.state));
}
assert.deepEqual(phone.record.state, tablet.record.state);
const settled = phone.record.meta.revision;
for (const d of [phone, tablet, phone, tablet]) await d.sync.syncNow();
assert.equal(phone.record.meta.revision, settled, "no endless uploads");

// A chapter ticked while an upload or download is under way is not overwritten.
phone.read(later[2]);
let once = true;
phone.after = async (method) => {
  if (method === "PUT" && once) {
    once = false;
    phone.read(later[3]);
  }
};
tablet.read(later[4]);
await tablet.sync.syncNow();
let early = true;
phone.before = async (method) => {
  if (method === "GET" && early) {
    early = false;
    phone.read(later[5]);
  }
};
await phone.sync.syncNow();
phone.after = phone.before = null;
await tablet.sync.syncNow();
for (const id of later.slice(0, 6)) {
  assert.ok(phone.done.includes(id), `phone ${id}`);
  assert.ok(tablet.done.includes(id), `tablet ${id}`);
}
// Two devices write at the same moment.
phone.read(later[6]);
tablet.read(later[7]);
await Promise.all([phone.sync.syncNow(), tablet.sync.syncNow()]);
await Promise.all([phone.sync.syncNow(), tablet.sync.syncNow()]);
await phone.sync.syncNow();
for (const d of [phone, tablet]) for (const id of [later[6], later[7]]) assert.ok(d.done.includes(id));

// An open measurement survives in both orders; a finished unit stays closed.
{
  const open = structuredClone(phone.record.state);
  open.pace = { samples: [], draft: { day: 0, before: [], secondsBefore: 0 } };
  const other = { ...structuredClone(open), pace: { samples: [], draft: null } };
  assert.deepEqual(mergeStates(open, other, 1).pace.draft, open.pace.draft);
  assert.deepEqual(mergeStates(other, open, 1).pace.draft, open.pace.draft);
  other.adaptive.finished = [0];
  assert.equal(mergeStates(other, open, 1).pace.draft, null);
}
// Both completed the same unit with the timer: one pace sample per chapter.
const complete = (d) => {
  const day = d.record.state.adaptive.finished.includes(0) ? 1 : 0;
  d.record.state.timer = { day, startedAt: Date.now() - 600000 };
  const open = prepareState(d.record.state).adaptive.days[day].filter((id) => !d.record.state.done[id]);
  for (const id of open) d.read(id);
  d.act({ action: "complete", day, paceChoice: "confirmed" });
};
online = false;
complete(phone);
tablet.read(later[12]);
complete(tablet);
online = true;
for (const d of [phone, tablet, phone]) assert.equal(await d.sync.syncNow(), true);
assert.ok(phone.done.includes(later[12]), "overlapping measurements keep all chapters");
assert.ok(isValidState(phone.record.state));
assert.ok(phone.record.state.pace.samples.length >= 1);

// A device with another plan is asked; both answers work.
const android = await device("Android");
android.plan({ amount: 30 });
android.read(android.record.state.adaptive.days[0][0]);
const androidPlan = android.record.state.id;
const second = (await phone.sync.pairingCode()).code;
const choice = await android.sync.join({ code: second }, "Android");
assert.deepEqual(choice, { account: phone.done.length, device: 1 });
assert.equal(android.sync.view.account, null, "nothing is linked before the answer");
assert.equal(android.record.state.id, androidPlan);
await android.sync.choosePlan(true);
assert.deepEqual(android.record.state, phone.record.state);
const laptop = await device("Mac");
laptop.plan({ amount: 45 });
const laptopPlan = laptop.record.state.id;
assert.ok((await laptop.sync.join({ recoveryCode: parseRecoveryCode(recovery) }, "Mac")).account);
await laptop.sync.choosePlan(false);
await phone.sync.syncNow();
assert.equal(phone.record.state.id, laptopPlan);
// Closing the question leaves the device alone and the account untouched.
const guest = await device("Gast");
guest.plan();
const guestPlan = guest.record.state.id;
await guest.sync.join({ code: (await phone.sync.pairingCode()).code }, "Gast");
await guest.sync.cancelJoin();
assert.equal(guest.sync.view.account, null);
assert.equal(guest.record.state.id, guestPlan);
assert.equal((await phone.sync.devices()).length, 4);

// Group access is shared by the devices of an account.
const access = { token: "a".repeat(43), name: "Tobias" };
await phone.sync.saveGroupAccess(access);
await phone.sync.syncNow();
await tablet.sync.syncNow();
assert.deepEqual(await tablet.sync.groupAccess(), access);
assert.equal(tablet.applied > 0, true);
// Notes of the native app survive a round trip through the web app.
const note = { id: "n1", day: 0, date: start, passage: "Mt 1", text: "Grüße", createdAt: 1, updatedAt: 2 };
tablet.record.meta.notes = [note];
tablet.read(tablet.record.state.adaptive.days[0][0]);
await tablet.sync.syncNow();
await phone.sync.syncNow();
assert.deepEqual(phone.record.meta.notes, [note]);
phone.read(phone.record.state.adaptive.days[1][0]);
await phone.sync.syncNow();
await tablet.sync.syncNow();
assert.deepEqual(tablet.record.meta.notes, [note]);

// Data of a newer app version is neither applied nor overwritten.
const row = db.prepare("SELECT id, data, revision FROM sync_accounts").get();
const future = JSON.parse(row.data);
future.state.config.order = "something-new";
db.prepare("UPDATE sync_accounts SET data = ?, revision = revision + 1 WHERE id = ?").run(JSON.stringify(future), row.id);
const kept = structuredClone(phone.record.state);
phone.read(phone.record.state.adaptive.days[2][0]);
assert.equal(await phone.sync.syncNow(), false);
assert.equal(phone.sync.view.error, "update");
assert.equal(phone.done.length, Object.keys(kept.done).length + 1);
assert.equal(db.prepare("SELECT data FROM sync_accounts").get().data, JSON.stringify(future));
db.prepare("UPDATE sync_accounts SET data = ?, revision = revision + 1 WHERE id = ?").run(row.data, row.id);
assert.equal(await phone.sync.syncNow(), true);

// Reinstalled on the same phone: one entry, and the old installation knows why.
{
  const old = await device("alt");
  old.plan();
  old.read(old.record.state.adaptive.days[0][0]);
  await old.sync.createAccount("Liste", "iPhone");
  const reinstalled = await device("neu");
  assert.equal(await reinstalled.sync.join({ code: (await old.sync.pairingCode()).code }, "iPhone"), "done");
  assert.deepEqual(reinstalled.record.state, old.record.state);
  assert.deepEqual((await reinstalled.sync.devices()).map((d) => [d.name, d.me]), [["iPhone", true]]);
  assert.equal(await old.sync.syncNow(), false);
  assert.equal(old.sync.view.removed, true);
  assert.ok(old.record.state, "the reading stays on the old installation");
  // A second phone under its own name stays next to the first.
  assert.equal(await old.sync.join({ code: (await reinstalled.sync.pairingCode()).code }, "iPhone Arbeit"), "done");
  assert.equal(old.sync.view.removed, false);
  assert.equal((await old.sync.devices()).length, 2);
  await old.sync.deleteAccount();
  assert.equal(old.sync.view.removed, false, "leaving on purpose is not being removed");
}
// Removed elsewhere: signed out, the reading stays.
const mine = (await phone.sync.devices()).find((d) => d.name === "iPad");
await phone.sync.removeDevice(mine.id);
const before = structuredClone(tablet.record.state);
assert.equal(await tablet.sync.syncNow(), false);
assert.equal(tablet.sync.view.account, null);
assert.deepEqual(tablet.record.state, before);
// The answer to "create account" got lost: trying again still works.
const lost = await device("Verbindung weg");
lost.plan();
lost.after = async (method, path) => {
  if (path === "/sync/account") throw new ServiceError("offline");
};
assert.equal(await lost.sync.createAccount("X", "Y"), null);
lost.after = null;
assert.match(await lost.sync.createAccount("X", "Y"), /^\w{4}-/);
assert.ok(lost.sync.view.account);
await lost.sync.deleteAccount();
assert.equal(lost.sync.view.account, null);
assert.ok(lost.record.state);

// Bible 52: fixed units stay valid after a merge.
const base = applyAction(null, { action: "create", lang: "de", previouslyRead: [], planId: null, opId: uuid(), config: { template: "bible52", amount: 52, unit: "weeks", start, time: "07:30", timezone: "Europe/Berlin" } });
const [a, b] = bible52Units[0].chapters.map((c) => c.id);
const ticked = (chapter) => applyAction(base, { action: "chapter", chapter, done: true, planId: base.id, opId: uuid() });
const both = mergeStates(ticked(b), ticked(a), Date.now());
assert.equal(Object.keys(both.done).length, 2);
assert.ok(isValidState(both));

// An older backup of the server is restored: no device may lose its reading.
// The home server also raises all revisions then; devices must not depend on it.
for (const raised of [true, false]) {
  const dir = await mkdtemp(join(tmpdir(), "leseweg-restore-"));
  const main = service;
  let files = 0;
  const newFile = () => join(dir, `${files++}.db`);
  const newEpoch = (copy) => {
    copy.exec("CREATE TABLE IF NOT EXISTS server_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const epoch = randomBytes(16).toString("hex");
    copy.prepare("INSERT OR REPLACE INTO server_state VALUES ('epoch', ?)").run(epoch);
    if (!raised) copy.prepare("INSERT OR REPLACE INTO server_state VALUES ('revisions', ?)").run(`${epoch} 0`);
  };
  /** A server of its own, with several devices of one account in one plan. */
  const world = async (...names) => {
    let live = openDatabase(newFile(), "worker/migrations");
    service = serve(live);
    const devices = [];
    for (const name of names) {
      const d = await device(name);
      if (!devices.length) {
        d.plan();
        assert.ok(await d.sync.createAccount("Tobias", name));
      } else assert.equal(await d.sync.join({ code: (await devices[0].sync.pairingCode()).code }, name), "done");
      devices.push(d);
    }
    const unread = devices[0].record.state.adaptive.days.flat();
    const row = () => live.prepare("SELECT revision, data FROM sync_accounts").get();
    return {
      devices,
      unread,
      row,
      stored: () => decodeDocument(row().data).state,
      backup() {
        const file = newFile();
        live.exec(`VACUUM INTO '${file}'`);
        return file;
      },
      /** Same steps as the restore script: put the copy in place, new epoch. */
      async restore(backup, change = newEpoch) {
        live.close();
        const file = newFile();
        await copyFile(backup, file);
        const copy = new DatabaseSync(file);
        change(copy);
        copy.close();
        live = openDatabase(file, "worker/migrations");
        service = serve(live);
      },
      close: () => live.close(),
    };
  };
  const sync = async (...devices) => {
    for (const d of devices) assert.equal(await d.sync.syncNow(), true, `${d.name}: ${d.sync.view.error}`);
  };
  const sorted = (ids) => [...ids].sort((a, b) => a - b);
  const untick = (d, chapter) => d.act({ action: "chapter", chapter, done: false });
  /** Corrected reading time: the former measurement must not come back. */
  const measure = (d, minutes) => d.act({ action: "correct", day: 0, minutes });
  const seconds = (d) => d.record.state.logs.reduce((n, l) => n + l.seconds, 0);
  const failures = [];
  const scenario = async (name, run) => {
    try {
      await run();
    } catch (error) {
      failures.push(`${name}: ${error.message.split("\n").slice(0, 3).join(" ")}`);
    }
  };

  await scenario("two devices with 4 chapters, backup with 1", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    for (const id of w.unread.slice(1, 4)) {
      phone.read(id);
      await sync(phone, tablet);
    }
    const before = structuredClone(phone.record.state);
    await w.restore(backup);
    await sync(phone, tablet, phone);
    for (const d of w.devices) assert.deepEqual(d.record.state, before);
    assert.deepEqual(w.stored(), before);
    const { revision } = w.row();
    await sync(phone, tablet, phone, tablet);
    assert.equal(w.row().revision, revision, "no endless uploads");
    // From now on everything is as usual, removing a tick included.
    untick(tablet, w.unread[3]);
    await sync(tablet, phone);
    assert.deepEqual(phone.done, sorted(w.unread.slice(0, 3)));
    w.close();
  });

  for (const ahead of [0, 1])
    await scenario(`revision after the restore ${ahead ? "higher than" : "equal to"} the known one`, async () => {
      const w = await world("iPhone", "iPad", "Mac");
      const [phone, tablet, mac] = w.devices;
      phone.read(w.unread[0]);
      await sync(phone, tablet, mac);
      const backup = w.backup();
      for (const id of w.unread.slice(1, 4)) {
        phone.read(id);
        await sync(phone);
      }
      await sync(tablet);
      await w.restore(backup);
      // The Mac has not seen those chapters and uploads others meanwhile.
      const others = w.unread.slice(4, 7 + ahead);
      for (const id of others) {
        mac.read(id);
        await sync(mac);
      }
      if (raised) assert.ok(w.row().revision > 1e12);
      else assert.equal(w.row().revision, phone.record.meta.revision + ahead);
      await sync(phone, tablet, mac);
      for (const d of w.devices) assert.deepEqual(d.done, sorted([...w.unread.slice(0, 4), ...others]), d.name);
      assert.equal(Object.keys(w.stored().done).length, 7 + ahead);
      w.close();
    });

  await scenario("unsent changes; corrections and removed ticks stay as they are", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    phone.read(w.unread[1]);
    measure(phone, 60);
    await sync(phone, tablet);
    const backup = w.backup();
    untick(phone, w.unread[1]);
    measure(phone, 10);
    await sync(phone, tablet);
    phone.read(w.unread[2]);
    const before = structuredClone(phone.record.state);
    await w.restore(backup);
    await sync(phone, tablet);
    for (const d of w.devices) {
      assert.deepEqual(d.record.state, before, d.name);
      assert.equal(seconds(d), 600);
    }
    w.close();
  });

  await scenario("both devices have unsent changes", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    phone.read(w.unread[1]);
    await sync(phone, tablet);
    phone.read(w.unread[2]);
    tablet.read(w.unread[3]);
    await w.restore(backup);
    await sync(phone, tablet, phone);
    for (const d of w.devices) assert.deepEqual(d.done, sorted(w.unread.slice(0, 4)), d.name);
    w.close();
  });

  await scenario("a device that was offline for a long time", async () => {
    const w = await world("iPhone", "iPad", "Mac");
    const [phone, tablet, mac] = w.devices;
    phone.read(w.unread[0]);
    phone.read(w.unread[1]);
    measure(phone, 60);
    await sync(phone, tablet, mac);
    untick(phone, w.unread[1]);
    measure(phone, 10);
    await sync(phone);
    const backup = w.backup();
    const saved = structuredClone(phone.record.state);
    phone.read(w.unread[2]);
    await sync(phone);
    const latest = structuredClone(phone.record.state);
    await w.restore(backup);
    // The backup is newer than this device: taken over like any newer version.
    await sync(tablet);
    assert.deepEqual(tablet.record.state, saved);
    await sync(phone);
    assert.deepEqual(phone.record.state, latest);
    // This one returns after the others have repaired the server.
    await sync(mac, tablet);
    assert.deepEqual(mac.record.state, latest);
    assert.deepEqual(tablet.record.state, latest);
    w.close();
  });

  for (const first of ["the device with the new plan", "a device still on the old plan"])
    await scenario(`new plan after the backup, first online: ${first}`, async () => {
      const w = await world("iPhone", "iPad");
      const [phone, tablet] = w.devices;
      phone.read(w.unread[0]);
      await sync(phone, tablet);
      const backup = w.backup();
      phone.plan({ amount: 30 });
      const fresh = phone.record.state.adaptive.days.flat();
      phone.read(fresh[0]);
      await sync(phone);
      phone.read(fresh[1]);
      await sync(phone);
      const before = structuredClone(phone.record.state);
      await w.restore(backup);
      if (first.startsWith("a device")) {
        tablet.read(w.unread[1]);
        await sync(tablet);
      }
      await sync(phone, tablet);
      for (const d of w.devices) assert.deepEqual(d.record.state, before, d.name);
      w.close();
    });

  await scenario("new plan of a device that had not stored an epoch", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    phone.read(w.unread[1]);
    await sync(phone, tablet);
    phone.plan({ amount: 30 });
    await sync(phone);
    phone.read(phone.record.state.adaptive.days[0][0]);
    await sync(phone);
    const before = structuredClone(phone.record.state);
    delete phone.record.meta.epoch;
    delete phone.record.meta.builtOn;
    await w.restore(backup);
    await sync(phone, tablet);
    for (const d of w.devices) assert.deepEqual(d.record.state, before, d.name);
    w.close();
  });

  await scenario("a new plan made on the restored state is a choice and wins", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    phone.read(w.unread[1]);
    await sync(phone);
    await w.restore(backup);
    tablet.plan({ amount: 45 });
    await sync(tablet, phone);
    assert.deepEqual(phone.record.state, tablet.record.state);
    w.close();
  });

  await scenario("restored between download and upload", async () => {
    const w = await world("iPhone", "iPad", "Mac");
    const [phone, tablet, mac] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet, mac);
    const backup = w.backup();
    phone.read(w.unread[1]);
    await sync(phone);
    phone.read(w.unread[2]);
    let once = true;
    // In this process all devices would share one lock and wait for each other.
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
    phone.before = async (method) => {
      if (method !== "PUT" || !once) return;
      once = false;
      await w.restore(backup);
      mac.read(w.unread[3]);
      await sync(mac);
      if (!raised) assert.equal(w.row().revision, phone.record.meta.revision, "the number alone looks right");
    };
    await sync(phone, tablet, mac).finally(() => delete navigator.locks);
    assert.equal(once, false);
    for (const d of w.devices) assert.deepEqual(d.done, sorted(w.unread.slice(0, 4)), d.name);
    w.close();
  });

  await scenario("connection lost right after noticing the restore", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    phone.read(w.unread[1]);
    await sync(phone, tablet);
    await w.restore(backup);
    phone.before = (method) => {
      if (method === "PUT") throw new ServiceError("offline");
    };
    assert.equal(await phone.sync.syncNow(), false);
    phone.before = null;
    await sync(phone, tablet);
    for (const d of w.devices) assert.deepEqual(d.done, sorted(w.unread.slice(0, 2)), d.name);
    assert.equal(Object.keys(w.stored().done).length, 2);
    w.close();
  });

  await scenario("restored twice", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const first = w.backup();
    phone.read(w.unread[1]);
    await sync(phone, tablet);
    await w.restore(first);
    await sync(phone);
    phone.read(w.unread[2]);
    await sync(phone);
    const second = w.backup();
    untick(phone, w.unread[2]);
    await sync(phone);
    await w.restore(second);
    await sync(tablet, phone, tablet);
    for (const d of w.devices) assert.deepEqual(d.done, sorted(w.unread.slice(0, 2)), d.name);
    w.close();
  });

  await scenario("backup from before the first upload", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    await w.restore(w.backup(), (copy) => {
      newEpoch(copy);
      copy.exec("UPDATE sync_accounts SET data = NULL, revision = 0");
    });
    await sync(tablet, phone);
    for (const d of w.devices) assert.deepEqual(d.done, [w.unread[0]], d.name);
    assert.deepEqual(w.stored(), phone.record.state);
    w.close();
  });

  await scenario("a device that has not stored an epoch yet", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    const forget = (d) => {
      delete d.record.meta.epoch;
      delete d.record.meta.builtOn;
    };
    phone.read(w.unread[0]);
    phone.read(w.unread[1]);
    await sync(phone, tablet);
    const backup = w.backup();
    // The first epoch is only remembered: a removed tick still arrives.
    forget(tablet);
    untick(phone, w.unread[1]);
    await sync(phone, tablet);
    assert.deepEqual(tablet.done, [w.unread[0]]);
    assert.match(tablet.record.meta.epoch, /^[0-9a-f]{32}$/);
    phone.read(w.unread[2]);
    await sync(phone, tablet);
    // A smaller revision is enough to notice the restore.
    forget(tablet);
    await w.restore(backup);
    await sync(tablet, phone);
    for (const d of w.devices) for (const id of [w.unread[0], w.unread[2]]) assert.ok(d.done.includes(id), d.name);
    w.close();
  });

  await scenario("a version of an older app carries no origin: nothing read is lost", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    phone.read(w.unread[1]);
    await sync(phone);
    await w.restore(backup);
    // What an app before this change uploads: no epoch, no origin. It has
    // fetched the current revision, for example because it was just linked.
    const { builtOn, ...plain } = JSON.parse(w.row().data);
    plain.state.done[w.unread[2]] = start;
    plain.changedAt++;
    const old = await service(
      new Request("https://service.example/sync", {
        method: "PUT",
        headers: { Authorization: "Bearer " + tablet.record.meta.token, "Content-Type": "application/json" },
        body: JSON.stringify({ baseRevision: w.row().revision, data: JSON.stringify(plain) }),
      }),
      "alt",
    );
    assert.equal(old.status, 200);
    await sync(phone, tablet);
    for (const d of w.devices) assert.deepEqual(d.done, sorted(w.unread.slice(0, 3)), d.name);
    w.close();
  });

  await scenario("a server that knows no epoch", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    /** The service before this change: no epoch in answers, parameter unknown. */
    const old = () => {
      const current = service;
      service = async (request, ip) => {
        const url = new URL(request.url);
        url.searchParams.delete("epoch");
        const response = await current(new Request(url, request), ip);
        const { epoch, ...data } = await response.json();
        return Response.json(data, { status: response.status });
      };
    };
    old();
    for (const d of w.devices) {
      delete d.record.meta.epoch;
      delete d.record.meta.builtOn;
    }
    phone.read(w.unread[0]);
    phone.read(w.unread[1]);
    await sync(phone, tablet);
    const backup = w.backup();
    untick(phone, w.unread[1]);
    await sync(phone, tablet);
    assert.deepEqual(tablet.done, [w.unread[0]]);
    assert.equal(tablet.record.meta.epoch, undefined);
    phone.read(w.unread[2]);
    await sync(phone, tablet);
    await w.restore(backup, () => {});
    old();
    await sync(phone, tablet);
    for (const d of w.devices) for (const id of [w.unread[0], w.unread[2]]) assert.ok(d.done.includes(id), d.name);
    w.close();
  });

  await scenario("normal operation: the newer version still replaces the older one", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    phone.read(w.unread[1]);
    measure(phone, 60);
    await sync(phone, tablet);
    untick(phone, w.unread[1]);
    measure(phone, 10);
    await sync(phone, tablet);
    assert.deepEqual(tablet.record.state, phone.record.state);
    assert.equal(seconds(tablet), 600);
    phone.plan({ amount: 30 });
    await sync(phone, tablet);
    assert.deepEqual(tablet.record.state, phone.record.state);
    assert.deepEqual(tablet.done, []);
    w.close();
  });

  // Phones freeze or end the app at any moment. A fresh start on the same
  // database has to finish what was begun, wherever it stopped.
  {
    const { syncTransaction } = await load("lib/local-storage");
    /** An installed app; [stopAt] ends it at that step, without any answer. */
    const launch = (d, stopAt = Infinity) => {
      let step = 0;
      let stopped;
      const ended = new Promise((done) => (stopped = done));
      const here = () => {
        if (step++ < stopAt) return;
        stopped();
        return new Promise(() => {});
      };
      const app = new DeviceSync(
        () => {},
        async (...request) => {
          await here();
          const answer = await d.request(...request);
          await here(); // The server has done it, the app never learns of it.
          return answer;
        },
        async (update) => {
          await here();
          globalThis.indexedDB = d.storage;
          const result = await syncTransaction(update);
          await here();
          return result;
        },
      );
      return { run: () => Promise.race([app.open().then(() => app.syncNow()), ended.then(() => "ended")]) };
    };
    const onPhone = async (d) => {
      const storage = new IDBFactory();
      globalThis.indexedDB = storage;
      await syncTransaction(() => structuredClone(d.record));
      return { storage, request: d.request, async read() {
        globalThis.indexedDB = storage;
        return structuredClone(await syncTransaction(() => null));
      } };
    };
    for (const unsent of [false, true])
      await scenario(`app ended at any step, ${unsent ? "with" : "without"} unsent changes`, async () => {
        let steps = 0;
        for (let finished = false; !finished; steps++) {
          const w = await world("iPhone", "iPad");
          const [phone, tablet] = w.devices;
          phone.read(w.unread[0]);
          phone.read(w.unread[1]);
          measure(phone, 60);
          await sync(phone, tablet);
          const backup = w.backup();
          untick(phone, w.unread[1]);
          measure(phone, 10);
          phone.read(w.unread[2]);
          await sync(phone, tablet);
          if (unsent) phone.read(w.unread[3]);
          const before = structuredClone(phone.record.state);
          await w.restore(backup);
          const installed = await onPhone(phone);
          Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
          try {
            finished = (await launch(installed, steps).run()) !== "ended";
            const stored = await installed.read();
            assert.deepEqual(stored.state, before, `reading after step ${steps}`);
            assert.equal(await launch(installed).run(), true);
            assert.deepEqual((await installed.read()).state, before, `restart after step ${steps}`);
            assert.deepEqual(w.stored(), before, `server after step ${steps}`);
            await sync(tablet);
            assert.deepEqual(tablet.record.state, before);
          } finally {
            delete navigator.locks;
          }
          w.close();
        }
        assert.ok(steps > 15, `${steps} steps`);
      });

    await scenario("two windows without navigator.locks", async () => {
      const w = await world("iPhone", "iPad");
      const [phone, tablet] = w.devices;
      phone.read(w.unread[0]);
      phone.read(w.unread[1]);
      await sync(phone, tablet);
      const backup = w.backup();
      untick(phone, w.unread[1]);
      phone.read(w.unread[2]);
      await sync(phone, tablet);
      const before = structuredClone(phone.record.state);
      await w.restore(backup);
      const installed = await onPhone(phone);
      Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
      try {
        await Promise.all([launch(installed).run(), launch(installed).run()]);
        assert.equal(await launch(installed).run(), true);
      } finally {
        delete navigator.locks;
      }
      assert.deepEqual((await installed.read()).state, before);
      assert.deepEqual(w.stored(), before);
      w.close();
    });
  }

  await scenario("ended before uploading, then another device goes on in the old plan", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    phone.plan({ amount: 30 });
    phone.read(phone.record.state.adaptive.days[0][0]);
    await sync(phone);
    const before = structuredClone(phone.record.state);
    await w.restore(backup);
    phone.before = (method) => {
      if (method === "PUT") throw new ServiceError("offline");
    };
    assert.equal(await phone.sync.syncNow(), false);
    phone.before = null;
    tablet.read(w.unread[1]);
    tablet.record.changedAt += 60000;
    await sync(tablet, phone, tablet);
    for (const d of w.devices) assert.deepEqual(d.record.state, before, d.name);
    w.close();
  });

  await scenario("empty backup: ended before uploading, then another device is first", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    phone.read(w.unread[1]);
    await sync(phone);
    await w.restore(w.backup(), (copy) => {
      newEpoch(copy);
      copy.exec("UPDATE sync_accounts SET data = NULL, revision = 0");
    });
    phone.before = (method) => {
      if (method === "PUT") throw new ServiceError("offline");
    };
    assert.equal(await phone.sync.syncNow(), false);
    phone.before = null;
    await sync(tablet, phone, tablet);
    for (const d of w.devices) assert.deepEqual(d.done, sorted(w.unread.slice(0, 2)), d.name);
    w.close();
  });

  await scenario("the phone loses its last writes after the upload", async () => {
    const w = await world("iPhone", "iPad");
    const [phone, tablet] = w.devices;
    phone.read(w.unread[0]);
    await sync(phone, tablet);
    const backup = w.backup();
    phone.read(w.unread[1]);
    await sync(phone);
    const record = structuredClone(phone.record);
    await w.restore(backup);
    await sync(phone);
    phone.record = structuredClone(record);
    await sync(phone, tablet);
    for (const d of w.devices) assert.deepEqual(d.record.state, record.state, d.name);
    w.close();
  });

  if (raised)
    await scenario("an older app on one device, the new one on the other", async () => {
      const w = await world("iPhone", "iPad");
      const [phone, tablet] = w.devices;
      phone.read(w.unread[0]);
      await sync(phone, tablet);
      const backup = w.backup();
      tablet.read(w.unread[1]);
      await sync(tablet);
      tablet.read(w.unread[2]);
      await sync(tablet);
      const known = tablet.record.meta.revision;
      await w.restore(backup);
      await sync(phone);
      for (const id of w.unread.slice(3, 5)) {
        phone.read(id);
        await sync(phone);
      }
      // The requests of an app before this change, from before the restore. It
      // shows "update the app", keeps its reading and cannot replace anything.
      const token = tablet.record.meta.token;
      const server = w.row();
      const put = { baseRevision: known, data: encodeDocument({ state: tablet.record.state, notes: [], changedAt: 1 }) };
      await assert.rejects(tablet.request("PUT", "/sync", token, put), { code: "conflict" });
      for (let i = 0; i < 2; i++)
        await assert.rejects(tablet.request("GET", `/sync?since=${known}`, token), { code: "update" });
      assert.deepEqual(w.row(), server);
      // After its update it has no epoch, but still joins in without loss,
      // also if the first answer never arrives.
      delete tablet.record.meta.epoch;
      delete tablet.record.meta.builtOn;
      delete tablet.record.meta.plans;
      tablet.after = () => {
        tablet.after = null;
        throw new ServiceError("offline");
      };
      assert.equal(await tablet.sync.syncNow(), false);
      await sync(tablet, phone);
      for (const d of w.devices) assert.deepEqual(d.done, sorted(w.unread.slice(0, 5)), d.name);
      // Linked after the restore, an older app works as before.
      const answer = await tablet.request("GET", "/sync", token);
      assert.equal("data" in (await tablet.request("GET", `/sync?since=${answer.revision}`, token)), false);
      assert.equal((await tablet.request("PUT", "/sync", token, { baseRevision: answer.revision, data: answer.data })).revision, answer.revision + 1);
      w.close();
    });

  service = main;
  await rm(dir, { recursive: true, force: true });
  assert.deepEqual(failures, [], `restoring a backup, revisions ${raised ? "raised" : "as in the backup"}`);
}

// Documents survive encoding; damaged ones are refused.
const doc = { state: phone.record.state, notes: [note], changedAt: 5, groups: access, previousSeconds: 60 };
assert.deepEqual(decodeDocument(encodeDocument(doc)), doc);
const origin = { ...doc, builtOn: { ["a".repeat(32)]: 3 } };
assert.deepEqual(decodeDocument(encodeDocument(origin)), origin);
for (const builtOn of [{}, [], "x", { a: 1 }, { ["a".repeat(32)]: "3" }])
  assert.deepEqual(decodeDocument(encodeDocument({ ...doc, builtOn })), doc, "an unusable origin is ignored");
for (const raw of ["", "{}", '{"app":"leseweg-sync","version":2,"changedAt":1}', encodeDocument({ ...doc, state: { ...doc.state, timer: { day: -1, startedAt: 0 } } })])
  assert.throws(() => decodeDocument(raw), /sync/);
assert.equal(parseCode("https://leseweg.pages.dev/#gruppe=ABCD-EFGH"), "ABCD-EFGH");
assert.equal(parseCode("kein code"), null);
assert.equal(parseCode("Code: abcd-efgh."), "ABCD-EFGH");
assert.equal(parseCode("ABCD-EFGH-JKLM-NPQR-STUV-WXYZ"), null, "a recovery code is no pairing code");

// The same engine on the browser database: change marks and safety copies.
globalThis.indexedDB = new IDBFactory();
const { readState, changeState, syncTransaction } = await load("lib/local-storage");
assert.equal(await readState(), null);
const created = await changeState({ action: "create", lang: "de", previouslyRead: [], planId: null, opId: uuid(), config: { amount: 90, unit: "days", start, time: "07:30", timezone: "Europe/Berlin", scope: "nt" } });
const first = await syncTransaction(() => null);
assert.ok(first.changedAt > 0);
assert.equal(first.meta, null);
await readState();
assert.equal((await syncTransaction(() => null)).changedAt, first.changedAt, "reading is not a change");
const changed = await changeState({ action: "chapter", chapter: created.adaptive.days[0][0], done: true, planId: created.id, opId: uuid() });
assert.ok((await syncTransaction(() => null)).changedAt > first.changedAt);
await syncTransaction(() => ({ state: created, changedAt: 1, meta: { token: "x" } }));
await syncTransaction(() => ({ state: changed, changedAt: 2 }));
const raw = await new Promise((done) => {
  const open = indexedDB.open("leseweg-local", 4);
  open.onsuccess = () => {
    const store = open.result.transaction("reading").objectStore("reading");
    const values = {};
    for (const key of ["active", "before-sync", "before-first-sync", "changed-at", "sync"])
      store.get(key).onsuccess = (event) => {
        values[key] = event.target.result;
        if (key === "sync") done(values);
      };
  };
});
assert.deepEqual(raw.active, changed);
assert.deepEqual(raw["before-sync"], created);
assert.deepEqual(raw["before-first-sync"], changed);
assert.equal(raw["changed-at"], 2);
assert.deepEqual(raw.sync, { token: "x" });
await assert.rejects(syncTransaction(() => { throw Error("boom"); }), /boom/);
assert.deepEqual((await syncTransaction(() => null)).state, changed);
console.log("Device sync: pairing, merging, races, plan choice, restored backups, sign-out and storage verified");
