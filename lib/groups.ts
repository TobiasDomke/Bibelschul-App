// Reading groups: compare numbers with friends or a class. Nothing is sent
// until the reader creates or joins a group (worker/groups.ts).
import {
  addDays,
  bible52Units,
  chapters as inventory,
  chaptersFor,
  isBible52,
  passage,
  scopeChapters,
  today,
} from "./planner";
import { readingPace } from "./pace";
import { sessionsFor } from "./session-stats";
import { newToken, ServiceError, serviceCall, type Call } from "./service";
import type { GroupAccess } from "./sync-merge";
import type { ReadingState } from "./state";

export type MemberStats = {
  chapters: number;
  total: number;
  weekChapters: number;
  streak: number;
  minutes: number;
  wpm: number | null;
  lastRead: string | null;
  plan: string;
  progress?: number;
  current?: string;
};
export type GroupMember = {
  memberId: string;
  name: string;
  owner: boolean;
  me: boolean;
  stats: MemberStats | null;
  updatedAt: number;
};
export type ReadingGroup = {
  id: string;
  name: string;
  code: string;
  owner: boolean;
  me: { memberId: string; name: string; visible: boolean };
  hiddenCount: number;
  members: GroupMember[];
};
export const metrics = [
  "chapters",
  "progress",
  "week",
  "streak",
  "speed",
  "time",
] as const;
export type Metric = (typeof metrics)[number];

const clamp = (value: number, max: number, min = 0) =>
  Math.min(max, Math.max(min, Math.floor(value)));

/** The numbers shared with groups, derived from the current plan. */
export function memberStats(
  state: ReadingState,
  planLabel: string,
  now = Date.now(),
): MemberStats {
  const date = today(state.config.timezone, now);
  const sessions = sessionsFor(state);
  const plan = scopeChapters(state.config);
  const previous = new Set(state.previouslyRead ?? []);
  const read = plan.filter((c) => previous.has(c.id) || state.done[c.id]);
  const words = (items: typeof plan) => items.reduce((n, c) => n + c.words, 0);
  const days = new Set([
    ...Object.values(state.done),
    ...sessions.map((s) => s.date),
  ]);
  // Today is still open: a streak that reached yesterday is not broken yet.
  let streak = 0;
  for (
    let day = days.has(date) ? date : addDays(date, -1);
    days.has(day) && streak < 10000;
    day = addDays(day, -1)
  )
    streak++;
  const week = addDays(date, -6);
  const lastRead = [...days].sort().at(-1) ?? null;
  const pace = readingPace(state);
  const current = lastChapter(state);
  return {
    chapters: clamp(read.length, 2000),
    total: clamp(plan.length, 2000, 1),
    weekChapters: clamp(
      Object.values(state.done).filter((d) => d >= week && d <= date).length,
      2000,
    ),
    streak,
    minutes: clamp(state.logs.reduce((n, l) => n + l.seconds, 0) / 60, 1e6),
    wpm:
      pace.samples && pace.seconds
        ? clamp((pace.words / pace.seconds) * 60, 2000)
        : null,
    lastRead,
    plan: [...planLabel].slice(0, 60).join(""),
    progress: clamp((words(read) / Math.max(1, words(plan))) * 10000, 10000),
    ...(current ? { current } : {}),
  };
}

/** Where the reader is: the chapter read last, in reading order. */
function lastChapter(state: ReadingState) {
  const list = chaptersFor(state.config);
  const dates = Object.values(state.done).sort();
  const latest = dates.at(-1);
  if (!latest) return undefined;
  const candidates = new Set(
    Object.keys(state.done)
      .map(Number)
      .filter((id) => state.done[id] === latest),
  );
  const order = isBible52(state.config)
    ? bible52Units.flatMap((unit) => unit.chapters.map((c) => c.id))
    : state.adaptive
      ? [
          ...state.adaptive.days.flat(),
          ...Object.values(state.adaptive.extra).flat(),
        ]
      : [];
  const id =
    order.filter((chapter) => candidates.has(chapter)).at(-1) ??
    [...candidates].sort((a, b) => a - b).at(-1);
  const chapter = id === undefined ? undefined : list[id];
  return chapter && `${chapter.code} ${chapter.number}`;
}
const bookByCode = new Map(inventory.map((c) => [c.code, c]));
/** "JHN 3" in the reader's language; undefined for an unknown reference. */
export function referenceLabel(reference: string, names?: string[]) {
  const [code, number] = reference.split(" ");
  const book = bookByCode.get(code);
  return book && passage([{ ...book, number: Number(number) }], names);
}

export function metricValue(stats: MemberStats | null, metric: Metric) {
  if (!stats) return null;
  return {
    chapters: stats.chapters,
    progress:
      stats.progress === undefined
        ? (stats.chapters / stats.total) * 100
        : stats.progress / 100,
    week: stats.weekChapters,
    streak: stats.streak,
    speed: stats.wpm,
    time: stats.minutes,
  }[metric];
}
/** Best first; equal values share a place, members without numbers get none. */
export function ranking(members: GroupMember[], metric: Metric) {
  const rows = members
    .map((member) => ({ member, value: metricValue(member.stats, metric) }))
    .sort((a, b) =>
      a.value === null || b.value === null
        ? Number(a.value === null) - Number(b.value === null) ||
          a.member.name.localeCompare(b.member.name)
        : b.value - a.value || a.member.name.localeCompare(b.member.name),
    );
  return rows.map((row) => ({
    ...row,
    place:
      row.value === null
        ? null
        : rows.findIndex((other) => other.value === row.value) + 1,
  }));
}

export type GroupsView = {
  groups: ReadingGroup[];
  name: string;
  loading: boolean;
  error: string;
  syncedAt: number;
};
export type AccessStore = {
  groupAccess(): Promise<GroupAccess | undefined>;
  saveGroupAccess(access: GroupAccess | undefined): Promise<void>;
};
type Cache = Pick<GroupsView, "groups" | "syncedAt"> & { owner: string };
const cacheKey = "leseweg-groups";

export class ReadingGroups {
  view: GroupsView = {
    groups: [],
    name: "",
    loading: false,
    error: "",
    syncedAt: 0,
  };
  private listeners = new Set<() => void>();
  private sent = "";

  constructor(
    private access: AccessStore,
    private call: Call = serviceCall,
    private storage: Pick<Storage, "getItem" | "setItem"> | undefined = globalThis.localStorage,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.view;
  private show(change: Partial<GroupsView>) {
    this.view = { ...this.view, ...change };
    this.listeners.forEach((listener) => listener());
  }

  /** Loads the membership; also after another device of the account joined one. */
  async open() {
    const access = await this.access.groupAccess();
    let cache: Cache | null = null;
    try {
      cache = JSON.parse(this.storage?.getItem(cacheKey) ?? "null");
    } catch {}
    const mine = !!access && cache?.owner === access.token.slice(0, 8);
    this.show({
      name: access?.name ?? "",
      groups: mine ? cache!.groups : [],
      syncedAt: mine ? cache!.syncedAt : 0,
    });
    return access;
  }
  private store(token: string, groups: ReadingGroup[]) {
    const syncedAt = Date.now();
    this.show({ groups, syncedAt });
    try {
      this.storage?.setItem(
        cacheKey,
        JSON.stringify({ owner: token.slice(0, 8), groups, syncedAt }),
      );
    } catch {}
  }
  private replace(token: string, group: ReadingGroup) {
    const groups = [...this.view.groups];
    const index = groups.findIndex((g) => g.id === group.id);
    if (index < 0) groups.push(group);
    else groups[index] = group;
    this.store(token, groups);
  }
  private async run<T>(work: () => Promise<T>) {
    this.show({ loading: true, error: "" });
    try {
      const result = await work();
      this.show({ loading: false });
      return result;
    } catch (error) {
      this.show({
        loading: false,
        error: error instanceof ServiceError ? error.code : "unavailable",
      });
      return null;
    }
  }
  private async token() {
    const access = await this.access.groupAccess();
    if (!access) throw new ServiceError("group_not_found");
    return access.token;
  }

  private enter(
    path: string,
    body: Record<string, unknown>,
    name: string,
    stats: MemberStats | null,
  ) {
    return this.run(async () => {
      const token = (await this.access.groupAccess())?.token ?? newToken();
      const { group } = await this.call("POST", path, token, {
        ...body,
        name: name.trim(),
        stats,
        visible: true,
      });
      await this.access.saveGroupAccess({ token, name: name.trim() });
      this.show({ name: name.trim() });
      this.replace(token, group);
      return group as ReadingGroup;
    });
  }
  create = (groupName: string, name: string, stats: MemberStats | null) =>
    this.enter("/groups", { groupName: groupName.trim() }, name, stats);
  join = (code: string, name: string, stats: MemberStats | null) =>
    this.enter("/groups/join", { code }, name, stats);

  /** Sends the current numbers, then reloads every group. */
  refresh(stats: MemberStats | null) {
    return this.run(async () => {
      const access = await this.open();
      if (!access) return true;
      await this.call("PUT", "/me", access.token, { name: access.name, stats });
      this.sent = JSON.stringify(stats);
      const { groups } = await this.call("GET", "/groups", access.token);
      const details = await Promise.all(
        (groups as { id: string }[]).map(
          async ({ id }) =>
            (await this.call("GET", `/groups/${id}`, access.token))
              .group as ReadingGroup,
        ),
      );
      this.store(access.token, details);
      return true;
    });
  }
  /** After reading: share the new numbers quietly, never disturb reading. */
  async push(stats: MemberStats) {
    const text = JSON.stringify(stats);
    if (!this.view.groups.length || text === this.sent) return;
    try {
      const access = await this.access.groupAccess();
      if (!access) return;
      await this.call("PUT", "/me", access.token, { name: access.name, stats });
      this.sent = text;
    } catch {
      /* The next refresh catches up. */
    }
  }
  rename(name: string, stats: MemberStats | null) {
    return this.run(async () => {
      const token = await this.token();
      await this.call("PUT", "/me", token, { name: name.trim(), stats });
      await this.access.saveGroupAccess({ token, name: name.trim() });
      this.show({ name: name.trim() });
      return this.refresh(stats);
    });
  }
  private change(method: string, path: string, body?: unknown) {
    return this.run(async () => {
      const token = await this.token();
      this.replace(token, (await this.call(method, path, token, body)).group);
      return true;
    });
  }
  setVisible = (id: string, visible: boolean) =>
    this.change("PUT", `/groups/${id}/me`, { visible });
  remove = (id: string, memberId: string) =>
    this.change("DELETE", `/groups/${id}/members/${memberId}`);
  newCode = (id: string) => this.change("POST", `/groups/${id}/code`);
  leave(id: string) {
    return this.run(async () => {
      const token = await this.token();
      await this.call("DELETE", `/groups/${id}/me`, token).catch((error) => {
        if (error.code !== "group_not_found") throw error;
      });
      this.store(
        token,
        this.view.groups.filter((g) => g.id !== id),
      );
      return true;
    });
  }
  /** Leaves every group and deletes the shared numbers on the server. */
  deleteAll() {
    return this.run(async () => {
      const token = await this.token();
      await this.call("DELETE", "/me", token);
      this.store(token, []);
      return true;
    });
  }
}
export const inviteLink = (code: string) =>
  `https://leseweg.pages.dev/#gruppe=${code}`;
