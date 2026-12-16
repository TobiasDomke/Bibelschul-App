import { applyAction } from "./actions";
import type { ReadingState } from "./state";
import { prepareState } from "./adaptive";

// Every change reads and writes inside ONE transaction. IndexedDB serializes
// read/write transactions across tabs, preventing lost chapter/timer updates.
const openDatabase = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    // Reject writes from still-open old app versions after chapter IDs migrate.
    const request = indexedDB.open("leseweg-local", 4);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains("reading"))
        request.result.createObjectStore("reading");
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(Error("storage"));
    request.onsuccess = () => resolve(request.result);
  });

// When the reading last changed here. Device sync compares this with the value
// at its last upload, so a change made during an upload is never overlooked.
function markChanged(store: IDBObjectStore) {
  const request = store.get("changed-at");
  request.onsuccess = () => {
    store.put(Math.max(Date.now(), (request.result ?? 0) + 1), "changed-at");
  };
}

async function transaction(
  mode: IDBTransactionMode,
  update?: (state: ReadingState | null) => ReadingState | null,
): Promise<ReadingState | null> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let result: ReadingState | null = null;
    let failure: unknown;
    const tx = db.transaction("reading", mode);
    const store = tx.objectStore("reading");
    tx.oncomplete = () => {
      db.close();
      resolve(result);
    };
    tx.onabort = () => {
      db.close();
      reject(failure || tx.error || Error("storage"));
    };
    tx.onerror = () => {
      /* onabort reports the transaction failure. */
    };
    const request = store.get("active");
    request.onsuccess = () => {
      try {
        result = request.result ?? null;
        if (update) {
          if (result && result.chapterSchema !== 2)
            store.put(result, "before-chapter-schema-2");
          if (result && !result.sessions)
            store.put(result, "before-editions-and-sessions");
          const original = result;
          result = update(result);
          if (
            original &&
            result &&
            original.id === result.id &&
            original.config.edition !== result.config.edition
          )
            store.put(
              original,
              `before-edition-${original.config.edition ?? "schlachter2000"}`,
            );
          store.put(result, "active");
          if (result !== original) markChanged(store);
        }
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
  });
}

// Upgrade inside the same serialized transaction as other plan changes.
export const readState = () =>
  transaction("readwrite", (state) =>
    state && state.chapterSchema !== 2 ? prepareState(state) : state,
  );
export function changeState(op: unknown) {
  return transaction("readwrite", (state) => applyAction(state, op));
}
export function restoreState(state: ReadingState, expectedId: string | null) {
  return transaction("readwrite", (current) => {
    if ((current?.id ?? null) !== expectedId) throw Error("stale");
    return { ...state, id: crypto.randomUUID(), ops: [] };
  });
}

/** What device sync keeps next to the reading, in the same store. */
export type SyncRecord<Meta> = {
  state: ReadingState | null;
  changedAt: number;
  meta: Meta | null;
};
/**
 * Reads the reading, its change time and the sync metadata together and
 * replaces them in ONE transaction. [update] sees the reading as it is at that
 * moment; returning null changes nothing.
 */
export async function syncTransaction<Meta>(
  update: (current: SyncRecord<Meta>) => Partial<SyncRecord<Meta>> | null,
): Promise<SyncRecord<Meta>> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let result: SyncRecord<Meta>;
    let failure: unknown;
    const tx = db.transaction("reading", "readwrite");
    const store = tx.objectStore("reading");
    tx.oncomplete = () => {
      db.close();
      resolve(result);
    };
    tx.onabort = () => {
      db.close();
      reject(failure || tx.error || Error("storage"));
    };
    const active = store.get("active"),
      changed = store.get("changed-at"),
      meta = store.get("sync");
    meta.onsuccess = () => {
      try {
        const current: SyncRecord<Meta> = {
          state: active.result ?? null,
          changedAt: changed.result ?? 0,
          meta: meta.result ?? null,
        };
        const next = update(current);
        result = { ...current, ...next };
        if (!next) return;
        if ("state" in next && next.state !== current.state) {
          // The version on this device stays recoverable after every merge,
          // and the very first one is kept for good.
          if (current.state) {
            store.put(current.state, "before-sync");
            const first = store.get("before-first-sync");
            first.onsuccess = () => {
              if (!first.result) store.put(current.state, "before-first-sync");
            };
          }
          store.put(next.state, "active");
        }
        if ("changedAt" in next) store.put(next.changedAt, "changed-at");
        if ("meta" in next) store.put(next.meta, "sync");
      } catch (error) {
        failure = error;
        tx.abort();
      }
    };
  });
}
