// Web app sync against the real service: several devices, one account.
import assert from "node:assert/strict";
import { build } from "esbuild";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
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
const { DeviceSync, outdatedDevices } = await load("lib/sync");
const { decodeDocument, encodeDocument, mergeStates, isValidState } = await load("lib/sync-merge");
const { ServiceError, parseCode, parseRecoveryCode } = await load("lib/service");
const { applyAction } = await load("lib/actions");
const { today, bible52Units } = await load("lib/planner");
const { prepareState } = await load("lib/adaptive");

const db = openDatabase(":memory:", "worker/migrations");
const { handle: service } = createService({ db, origins: ["https://leseweg.pages.dev"] });
const uuid = () => crypto.randomUUID();
const start = today("Europe/Berlin");
let online = true;

class Device {
  constructor(name) {
    this.name = name;
    this.record = { state: null, changedAt: 0, meta: null };
    this.applied = 0;
    this.before = null;
    this.sync = new DeviceSync(
      () => this.applied++,
      async (method, path, token, body) => {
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
      },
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
  const { code } = await old.sync.pairingCode();
  const reinstalled = await device("neu");
  const asked = await reinstalled.sync.join({ code }, "iPhone");
  assert.equal(asked.name, "iPhone");
  assert.equal(reinstalled.sync.view.account, null);
  assert.equal(reinstalled.sync.view.error, "");
  assert.equal(await reinstalled.sync.join({ code }, "iPhone", "replace"), "done");
  assert.deepEqual(reinstalled.record.state, old.record.state);
  assert.deepEqual((await reinstalled.sync.devices()).map((d) => [d.name, d.me]), [["iPhone", true]]);
  assert.equal(await old.sync.syncNow(), false);
  assert.equal(old.sync.view.removed, true);
  assert.ok(old.record.state, "the reading stays on the old installation");
  assert.equal(await old.sync.join({ code: (await reinstalled.sync.pairingCode()).code }, "iPhone", "rename"), "done");
  assert.equal(old.sync.view.removed, false);
  assert.equal(old.sync.view.account.deviceName, "iPhone 2");
  await old.sync.deleteAccount();
  assert.equal(old.sync.view.removed, false, "leaving on purpose is not being removed");
}
{
  const entry = (id, name, lastSeen, me = false) => ({ id, name, lastSeen, me });
  const list = [entry("a", "iPhone", 5), entry("b", "iPad", 9), entry("c", "iphone", 3), entry("d", "iPhone", 8, true), entry("e", "iPad", 2), entry("f", "Mac", 1), entry("g", "iPhone", 99)];
  assert.deepEqual(outdatedDevices(list).map((d) => d.id), ["a", "c", "e", "g"]);
  assert.deepEqual(outdatedDevices([entry("x", "iPhone", 1), entry("y", "iPhone 2", 2)]), []);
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

// Documents survive encoding; damaged ones are refused.
const doc = { state: phone.record.state, notes: [note], changedAt: 5, groups: access, previousSeconds: 60 };
assert.deepEqual(decodeDocument(encodeDocument(doc)), doc);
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
console.log("Device sync: pairing, merging, races, plan choice, sign-out and storage verified");
