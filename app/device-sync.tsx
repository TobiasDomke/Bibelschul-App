import { useCallback, useEffect, useState } from "react";
import {
  Cloud,
  CloudOff,
  Copy,
  KeyRound,
  Laptop,
  Link2,
  LogOut,
  RefreshCw,
  Smartphone,
  Tablet,
  Trash2,
  UserPlus,
  X,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { communityText } from "@/lib/community-i18n";
import {
  clearLinkedCode,
  copyText,
  deviceSync,
  linkedCode,
  readingGroups,
  useDeviceSync,
} from "@/lib/community";
import { text, locales, type Lang } from "@/lib/i18n";
import { fill } from "@/lib/plan-i18n";
import { parseCode, parseRecoveryCode } from "@/lib/service";
import {
  outdatedDevices,
  type NameTaken,
  type OnDuplicate,
  type PlanChoice,
  type SyncDevice,
} from "@/lib/sync";
import ConfirmDialog, { type Confirmation } from "./confirm-dialog";

export function syncErrorText(lang: Lang, code: string) {
  const c = communityText(lang);
  return (
    {
      offline: c.syncOffline,
      update: c.syncUpdateNeeded,
      invalid_code: c.syncCodeInvalid,
      too_many_devices: c.syncTooMany,
      already_linked: c.syncAlreadyLinked,
      invalid_name: c.nameInvalid,
      invalid_device_name: c.nameInvalid,
      rate_limited: c.rateLimited,
    }[code] ?? c.syncDown
  );
}
function defaultDeviceName() {
  const agent = navigator.userAgent;
  // An iPhone also calls itself "like Mac OS X", an iPad poses as a Mac.
  if (/iPhone|iPod/.test(agent)) return "iPhone";
  if (/iPad/.test(agent) || (/Mac/.test(agent) && navigator.maxTouchPoints > 1))
    return "iPad";
  if (/Android/.test(agent)) return /Mobile/.test(agent) ? "Android" : "Tablet";
  if (/Mac/.test(agent)) return "Mac";
  return /Windows/.test(agent) ? "Windows" : "Computer";
}

/** "vor 5 Minuten", "gestern", and the date for anything older than a week. */
function since(value: number, lang: Lang) {
  const minutes = Math.round((Date.now() - value) / 60000);
  if (minutes < 2) return communityText(lang).justNow;
  const relative = new Intl.RelativeTimeFormat(locales[lang], {
    numeric: "auto",
  });
  if (minutes < 60) return relative.format(-minutes, "minute");
  if (minutes < 24 * 60)
    return relative.format(-Math.round(minutes / 60), "hour");
  if (minutes < 7 * 24 * 60)
    return relative.format(-Math.round(minutes / 1440), "day");
  return new Date(value).toLocaleDateString(locales[lang], {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}
function DeviceIcon({ name }: { name: string }) {
  if (/ipad|tablet/i.test(name)) return <Tablet size={18} />;
  if (/mac|windows|computer|laptop|pc/i.test(name)) return <Laptop size={18} />;
  return <Smartphone size={18} />;
}

/** Account and devices: create the account, link devices, see who is linked. */
export default function DeviceSyncControls({
  lang,
  setup = false,
}: {
  lang: Lang;
  /** Before the first plan: only offer to continue an existing account. */
  setup?: boolean;
}) {
  const c = communityText(lang),
    t = text(lang),
    sync = useDeviceSync(),
    account = sync.account;
  const [dialog, setDialog] = useState<"create" | "link" | "pair" | null>(() =>
      linkedCode("verbinden") ? "link" : null,
    ),
    [confirm, setConfirm] = useState<Confirmation | null>(null),
    [showDevices, setShowDevices] = useState(false),
    [recovery, setRecovery] = useState("");
  const time = (value: number) =>
    new Date(value).toLocaleString(locales[lang], {
      dateStyle: "short",
      timeStyle: "short",
    });
  if (setup)
    return (
      <div className="notice sync-setup">
        <span>{c.syncAccountFound}</span>
        <button className="secondary" onClick={() => setDialog("link")}>
          <Link2 size={18} />
          {c.syncLink}
        </button>
        {dialog === "link" && (
          <LinkDialog lang={lang} onClose={() => setDialog(null)} />
        )}
      </div>
    );
  return (
    <section className="panel settings-card sync-card">
      <span className="section-icon">
        <Cloud size={22} />
      </span>
      {!account ? (
        <>
          <h2>{c.syncIntroTitle}</h2>
          {sync.removed && <p className="notice">{c.syncRemoved}</p>}
          <p className="muted">{c.syncIntro}</p>
          <button
            className="primary full"
            onClick={() => setDialog("create")}
          >
            <UserPlus size={18} />
            {c.syncCreate}
          </button>
          <button
            className="secondary full"
            onClick={() => setDialog("link")}
          >
            <Link2 size={18} />
            {c.syncLink}
          </button>
          <p className="fineprint">{c.syncPrivacy}</p>
        </>
      ) : (
        <>
          <h2>{c.syncTitle}</h2>
          <p className="muted">
            {c.syncSignedInAs} <strong>{account.name}</strong>
          </p>
          <div className="sync-status" role="status">
            {sync.error ? <CloudOff size={18} /> : <Cloud size={18} />}
            <span>
              {sync.error
                ? syncErrorText(lang, sync.error)
                : sync.syncedAt
                  ? fill(c.syncDone, { time: time(sync.syncedAt) })
                  : c.syncNever}
            </span>
            <button
              className="icon-button"
              aria-label={c.syncNow}
              title={c.syncNow}
              disabled={sync.running}
              onClick={() => void deviceSync.syncNow()}
            >
              <RefreshCw size={18} className={sync.running ? "spinning" : ""} />
            </button>
          </div>
          <button
            className="primary full"
            onClick={() => setDialog("pair")}
          >
            <Smartphone size={18} />
            {c.syncAddDevice}
          </button>
          <p className="fineprint">{c.syncHow}</p>
          <details
            className="method"
            onToggle={(event) => setShowDevices(event.currentTarget.open)}
          >
            <summary>{c.syncDevices}</summary>
            {showDevices && (
              <Devices lang={lang} onConfirm={setConfirm} />
            )}
          </details>
          <details className="method">
            <summary>{c.syncRecoveryTitle}</summary>
            <p className="muted">{c.syncRecoveryHelp}</p>
            <button
              className="secondary"
              onClick={() =>
                setConfirm({
                  title: c.syncRecoveryNew,
                  body: c.syncRecoveryNewText,
                  action: async () =>
                    setRecovery((await deviceSync.newRecoveryCode()) ?? ""),
                })
              }
            >
              <KeyRound size={17} />
              {c.syncRecoveryNew}
            </button>
          </details>
          <div className="sync-leave">
            <button
              className="text-button"
              onClick={() =>
                setConfirm({
                  title: c.syncSignOut,
                  body: c.syncSignOutText,
                  action: deviceSync.signOut,
                })
              }
            >
              <LogOut size={16} />
              {c.syncSignOut}
            </button>
            <button
              className="text-button danger"
              onClick={() =>
                setConfirm({
                  title: c.syncDelete,
                  body: c.syncDeleteText,
                  action: deviceSync.deleteAccount,
                })
              }
            >
              <Trash2 size={16} />
              {c.syncDelete}
            </button>
          </div>
        </>
      )}
      {dialog === "create" && (
        <CreateDialog
          lang={lang}
          onClose={() => setDialog(null)}
          onCreated={(code) => {
            setDialog(null);
            setRecovery(code);
          }}
        />
      )}
      {dialog === "link" && (
        <LinkDialog lang={lang} onClose={() => setDialog(null)} />
      )}
      {dialog === "pair" && (
        <PairDialog lang={lang} onClose={() => setDialog(null)} />
      )}
      {recovery && (
        <RecoveryDialog
          lang={lang}
          code={recovery}
          onClose={() => setRecovery("")}
        />
      )}
      <ConfirmDialog
        value={confirm}
        cancel={t.cancel}
        onClose={() => setConfirm(null)}
      />
    </section>
  );
}

function Devices({
  lang,
  onConfirm,
}: {
  lang: Lang;
  onConfirm: (value: Confirmation) => void;
}) {
  const c = communityText(lang),
    { account } = useDeviceSync();
  const [devices, setDevices] = useState<SyncDevice[] | null>(null);
  const load = useCallback(
    () => void deviceSync.devices().then((list) => list && setDevices(list)),
    [],
  );
  useEffect(load, [load, account?.devices]);
  // This device first, then the ones used last.
  const sorted = [...(devices ?? [])].sort(
    (a, b) => Number(b.me) - Number(a.me) || b.lastSeen - a.lastSeen,
  );
  const outdated = outdatedDevices(sorted);
  return (
    <>
    {outdated.length > 0 && (
      <button
        className="secondary"
        onClick={() =>
          onConfirm({
            title: fill(c.devicesTidy, { count: outdated.length }),
            body: c.devicesTidyText,
            action: async () => {
              for (const device of outdated)
                await deviceSync.removeDevice(device.id);
              load();
            },
          })
        }
      >
        {fill(c.devicesTidy, { count: outdated.length })}
      </button>
    )}
    <ul className="device-list">
      {sorted.map((device) => (
        <li key={device.id}>
          <DeviceIcon name={device.name} />
          <span>
            {device.name}
            <small>
              {device.me
                ? c.syncThisShort
                : Date.now() - device.lastSeen < 60_000
                  ? c.activeNow
                  : fill(c.syncLastSeen, {
                      time: since(device.lastSeen, lang),
                    })}
            </small>
          </span>
          {!device.me && (
            <button
              className="icon-button"
              aria-label={`${c.syncRemoveDevice}: ${device.name}`}
              onClick={() =>
                onConfirm({
                  title: c.syncRemoveDevice,
                  body: fill(c.syncRemoveDeviceText, { device: device.name }),
                  action: async () => {
                    await deviceSync.removeDevice(device.id);
                    load();
                  },
                })
              }
            >
              <X size={17} />
            </button>
          )}
        </li>
      ))}
    </ul>
    </>
  );
}

export function CreateDialog({
  lang,
  onClose,
  onCreated,
}: {
  lang: Lang;
  onClose: () => void;
  onCreated: (recoveryCode: string) => void;
}) {
  const c = communityText(lang),
    t = text(lang),
    sync = useDeviceSync();
  const [name, setName] = useState(readingGroups.view.name),
    [device, setDevice] = useState(defaultDeviceName),
    [failed, setFailed] = useState(false);
  return (
    <Dialog open onOpenChange={(open) => !open && !sync.running && onClose()}>
      <DialogContent>
        <DialogTitle>{c.syncCreate}</DialogTitle>
        <DialogDescription>{c.syncPrivacy}</DialogDescription>
        <form
          className="dialog-form"
          onSubmit={async (event) => {
            event.preventDefault();
            setFailed(false);
            const code = await deviceSync.createAccount(name, device);
            if (code) onCreated(code);
            else setFailed(true);
          }}
        >
          <label htmlFor="sync-name">{c.syncAccountName}</label>
          <input
            id="sync-name"
            required
            maxLength={40}
            autoComplete="given-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <label htmlFor="sync-device">{c.syncDeviceName}</label>
          <input
            id="sync-device"
            required
            maxLength={40}
            value={device}
            onChange={(e) => setDevice(e.target.value)}
          />
          {failed && (
            <p className="error" role="alert">
              {syncErrorText(lang, sync.error)}
            </p>
          )}
          <div className="wizard-actions">
            <button type="button" className="secondary" onClick={onClose}>
              {t.cancel}
            </button>
            <button
              className="primary"
              disabled={sync.running || !name.trim() || !device.trim()}
            >
              {sync.running ? c.syncRunning : c.syncCreate}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function LinkDialog({ lang, onClose }: { lang: Lang; onClose: () => void }) {
  const c = communityText(lang),
    t = text(lang),
    sync = useDeviceSync();
  const [code, setCode] = useState(() => linkedCode("verbinden") ?? ""),
    [device, setDevice] = useState(defaultDeviceName),
    [recovery, setRecovery] = useState(false),
    [error, setError] = useState(""),
    [twin, setTwin] = useState<NameTaken | null>(null),
    [choice, setChoice] = useState<PlanChoice | null>(null);
  useEffect(clearLinkedCode, []);
  const join = async (onDuplicate: OnDuplicate) => {
    setError("");
    const parsed = recovery ? parseRecoveryCode(code) : parseCode(code);
    if (!parsed) return setError(c.syncCodeInvalid);
    const result = await deviceSync.join(
      recovery ? { recoveryCode: parsed } : { code: parsed },
      device,
      onDuplicate,
    );
    setTwin(null);
    if (result === "done") onClose();
    else if (!result) setError(syncErrorText(lang, deviceSync.view.error));
    else if ("lastSeen" in result) setTwin(result);
    else setChoice(result);
  };
  const close = () => {
    if (sync.running) return;
    if (choice) void deviceSync.cancelJoin();
    onClose();
  };
  const choose = async (keepAccount: boolean) => {
    if ((await deviceSync.choosePlan(keepAccount)) !== null) onClose();
    else {
      setChoice(null);
      setError(syncErrorText(lang, deviceSync.view.error));
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent>
        <DialogTitle>
          {choice
            ? c.syncChooseTitle
            : twin
              ? fill(c.twinTitle, { name: twin.name })
              : c.syncLink}
        </DialogTitle>
        <DialogDescription>
          {choice
            ? fill(c.syncChooseText, choice)
            : twin
              ? fill(c.twinText, {
                  name: twin.name,
                  time: since(twin.lastSeen, lang),
                })
            : recovery
              ? c.syncLinkRecoveryHelp
              : c.syncLinkHelp}
        </DialogDescription>
        {choice ? (
          <div className="dialog-choices">
            <button
              className="primary"
              disabled={sync.running}
              onClick={() => void choose(true)}
            >
              {c.syncKeepAccount}
            </button>
            <button
              className="secondary"
              disabled={sync.running}
              onClick={() => void choose(false)}
            >
              {c.syncKeepDevice}
            </button>
          </div>
        ) : twin ? (
          <div className="dialog-choices">
            <button
              className="primary"
              disabled={sync.running}
              onClick={() => void join("replace")}
            >
              {c.twinSame}
            </button>
            <button
              className="secondary"
              disabled={sync.running}
              onClick={() => void join("rename")}
            >
              {c.twinOther}
            </button>
          </div>
        ) : (
          <form
            className="dialog-form"
            onSubmit={(event) => {
              event.preventDefault();
              void join("ask");
            }}
          >
            <label htmlFor="sync-code">
              {recovery ? c.syncRecoveryLabel : c.syncCodeLabel}
            </label>
            <input
              id="sync-code"
              className="code-input"
              required
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              placeholder={
                recovery ? "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" : "ABCD-EFGH"
              }
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <label htmlFor="sync-link-device">{c.syncDeviceName}</label>
            <input
              id="sync-link-device"
              required
              maxLength={40}
              value={device}
              onChange={(e) => setDevice(e.target.value)}
            />
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setRecovery(!recovery);
                setCode("");
                setError("");
              }}
            >
              {recovery ? c.syncUsePairing : c.syncUseRecovery}
            </button>
            <div className="wizard-actions">
              <button type="button" className="secondary" onClick={close}>
                {t.cancel}
              </button>
              <button
                className="primary"
                disabled={sync.running || !code.trim() || !device.trim()}
              >
                {sync.running ? c.syncRunning : c.syncLinkButton}
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function PairDialog({ lang, onClose }: { lang: Lang; onClose: () => void }) {
  const c = communityText(lang);
  const [pairing, setPairing] = useState<{
      code: string;
      expiresAt: number;
    } | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    void deviceSync.pairingCode().then((result) => {
      if (result) setPairing(result);
      else setError(deviceSync.view.error);
    });
  }, []);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogTitle>{c.syncAddDevice}</DialogTitle>
        <DialogDescription>{c.syncPairHelp}</DialogDescription>
        {error ? (
          <p className="error" role="alert">
            {syncErrorText(lang, error)}
          </p>
        ) : (
          <output className="code-display">{pairing?.code ?? "…"}</output>
        )}
        {pairing && (
          <p className="fineprint">
            {fill(c.syncPairValid, {
              time: new Date(pairing.expiresAt).toLocaleTimeString(
                locales[lang],
                { hour: "2-digit", minute: "2-digit" },
              ),
            })}
          </p>
        )}
        <button className="secondary" onClick={onClose}>
          {c.close}
        </button>
      </DialogContent>
    </Dialog>
  );
}

export function RecoveryDialog({
  lang,
  code,
  onClose,
}: {
  lang: Lang;
  code: string;
  onClose: () => void;
}) {
  const c = communityText(lang),
    [copied, setCopied] = useState(false);
  return (
    <Dialog open>
      <DialogContent showCloseButton={false}>
        <DialogTitle>{c.syncRecoveryTitle}</DialogTitle>
        <DialogDescription>{c.syncRecoveryShow}</DialogDescription>
        <output className="code-display long">{code}</output>
        <button
          className="secondary"
          onClick={async () => setCopied(await copyText(code))}
        >
          <Copy size={17} />
          {copied ? c.copied : c.syncCopy}
        </button>
        <button className="primary" onClick={onClose}>
          {c.syncRecoverySaved}
        </button>
      </DialogContent>
    </Dialog>
  );
}
