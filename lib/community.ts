// The app's single sync and groups instances, and their React bindings.
import { useEffect, useSyncExternalStore } from "react";
import { DeviceSync } from "./sync";
import { ReadingGroups } from "./groups";
import { parseCode } from "./service";

/** Tells this window and others that the stored reading changed. */
export function announceChange() {
  if (!("BroadcastChannel" in window)) return;
  const channel = new BroadcastChannel("leseweg-updates");
  channel.postMessage("changed");
  channel.close();
}
export const deviceSync = new DeviceSync(() => {
  announceChange();
  void readingGroups.open();
});
export const readingGroups = new ReadingGroups(deviceSync);

export const useDeviceSync = () =>
  useSyncExternalStore(deviceSync.subscribe, deviceSync.snapshot);
export const useReadingGroups = () =>
  useSyncExternalStore(readingGroups.subscribe, readingGroups.snapshot);

const CHECK_EVERY = 20_000;
/** Exchanges on opening, returning, reconnecting and regularly while open. */
export function useAutomaticSync(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const check = () => {
      if (navigator.onLine && document.visibilityState === "visible")
        void deviceSync.syncNow();
    };
    void deviceSync
      .open()
      .then(() => readingGroups.open())
      .then(check)
      .catch(() => {});
    const timer = setInterval(check, CHECK_EVERY);
    // Leaving the app: send a waiting change now instead of in a moment.
    const visibility = () =>
      document.visibilityState === "visible"
        ? check()
        : navigator.onLine && void deviceSync.syncNow();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("online", check);
    window.addEventListener("pageshow", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("online", check);
      window.removeEventListener("pageshow", check);
    };
  }, [active]);
}

/** Codes from links: "#gruppe=ABCD-EFGH" and "#verbinden=ABCD-EFGH". */
export function linkedCode(kind: "gruppe" | "verbinden") {
  const match = new RegExp(`[#&]${kind}=([^&]*)`).exec(location.hash);
  return match ? parseCode(decodeURIComponent(match[1])) : null;
}
export function clearLinkedCode() {
  if (location.hash)
    history.replaceState(null, "", location.pathname + location.search);
}
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
