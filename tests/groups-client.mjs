// Groups in the web app: shared numbers, ranking and membership across devices.
import assert from "node:assert/strict";
import { build } from "esbuild";
await build({
  entryPoints: ["server/index.ts", "lib/groups.ts", "lib/service.ts", "lib/actions.ts", "lib/planner.ts", "lib/community-i18n.ts"],
  outdir: ".test-runtime/groups",
  outExtension: { ".js": ".mjs" },
  entryNames: "[dir]/[name]",
  splitting: true,
  bundle: true,
  platform: "node",
  format: "esm",
  define: { "import.meta.env": "undefined" },
});
const load = (name) => import(`../.test-runtime/groups/${name}.mjs`);
const { createService, openDatabase } = await load("server/index");
const { ReadingGroups, memberStats, metricValue, ranking, referenceLabel } = await load("lib/groups");
const { ServiceError } = await load("lib/service");
const { applyAction } = await load("lib/actions");
const { addDays } = await load("lib/planner");
const { communityText } = await load("lib/community-i18n");

const at = (date) => Date.parse(date + "T12:00:00Z");
const act = (state, op, date) => applyAction(state, { ...op, planId: state?.id ?? null, opId: crypto.randomUUID() }, at(date));
const start = "2026-12-10";
let state = act(null, { action: "create", lang: "de", previouslyRead: [], config: { amount: 90, unit: "days", start, time: "07:30", timezone: "Europe/Berlin", scope: "nt" } }, start);
const empty = memberStats(state, "NT", at(start));
assert.deepEqual(empty, { chapters: 0, total: 260, weekChapters: 0, streak: 0, minutes: 0, wpm: null, lastRead: null, plan: "NT", progress: 0 });
const first = state.adaptive.days[0];
state = act(state, { action: "chapter", chapter: first[0], done: true }, start);
state = act(state, { action: "chapter", chapter: first[1], done: true }, addDays(start, 1));
const two = memberStats(state, "x".repeat(80), at(addDays(start, 1)));
assert.equal(two.chapters, 2);
assert.equal(two.streak, 2);
assert.equal(two.current, "MAT 2");
assert.equal(two.lastRead, addDays(start, 1));
assert.equal(two.plan.length, 60);
assert.ok(two.progress > 0 && two.progress < 200);
// Yesterday keeps the streak alive, a missed day ends it; the week moves on.
assert.equal(memberStats(state, "", at(addDays(start, 2))).streak, 2);
assert.equal(memberStats(state, "", at(addDays(start, 3))).streak, 0);
assert.equal(memberStats(state, "", at(addDays(start, 7))).weekChapters, 1);

assert.equal(referenceLabel("JHN 3"), "Johannes 3");
assert.equal(referenceLabel("XXX 3"), undefined);
const member = (name, stats) => ({ memberId: name, name, owner: false, me: false, stats, updatedAt: 0 });
const table = ranking([member("Cleo", null), member("Ben", { ...two, chapters: 5 }), member("Anna", { ...two, chapters: 5 }), member("Dora", { ...two, chapters: 9 })], "chapters");
assert.deepEqual(table.map((r) => [r.member.name, r.place]), [["Dora", 1], ["Anna", 2], ["Ben", 2], ["Cleo", null]]);
assert.equal(metricValue({ ...two, progress: undefined, chapters: 26 }, "progress"), 10);

// Real service: a friend joins, numbers update, two devices are one member.
const db = openDatabase(":memory:", "worker/migrations");
const { handle: service } = createService({ db, origins: ["https://leseweg.pages.dev"] });
const call = async (method, path, token, body) => {
  const response = await service(new Request("https://service.example" + path, { method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }), "ip");
  const data = await response.json();
  if (!response.ok) throw new ServiceError(data.error, data);
  return data;
};
const accessStore = () => {
  let access;
  return { groupAccess: async () => access, saveGroupAccess: async (value) => void (access = value) };
};
const memory = () => {
  const values = {};
  return { getItem: (key) => values[key] ?? null, setItem: (key, value) => void (values[key] = value) };
};
const mine = accessStore();
const phone = new ReadingGroups(mine, call, memory()), tablet = new ReadingGroups(mine, call, memory());
const friend = new ReadingGroups(accessStore(), call, memory());
assert.equal(await phone.open(), undefined);
const group = await phone.create(" Freunde ", "Tobias", empty);
assert.equal(group.name, "Freunde");
assert.ok(await friend.join(group.code, "Anna", two));
await tablet.refresh(two);
assert.deepEqual(tablet.view.groups[0].members.map((m) => [m.name, m.me, m.stats.current]), [["Anna", false, "MAT 2"], ["Tobias", true, "MAT 2"]]);
await phone.push({ ...two, chapters: 3 });
await friend.refresh(two);
assert.equal(friend.view.groups[0].members.find((m) => m.name === "Tobias").stats.chapters, 3);
await phone.setVisible(group.id, false);
await friend.refresh(two);
assert.equal(friend.view.groups[0].hiddenCount, 1);
assert.equal(friend.view.groups[0].members.length, 1);
assert.equal(await friend.newCode(group.id), null);
assert.equal(friend.view.error, "forbidden");
assert.equal(await friend.join("ZZZZ-ZZZZ", "Anna", two), null);
assert.equal(friend.view.error, "group_not_found");
assert.equal(friend.view.groups.length, 1, "an error keeps the list");
assert.ok(await friend.leave(group.id));
assert.equal(friend.view.groups.length, 0);
assert.ok(await phone.deleteAll());
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM members").get().n, 0);

// Every language has every text with the same placeholders.
const marks = (text) => (text.match(/\{\w+\}/g) ?? []).sort().join();
const german = communityText("de");
for (const lang of ["en", "ru", "uk"])
  for (const [key, value] of Object.entries(german)) {
    assert.ok(communityText(lang)[key], `${lang}.${key}`);
    assert.equal(marks(communityText(lang)[key]), marks(value), `${lang}.${key}`);
  }
console.log("Groups in the app: statistics, ranking, membership and texts verified");
