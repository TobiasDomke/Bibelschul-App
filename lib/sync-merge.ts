// What the devices of one account exchange, and how two versions are merged.
// Same document and rules as the native app (bibelschul_app/lib/core/sync.dart):
//   - chapters read, time measurements, sessions and pace samples of both
//     devices are combined, so a merge never loses reading,
//   - settings come from the version changed last,
//   - different plans are not mixed: the one changed last wins.
import { changeEdition } from "./edition-migration";
import { makeBackup, parseBackup } from "./backup";
import { bible52ChapterUnit, isBible52, scopeChapters, today } from "./planner";
import { prepareState } from "./adaptive";
import type { PaceSample, ReadingState, TimeLog } from "./state";

export type GroupAccess = { token: string; name: string };
export type SyncNote = { id: string; date: string; updatedAt: number };
/** Server versions by epoch: the highest revision of each one is included. */
export type BuiltOn = Record<string, number>;
export type SyncDocument = {
  state: ReadingState | null;
  /** Notes of the native app: kept and passed on, not shown here. */
  notes: SyncNote[];
  /** When the content last changed on any device (ms since epoch). */
  changedAt: number;
  previousSeconds?: number;
  /** Reading-group access, so all devices appear as one member. */
  groups?: GroupAccess;
  /**
   * The server versions whose content went into this one, its own included.
   * Written by the uploading device; other app versions leave it out.
   */
  builtOn?: BuiltOn;
};

/** Whether a version built on [a] includes everything of one built on [b]. */
export const includes = (a: BuiltOn, b: BuiltOn) =>
  Object.entries(b).every(([epoch, revision]) => a[epoch] >= revision);
const isBuiltOn = (value: any): value is BuiltOn =>
  typeof value === "object" &&
  value !== null &&
  Object.keys(value).length > 0 &&
  Object.entries(value).every(
    ([epoch, revision]) =>
      /^[0-9a-f]{32}$/.test(epoch) && Number.isSafeInteger(revision),
  );

export function encodeDocument(doc: SyncDocument) {
  return JSON.stringify({
    app: "leseweg-sync",
    version: 1,
    changedAt: doc.changedAt,
    state: doc.state,
    notes: doc.notes,
    ...(doc.previousSeconds === undefined
      ? {}
      : { previousSeconds: doc.previousSeconds }),
    ...(doc.groups
      ? { groups: { token: doc.groups.token, name: doc.groups.name } }
      : {}),
    ...(doc.builtOn ? { builtOn: doc.builtOn } : {}),
  });
}

/** A state is usable when it passes the same checks as a backup. */
export function isValidState(state: ReadingState) {
  try {
    const timer = state.timer;
    if (
      timer !== null &&
      !(
        Number.isInteger(timer.day) &&
        timer.day >= 0 &&
        Number.isSafeInteger(timer.startedAt) &&
        Object.keys(timer).length === 2
      )
    )
      return false;
    parseBackup(makeBackup(state, state.lang, "light"));
    return true;
  } catch {
    return false;
  }
}

/** Throws Error("sync") for anything this version cannot use safely. */
export function decodeDocument(raw: string): SyncDocument {
  const fail = () => Error("sync");
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    throw fail();
  }
  if (
    json?.app !== "leseweg-sync" ||
    json.version !== 1 ||
    !Number.isSafeInteger(json.changedAt)
  )
    throw fail();
  const state = (json.state ?? null) as ReadingState | null;
  if (state !== null && !isValidState(state)) throw fail();
  const notes = json.notes ?? [];
  if (
    !Array.isArray(notes) ||
    notes.some((n) => typeof n?.id !== "string" || typeof n.updatedAt !== "number")
  )
    throw fail();
  const groups = json.groups;
  if (
    groups !== undefined &&
    groups !== null &&
    (!/^[A-Za-z0-9_-]{43}$/.test(groups.token) || typeof groups.name !== "string")
  )
    throw fail();
  return {
    state,
    notes,
    changedAt: json.changedAt,
    ...(Number.isSafeInteger(json.previousSeconds)
      ? { previousSeconds: json.previousSeconds }
      : {}),
    ...(groups ? { groups: { token: groups.token, name: groups.name } } : {}),
    ...(isBuiltOn(json.builtOn) ? { builtOn: json.builtOn } : {}),
  };
}

export function mergeDocuments(
  local: SyncDocument,
  remote: SyncDocument,
): SyncDocument {
  const newer = remote.changedAt >= local.changedAt ? remote : local;
  const older = newer === remote ? local : remote;
  const state =
    newer.state && older.state && newer.state.id === older.state.id
      ? mergeStates(newer.state, older.state, newer.changedAt)
      : (newer.state ?? older.state);
  const notes = new Map<string, SyncNote>();
  for (const note of [...older.notes, ...newer.notes]) {
    const existing = notes.get(note.id);
    if (!existing || note.updatedAt >= existing.updatedAt)
      notes.set(note.id, note);
  }
  const previousSeconds =
    state?.id === newer.state?.id
      ? (newer.previousSeconds ?? older.previousSeconds)
      : older.previousSeconds;
  const groups = newer.groups ?? older.groups;
  return {
    state,
    notes: [...notes.values()].sort((a, b) =>
      String(b.date).localeCompare(String(a.date)),
    ),
    changedAt: newer.changedAt,
    ...(previousSeconds === undefined ? {} : { previousSeconds }),
    ...(groups ? { groups } : {}),
  };
}

/** Same plan on two devices: combine the reading, keep the newer settings. */
export function mergeStates(
  newer: ReadingState,
  older: ReadingState,
  newerChangedAt: number,
): ReadingState {
  const edition = (s: ReadingState) => s.config.edition ?? "schlachter2000";
  if (edition(older) !== edition(newer)) {
    // Chapter numbers mean something else in another edition: convert first.
    older = structuredClone(older);
    try {
      changeEdition(older, edition(newer));
    } catch {
      return newer;
    }
  }
  const merged = structuredClone(newer);
  const previous = new Set(merged.previouslyRead ?? []);
  const inPlan = new Set(scopeChapters(merged.config).map((c) => c.id));
  const usable = (id: number) => inPlan.has(id) && !previous.has(id);

  // Chapters read: union; the earlier date wins (that is when it was read).
  for (const [id, date] of Object.entries(older.done)) {
    if (!usable(Number(id))) continue;
    if (!merged.done[id] || date < merged.done[id]) merged.done[id] = date;
  }
  if (older.completionDays || merged.completionDays) {
    merged.completionDays = { ...merged.completionDays };
    for (const [id, day] of Object.entries(older.completionDays ?? {}))
      if (merged.done[id]) merged.completionDays[id] ??= day;
  }
  if (isBible52(merged.config)) {
    merged.completionDays ??= {};
    for (const id of Object.keys(merged.done))
      merged.completionDays[id] = bible52ChapterUnit[Number(id)];
  }

  // Time measurements and sessions: union without duplicates.
  const logKey = (l: TimeLog) => `${l.day}|${l.at}|${l.seconds}`;
  const logs = new Set(merged.logs.map(logKey));
  for (const log of older.logs)
    if (!logs.has(logKey(log))) {
      logs.add(logKey(log));
      merged.logs.push(log);
    }
  merged.logs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (older.sessions) {
    const ids = new Set((merged.sessions ?? []).map((s) => s.id));
    merged.sessions = [
      ...(merged.sessions ?? []),
      ...older.sessions
        .filter((s) => !ids.has(s.id))
        .map((s) => ({ ...s, chapters: s.chapters.filter((id) => inPlan.has(id)) })),
    ].sort((a, b) => a.date.localeCompare(b.date));
  }
  // A chapter belongs to at most one pace sample, also when both devices read it.
  if (older.pace) {
    const pace = (merged.pace ??= { samples: [], draft: null });
    const sampled = new Set(pace.samples.flatMap((s) => s.chapters));
    for (const sample of older.pace.samples as PaceSample[]) {
      if (sample.chapters.some((id) => sampled.has(id) || !merged.done[id]))
        continue;
      sample.chapters.forEach((id) => sampled.add(id));
      pace.samples.push(sample);
    }
    // A unit still being measured on one device stays open, unless the other
    // device has finished it.
    const draft = older.pace.draft;
    if (
      draft &&
      !pace.draft &&
      !newer.adaptive?.finished.includes(draft.day) &&
      !older.adaptive?.finished.includes(draft.day)
    )
      pace.draft = structuredClone(draft);
  }
  merged.ops = [...new Set([...older.ops, ...merged.ops])].slice(-20);

  // A timer running only on the older version survives unless the newer
  // version changed after it started (then it was stopped there).
  if (!merged.timer && older.timer && older.timer.startedAt > newerChangedAt)
    merged.timer = older.timer;

  // Finished days of both count; recommendations are rebuilt from the reading.
  if (merged.adaptive) {
    merged.adaptive.finished = [
      ...new Set([
        ...merged.adaptive.finished,
        ...(older.adaptive?.finished ?? []),
      ]),
    ].sort((a, b) => a - b);
    merged.adaptive.date = "1970-01-01";
  }
  const date = today(merged.config.timezone);
  // prepareState keeps the recommendation while a timer runs; rebuild without it.
  const timer = merged.timer;
  const attempts: (() => ReadingState)[] = [
    () => ({ ...prepareState({ ...merged, timer: null }, date), timer }),
    // Never give up read chapters because a measurement does not fit.
    () => ({
      ...prepareState(
        { ...merged, timer: null, pace: structuredClone(newer.pace) },
        date,
      ),
      timer,
    }),
  ];
  for (const attempt of attempts) {
    try {
      const state = attempt();
      if (isValidState(state)) return state;
    } catch {
      /* Try the next, simpler merge. */
    }
  }
  return newer;
}
