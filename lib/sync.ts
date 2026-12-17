// Keeps this device in step with the other devices of the account.
//
// The reading always lives on the device first; the server holds a copy that
// all devices of the account share. Every change schedules an upload, opening
// the app and a regular check while it is open fetch what others changed. If
// both sides changed, the versions are merged (sync-merge.ts).
//
// Restoring a backup turns the server back. Its database then has a new epoch;
// a smaller revision shows it too. The version there must not replace the
// reading on this device, see reconcile().
import { syncTransaction, type SyncRecord } from "./local-storage";
import {
  decodeDocument,
  encodeDocument,
  includes,
  mergeDocuments,
  type BuiltOn,
  type GroupAccess,
  type SyncDocument,
  type SyncNote,
} from "./sync-merge";
import { newToken, ServiceError, serviceCall, type Call } from "./service";
import type { ReadingState } from "./state";

export type SyncAccount = {
  id: string;
  name: string;
  deviceId: string;
  deviceName: string;
  devices: number;
};
export type SyncDevice = {
  id: string;
  name: string;
  lastSeen: number;
  me: boolean;
};
export type SyncMeta = {
  token: string;
  account: SyncAccount | null;
  /** Server revision this device last agreed with; -1 fetches everything. */
  revision: number;
  /** Epoch of the server's database at that time, once it has sent one. */
  epoch?: string;
  /** Versions of earlier epochs included here; the current one is above. */
  builtOn?: BuiltOn;
  /** Plans this device has known, the one it uses last. */
  plans?: string[];
  /** A restore was noticed and what came of it is not on the server yet. */
  restored?: boolean;
  /** changed-at of the reading at the last successful exchange. */
  clean: number;
  syncedAt: number;
  notes?: SyncNote[];
  previousSeconds?: number;
  groups?: GroupAccess;
  /** This installation was linked and then removed from the account. */
  removed?: boolean;
};
type Current = SyncRecord<SyncMeta>;
export type Transaction = typeof syncTransaction<SyncMeta>;
export type SyncView = {
  account: SyncAccount | null;
  running: boolean;
  /** Last error code ("offline", "update" …) or "". */
  error: string;
  syncedAt: number;
  loaded: boolean;
  removed: boolean;
};
/** A plan in the account that differs from the one on this device. */
export type PlanChoice = { account: number; device: number };

const emptyMeta = (): SyncMeta => ({
  token: newToken(),
  account: null,
  revision: -1,
  clean: 0,
  syncedAt: 0,
});
const chaptersRead = (state: ReadingState | null) =>
  state
    ? Object.keys(state.done).length + (state.previouslyRead?.length ?? 0)
    : 0;
const documentOf = ({ state, changedAt, meta }: Current): SyncDocument => ({
  state,
  changedAt,
  notes: meta?.notes ?? [],
  ...(meta?.previousSeconds === undefined
    ? {}
    : { previousSeconds: meta.previousSeconds }),
  ...(meta?.groups ? { groups: meta.groups } : {}),
});
const epochOf = (answer: Record<string, any>): string | undefined =>
  /^[0-9a-f]{32}$/.test(answer.epoch) ? answer.epoch : undefined;
/** A backup was restored on the server since this device last agreed with it. */
const wasRestored = (meta: SyncMeta, answer: Record<string, any>) => {
  const epoch = epochOf(answer);
  return (
    meta.revision >= 0 &&
    (answer.restored === true ||
      answer.revision < meta.revision ||
      (!!epoch && !!meta.epoch && epoch !== meta.epoch))
  );
};
/** All server versions included in the reading on this device. */
const included = (meta: SyncMeta): BuiltOn => ({
  ...meta.builtOn,
  ...(meta.epoch && meta.revision >= 0 ? { [meta.epoch]: meta.revision } : {}),
});
/** What this device knows after taking in the server's answer. */
const agreed = (
  { state, meta }: { state: ReadingState | null; meta: SyncMeta },
  answer: Record<string, any>,
  remote?: SyncDocument,
  next = state,
) => {
  const builtOn = included(meta);
  for (const [epoch, revision] of Object.entries(remote?.builtOn ?? {}))
    builtOn[epoch] = Math.max(builtOn[epoch] ?? 0, revision);
  const plans = new Set(meta.plans);
  for (const plan of [remote?.state, state, next])
    if (plan) {
      plans.delete(plan.id);
      plans.add(plan.id);
    }
  return {
    revision: answer.revision as number,
    epoch: epochOf(answer) ?? meta.epoch,
    builtOn,
    plans: [...plans].slice(-20),
  };
};
const content = (doc: SyncDocument) =>
  encodeDocument({ ...doc, changedAt: 0, builtOn: undefined });
/**
 * The server's version and the one on this device become one.
 *
 * Normally the server's is the newer one and replaces a reading without own
 * changes. After a restore it may be older, or another device has continued
 * from the backup. Where the versions' origin proves which one includes the
 * other, that one stays exactly as it is: merging would bring back removed
 * ticks and count corrected times twice. Otherwise nothing read is given up.
 */
function reconcile(
  { changedAt, meta }: { changedAt: number; meta: SyncMeta },
  mine: SyncDocument,
  remote: SyncDocument,
  answer: Record<string, any>,
): SyncDocument {
  // The answer to an own upload got lost: there is nothing to merge.
  if (content(mine) === content(remote)) return remote;
  const dirty = changedAt !== meta.clean;
  if (!wasRestored(meta, answer) && !meta.restored)
    return dirty ? mergeDocuments(mine, remote) : remote;
  const epoch = epochOf(answer);
  // Within one epoch a smaller revision proves nothing: the copy was put back
  // by hand, and its numbers have been used a second time.
  if (remote.builtOn && meta.epoch && epoch && epoch !== meta.epoch) {
    const own = included(meta);
    if (includes(own, remote.builtOn) && remote.changedAt <= changedAt)
      return mine;
    if (includes(remote.builtOn, own))
      return dirty ? mergeDocuments(mine, remote) : remote;
  }
  // Reading that went on in a plan this device has already replaced must not
  // push out the new plan with everything read in it.
  if (
    mine.state &&
    remote.state &&
    mine.state.id !== remote.state.id &&
    meta.plans?.includes(remote.state.id)
  )
    return mine;
  return mergeDocuments(mine, remote);
}
/** The parts of a document that are stored as metadata in the web app. */
const extras = (doc: SyncDocument) => ({
  notes: doc.notes,
  previousSeconds: doc.previousSeconds,
  groups: doc.groups,
});

export class DeviceSync {
  view: SyncView = {
    account: null,
    running: false,
    error: "",
    syncedAt: 0,
    loaded: false,
    removed: false,
  };
  private listeners = new Set<() => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    /** Called after the reading on this device was replaced or merged. */
    private applied: () => void = () => {},
    private call: Call = serviceCall,
    private transaction: Transaction = syncTransaction,
    private now: () => number = Date.now,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.view;
  private show(change: Partial<SyncView>) {
    this.view = { ...this.view, ...change };
    this.listeners.forEach((listener) => listener());
  }

  /** The installation's secret is created once and then kept. */
  private async meta() {
    const { meta } = await this.transaction(({ meta }) =>
      meta ? null : { meta: emptyMeta() },
    );
    return meta!;
  }
  async open() {
    const meta = await this.meta();
    this.show({
      account: meta.account,
      syncedAt: meta.syncedAt,
      loaded: true,
      removed: !!meta.removed,
    });
    return meta;
  }
  private patch(change: Partial<SyncMeta>) {
    return this.transaction(({ meta }) => ({
      meta: { ...(meta ?? emptyMeta()), ...change },
    }));
  }

  /** One exchange at a time, also across several windows of the app. */
  private run<T>(work: () => Promise<T>): Promise<T | null> {
    const task = async () => {
      this.show({ running: true });
      try {
        const result = await work();
        this.show({ running: false, error: "" });
        return result;
      } catch (error) {
        const code =
          error instanceof ServiceError
            ? error.code
            : (error as Error)?.message === "sync"
              ? "update"
              : "unavailable";
        // Removed on another device or account deleted: the reading stays here.
        if (code === "not_linked" || code === "unauthorized")
          await this.forget(true);
        this.show({ running: false, error: code });
        return null;
      }
    };
    const locked = async (): Promise<T | null> =>
      globalThis.navigator?.locks
        ? await navigator.locks.request("leseweg-sync", task)
        : await task();
    const next = this.queue.then(locked, locked);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Call after a change; several quick changes are sent together. */
  changed(delay = 1500) {
    if (!this.view.account) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.syncNow(), delay);
  }
  async syncNow() {
    if (!this.view.account) return false;
    clearTimeout(this.timer);
    return (await this.run(() => this.exchange())) ?? false;
  }

  private async exchange() {
    const { token, account } = await this.meta();
    if (!account) return false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const known = await this.meta();
      let answer = await this.call(
        "GET",
        known.revision < 0
          ? "/sync"
          : `/sync?since=${known.revision}&epoch=${known.epoch ?? ""}`,
        token,
      );
      // The same number in a restored database is not the same version.
      if (answer.data === undefined && wasRestored(known, answer))
        answer = await this.call("GET", "/sync", token);
      if (!(await this.receive(answer, known))) continue;
      // Upload what is on the device now, including changes made meanwhile.
      const current = await this.transaction(() => null);
      const meta = current.meta!;
      if (current.changedAt === meta.clean && meta.revision > 0) {
        await this.finish(answer.account);
        return true;
      }
      try {
        const epoch = epochOf(answer);
        const saved = await this.call(
          "PUT",
          epoch ? `/sync?epoch=${epoch}` : "/sync",
          token,
          {
            baseRevision: meta.revision,
            data: encodeDocument({
              ...documentOf(current),
              ...(epoch
                ? { builtOn: { ...included(meta), [epoch]: meta.revision + 1 } }
                : {}),
            }),
          },
        );
        await this.patch({
          revision: saved.revision,
          clean: current.changedAt,
          restored: undefined,
        });
      } catch (error) {
        // Another device was faster: fetch its version and merge again.
        if (error instanceof ServiceError && error.code === "conflict") continue;
        throw error;
      }
      const after = await this.transaction(() => null);
      if (after.changedAt !== after.meta!.clean) continue;
      await this.finish(answer.account);
      return true;
    }
    throw new ServiceError("conflict");
  }

  /**
   * Merges the server's version into the reading as it is right now. Reading,
   * epoch and revision are stored together, so the app may end at any moment:
   * either nothing has happened yet, or the result waits for its upload. False
   * if another window has synced since [known]; the answer is outdated then.
   */
  private async receive(answer: Record<string, any>, known?: SyncMeta) {
    let outdated = false;
    const changedSince = (meta: SyncMeta) =>
      (outdated =
        !!known &&
        (known.revision !== meta.revision || known.epoch !== meta.epoch));
    if (typeof answer.data !== "string") {
      await this.transaction(({ state, meta }) =>
        changedSince(meta!)
          ? null
          : {
              meta: {
                ...meta!,
                ...agreed({ state, meta: meta! }, answer),
                // An empty account in the backup: what is here must go there.
                ...(wasRestored(meta!, answer)
                  ? { clean: -1, restored: true }
                  : {}),
              },
            },
      );
      return !outdated;
    }
    const remote = decodeDocument(answer.data);
    let replaced = false;
    await this.transaction((current) => {
      const meta = current.meta!;
      if (changedSince(meta)) return null;
      const mine = documentOf(current);
      const merged = reconcile({ ...current, meta }, mine, remote, answer);
      const same = content(merged) === content(remote);
      // A real merge is a new version that the other devices still need.
      const changedAt = same
        ? remote.changedAt
        : Math.max(this.now(), current.changedAt + 1, remote.changedAt + 1);
      replaced = JSON.stringify(merged.state) !== JSON.stringify(current.state);
      return {
        ...(replaced ? { state: merged.state } : {}),
        changedAt,
        meta: {
          ...meta,
          ...extras(merged),
          ...agreed({ ...current, meta }, answer, remote, merged.state),
          clean: same ? changedAt : -1,
          restored:
            !same && (meta.restored || wasRestored(meta, answer)) || undefined,
        },
      };
    });
    if (replaced) this.applied();
    return !outdated;
  }
  private async finish(account: SyncAccount) {
    const syncedAt = this.now();
    await this.patch({ account, syncedAt });
    this.show({ account, syncedAt });
  }

  /** First device: creates the account; returns the recovery code. */
  createAccount(name: string, deviceName: string) {
    return this.run(async () => {
      const { token } = await this.meta();
      const answer = await this.call("POST", "/sync/account", token, {
        name: name.trim(),
        deviceName: deviceName.trim(),
      }).catch(async (error) => {
        // An earlier attempt reached the server but its answer got lost.
        if (!(error instanceof ServiceError) || error.code !== "already_linked")
          throw error;
        const { account } = await this.call("GET", "/sync", token);
        return {
          account,
          recoveryCode: (await this.call("POST", "/sync/recovery", token))
            .recoveryCode,
        };
      });
      await this.patch({
        account: answer.account,
        revision: 0,
        // Revisions count per account; nothing is known about this one yet.
        epoch: undefined,
        builtOn: undefined,
        restored: undefined,
        clean: -1,
        removed: false,
      });
      this.show({ account: answer.account, removed: false });
      // The code must reach the reader even if the first upload fails.
      await this.exchange().catch(() => {});
      return answer.recoveryCode as string;
    });
  }

  /**
   * Further device: joins with a pairing code or the recovery code. If both
   * sides have a different plan the reader decides, see choosePlan(). An
   * earlier installation with the same device name is replaced by the server.
   */
  join(access: { code: string } | { recoveryCode: string }, deviceName: string) {
    return this.run(async (): Promise<PlanChoice | "done"> => {
      const { token } = await this.meta();
      const joined = await this.call("POST", "/sync/join", token, {
        ...access,
        deviceName: deviceName.trim(),
      });
      const answer = await this.call("GET", "/sync", token);
      const remote =
        typeof answer.data === "string" ? decodeDocument(answer.data) : null;
      const current = await this.transaction(() => null);
      if (
        remote?.state &&
        current.state &&
        remote.state.id !== current.state.id
      ) {
        this.pending = { account: joined.account, answer, remote };
        return {
          account: chaptersRead(remote.state),
          device: chaptersRead(current.state),
        };
      }
      const own = await this.link(joined.account, remote, !!current.state);
      await this.receive(answer);
      await this.adoptGroups(own);
      await this.exchange();
      return "done";
    });
  }
  private pending: {
    account: SyncAccount;
    answer: Record<string, any>;
    remote: SyncDocument;
  } | null = null;

  private async link(
    account: SyncAccount,
    remote: SyncDocument | null,
    dirty: boolean,
  ) {
    // All devices of the account are one member of its reading groups. Groups
    // this device joined alone are kept only if the account has none yet.
    const own = remote?.groups ? undefined : (await this.meta()).groups;
    await this.transaction((current) => ({
      meta: {
        ...current.meta!,
        account,
        revision: -1,
        epoch: undefined,
        builtOn: undefined,
        restored: undefined,
        clean: dirty ? -1 : current.changedAt,
        groups: remote?.groups ?? current.meta!.groups,
        removed: false,
      },
    }));
    this.show({ account, removed: false });
    return own;
  }
  private async adoptGroups(groups: GroupAccess | undefined) {
    if (groups && !(await this.meta()).groups) await this.storeGroups(groups);
  }

  choosePlan(keepAccount: boolean) {
    const pending = this.pending;
    this.pending = null;
    if (!pending) return Promise.resolve(null);
    return this.run(async () => {
      const { account, answer, remote } = pending;
      const own = await this.link(account, remote, !keepAccount);
      if (keepAccount) {
        await this.receive(answer);
        await this.adoptGroups(own);
      } else
        await this.transaction((current) => ({
          changedAt: Math.max(
            this.now(),
            current.changedAt + 1,
            remote.changedAt + 1,
          ),
          meta: {
            ...current.meta!,
            ...agreed({ ...current, meta: current.meta! }, answer, remote),
          },
        }));
      return this.exchange();
    });
  }
  /** The reader closed the question: this device is not linked after all. */
  async cancelJoin() {
    const pending = this.pending;
    this.pending = null;
    if (pending)
      await this.run(async () => {
        const { token } = await this.meta();
        await this.call(
          "DELETE",
          `/sync/devices/${pending.account.deviceId}`,
          token,
        );
        await this.forget();
      });
  }

  private async authorized<T>(work: (token: string) => Promise<T>) {
    return this.run(async () => work((await this.meta()).token));
  }
  pairingCode = () =>
    this.authorized(
      async (token) =>
        (await this.call("POST", "/sync/pair", token)) as {
          code: string;
          expiresAt: number;
        },
    );
  devices = () =>
    this.authorized(
      async (token) =>
        (await this.call("GET", "/sync/devices", token))
          .devices as SyncDevice[],
    );
  newRecoveryCode = () =>
    this.authorized(
      async (token) =>
        (await this.call("POST", "/sync/recovery", token))
          .recoveryCode as string,
    );
  removeDevice = (id: string) =>
    this.authorized(async (token) => {
      await this.call("DELETE", `/sync/devices/${id}`, token);
      if (id === this.view.account?.deviceId) await this.forget();
      return true;
    });
  /** Signs this device out; its reading stays on the device. */
  signOut = async () =>
    this.view.account ? this.removeDevice(this.view.account.deviceId) : true;
  /** Deletes the account and everything stored for it on the server. */
  deleteAccount = () =>
    this.authorized(async (token) => {
      await this.call("DELETE", "/sync/account", token);
      await this.forget();
      return true;
    });

  private async forget(removed = false) {
    clearTimeout(this.timer);
    await this.transaction(({ meta }) => ({
      // A fresh identity for a later link; group access stays usable.
      meta: {
        ...emptyMeta(),
        ...(meta?.groups ? { groups: meta.groups } : {}),
        removed,
      },
    }));
    this.show({ account: null, syncedAt: 0, removed });
  }

  async groupAccess() {
    return (await this.meta()).groups;
  }
  /** Remembers the group membership and shares it with the other devices. */
  async saveGroupAccess(groups: GroupAccess | undefined) {
    await this.storeGroups(groups);
    this.changed();
  }
  private storeGroups(groups: GroupAccess | undefined) {
    return this.transaction((current) => ({
      changedAt: Math.max(this.now(), current.changedAt + 1),
      meta: { ...(current.meta ?? emptyMeta()), groups },
    }));
  }
}
