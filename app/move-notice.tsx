import { useEffect, useState } from "react";
import { Copy, Truck } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { communityText } from "@/lib/community-i18n";
import { copyText, deviceSync, useDeviceSync } from "@/lib/community";
import { locales, type Lang } from "@/lib/i18n";
import { fill } from "@/lib/plan-i18n";
import { HOME } from "@/lib/service";
import { CreateDialog, RecoveryDialog, syncErrorText } from "./device-sync";

/** At the former address only: takes the reader to the new one, data included. */
export default function MoveNotice({ lang }: { lang: Lang }) {
  const c = communityText(lang),
    { account, removed } = useDeviceSync();
  const [step, setStep] = useState<"create" | "move" | null>(null),
    [recovery, setRecovery] = useState("");
  // The new app took this one's place in the account: nothing left to do here.
  if (removed && !account)
    return (
      <section className="notice move-notice">
        <h2>
          <Truck size={20} />
          {c.moveTitle}
        </h2>
        <p>{c.moveDone}</p>
        <NewAddress lang={lang} />
      </section>
    );
  return (
    <section className="notice move-notice">
      <h2>
        <Truck size={20} />
        {c.moveTitle}
      </h2>
      <p>{c.moveText}</p>
      {!account && <p>{c.moveAccountFirst}</p>}
      <button
        className="primary"
        onClick={() => setStep(account ? "move" : "create")}
      >
        {account ? c.moveStart : c.syncCreate}
      </button>
      {step === "create" && (
        <CreateDialog
          lang={lang}
          onClose={() => setStep(null)}
          onCreated={(code) => {
            setStep(null);
            setRecovery(code);
          }}
        />
      )}
      {recovery && (
        <RecoveryDialog
          lang={lang}
          code={recovery}
          onClose={() => {
            setRecovery("");
            setStep("move");
          }}
        />
      )}
      {step === "move" && (
        <MoveDialog lang={lang} onClose={() => setStep(null)} />
      )}
    </section>
  );
}

function MoveDialog({ lang, onClose }: { lang: Lang; onClose: () => void }) {
  const c = communityText(lang);
  const [pairing, setPairing] = useState<{
      code: string;
      expiresAt: number;
    } | null>(null),
    [error, setError] = useState("");
  const renew = async () => {
    setError("");
    setPairing(null);
    // The newest reading must be on the server before the new app fetches it.
    await deviceSync.syncNow();
    const result = await deviceSync.pairingCode();
    if (result) setPairing(result);
    else setError(deviceSync.view.error);
  };
  useEffect(() => void renew(), []);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="move-dialog">
        <DialogTitle>{c.moveStart}</DialogTitle>
        <DialogDescription className="sr-only">{c.moveText}</DialogDescription>
        <ol className="move-steps">
          <li>
            {c.moveStep1}
            <NewAddress lang={lang} />
          </li>
          <li>
            {fill(c.moveStep2, { link: c.syncLink })}
            {error ? (
              <p className="error" role="alert">
                {syncErrorText(lang, error)}
              </p>
            ) : (
              <output className="code-display">{pairing?.code ?? "…"}</output>
            )}
            {pairing && (
              <small>
                {fill(c.syncPairValid, {
                  time: new Date(pairing.expiresAt).toLocaleTimeString(
                    locales[lang],
                    { hour: "2-digit", minute: "2-digit" },
                  ),
                })}
              </small>
            )}
            <button className="text-button" onClick={() => void renew()}>
              {c.newCode}
            </button>
          </li>
          <li>{c.moveStep3}</li>
        </ol>
        <button className="secondary" onClick={onClose}>
          {c.close}
        </button>
      </DialogContent>
    </Dialog>
  );
}

export function NewAddress({ lang }: { lang: Lang }) {
  const c = communityText(lang),
    [copied, setCopied] = useState(false);
  return (
    <span className="new-address">
      <a href={HOME} target="_blank" rel="noreferrer">
        {HOME.replace("https://", "")}
      </a>
      <button
        className="secondary"
        onClick={async () => setCopied(await copyText(HOME))}
      >
        <Copy size={17} />
        {copied ? c.addressCopied : c.copyAddress}
      </button>
    </span>
  );
}
