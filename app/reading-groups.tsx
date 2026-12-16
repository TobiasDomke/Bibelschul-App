import { useEffect, useRef, useState } from "react";
import {
  Copy,
  LogIn,
  Plus,
  RefreshCw,
  Share2,
  Star,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { communityText } from "@/lib/community-i18n";
import {
  clearLinkedCode,
  copyText,
  deviceSync,
  linkedCode,
  readingGroups,
  useReadingGroups,
} from "@/lib/community";
import {
  inviteLink,
  metrics,
  ranking,
  referenceLabel,
  type MemberStats,
  type Metric,
  type ReadingGroup,
} from "@/lib/groups";
import { bookNames, locales, text, type Lang } from "@/lib/i18n";
import { dateAt } from "@/lib/planner";
import { fill } from "@/lib/plan-i18n";
import { readingTime } from "@/lib/reading-time";
import { parseCode } from "@/lib/service";
import ConfirmDialog, { type Confirmation } from "./confirm-dialog";

function groupErrorText(lang: Lang, code: string, cached: boolean) {
  const c = communityText(lang);
  return (
    {
      offline: cached ? c.groupsOffline : c.groupsOfflineEmpty,
      group_not_found: c.codeInvalid,
      invalid_code: c.codeInvalid,
      group_full: c.groupFull,
      too_many_groups: c.tooManyGroups,
      invalid_name: c.nameInvalid,
      invalid_group_name: c.nameInvalid,
      rate_limited: c.rateLimited,
      forbidden: c.forbidden,
    }[code] ?? c.serviceDown
  );
}

/** Reading groups: see where friends are and compare numbers (opt-in). */
export default function ReadingGroupsPanel({
  stats,
  currentDate,
  lang,
}: {
  stats: MemberStats;
  currentDate: string;
  lang: Lang;
}) {
  const c = communityText(lang),
    t = text(lang),
    view = useReadingGroups(),
    latest = useRef(stats);
  latest.current = stats;
  const [metric, setMetric] = useState<Metric>("progress"),
    [dialog, setDialog] = useState<"create" | "join" | "rename" | null>(() =>
      linkedCode("gruppe") ? "join" : null,
    ),
    [invite, setInvite] = useState<string | null>(null),
    [confirm, setConfirm] = useState<Confirmation | null>(null);
  // Fresh numbers when the page opens and every minute while it is visible.
  useEffect(() => {
    const refresh = () => {
      if (
        document.visibilityState === "visible" &&
        navigator.onLine &&
        !readingGroups.view.loading
      )
        void readingGroups.refresh(latest.current);
    };
    void readingGroups.open().then((access) => access && refresh());
    const timer = setInterval(
      () => readingGroups.view.groups.length && refresh(),
      60_000,
    );
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  const invited = view.groups.find((g) => g.id === invite);
  const buttons = (
    <div className="backup-actions">
      <button
        className={view.groups.length ? "secondary" : "primary"}
        disabled={view.loading}
        onClick={() => setDialog("create")}
      >
        <Plus size={17} />
        {c.createGroup}
      </button>
      <button
        className="secondary"
        disabled={view.loading}
        onClick={() => setDialog("join")}
      >
        <LogIn size={17} />
        {c.joinGroup}
      </button>
    </div>
  );
  return (
    <section className="panel settings-card groups-panel">
      <div className="groups-heading">
        <Users size={22} />
        <h2>{c.groupsTitle}</h2>
        {!!view.groups.length && (
          <button
            className="icon-button"
            aria-label={c.refresh}
            title={c.refresh}
            disabled={view.loading}
            onClick={() => void readingGroups.refresh(stats)}
          >
            <RefreshCw size={18} className={view.loading ? "spinning" : ""} />
          </button>
        )}
      </div>
      {!dialog && view.error && (
        <p className="warning" role="status">
          {groupErrorText(lang, view.error, !!view.groups.length)}
        </p>
      )}
      {!view.groups.length ? (
        <>
          <p className="muted">{c.groupsIntro}</p>
          {buttons}
          <p className="fineprint">
            {c.friendsHint} {c.groupsPrivacy}
          </p>
        </>
      ) : (
        <>
          <label htmlFor="group-metric">{c.compareBy}</label>
          <Select
            value={metric}
            onValueChange={(value) => setMetric(value as Metric)}
          >
            <SelectTrigger id="group-metric" className="w-full h-12">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {metrics.map((value) => (
                <SelectItem key={value} value={value}>
                  {c[`rank_${value}`]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {metric === "speed" && (
            <p className="fineprint">{c.rankSpeedHelp}</p>
          )}
          {view.groups.map((group) => (
            <GroupCard
              key={group.id}
              group={group}
              metric={metric}
              currentDate={currentDate}
              lang={lang}
              busy={view.loading}
              onInvite={() => setInvite(group.id)}
              onConfirm={setConfirm}
            />
          ))}
          {buttons}
          <details className="method">
            <summary>
              {c.yourProfile}: {view.name}
            </summary>
            <p className="muted">{c.groupsPrivacy}</p>
            <button
              className="text-button"
              onClick={() => setDialog("rename")}
            >
              {c.yourName}: {c.change}
            </button>
            <button
              className="text-button danger"
              onClick={() =>
                setConfirm({
                  title: c.deleteAll,
                  body: c.deleteAllText,
                  action: () => readingGroups.deleteAll(),
                })
              }
            >
              {c.deleteAll}
            </button>
          </details>
        </>
      )}
      {dialog && (
        <GroupDialog
          mode={dialog}
          stats={stats}
          lang={lang}
          onClose={() => setDialog(null)}
          onCreated={(group) => setInvite(group.id)}
        />
      )}
      {invited && (
        <InviteDialog
          group={invited}
          lang={lang}
          onClose={() => setInvite(null)}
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

function GroupCard({
  group,
  metric,
  currentDate,
  lang,
  busy,
  onInvite,
  onConfirm,
}: {
  group: ReadingGroup;
  metric: Metric;
  currentDate: string;
  lang: Lang;
  busy: boolean;
  onInvite: () => void;
  onConfirm: (value: Confirmation) => void;
}) {
  const c = communityText(lang),
    number = (value: number, digits = 0) =>
      value.toLocaleString(locales[lang], { maximumFractionDigits: digits });
  const format = (value: number | null) =>
    value === null
      ? "–"
      : {
          chapters: fill(c.valueChapters, { n: number(value) }),
          week: fill(c.valueChapters, { n: number(value) }),
          progress: `${number(value, 1)} %`,
          streak: fill(value === 1 ? c.valueDay : c.valueDays, {
            n: number(value),
          }),
          speed: fill(c.valueSpeed, { n: number(value) }),
          time: readingTime(value * 60, lang),
        }[metric];
  const when = (date: string | null) => {
    if (!date) return c.neverRead;
    const days = Math.round(
      (dateAt(currentDate).getTime() - dateAt(date).getTime()) / 86400000,
    );
    return fill(c.lastRead, {
      when:
        days <= 0
          ? c.whenToday
          : days === 1
            ? c.whenYesterday
            : fill(c.whenDaysAgo, { n: days }),
    });
  };
  const detail = (stats: MemberStats | null) => {
    if (!stats) return c.noStats;
    const passage =
      stats.current &&
      referenceLabel(stats.current, bookNames(lang) as string[] | undefined);
    return [
      ...(passage ? [fill(c.currentlyAt, { passage })] : []),
      when(stats.lastRead),
    ].join(" · ");
  };
  const shared = group.members.flatMap((m) => (m.stats ? [m.stats] : []));
  const count = group.members.length + group.hiddenCount;
  return (
    <div className="group-card">
      <h3>{group.name}</h3>
      <p className="fineprint">
        {count === 1 ? c.memberOne : fill(c.members, { count })}
        {group.hiddenCount > 0 &&
          ` · ${fill(c.hiddenCount, { count: group.hiddenCount })}`}
      </p>
      {!group.me.visible && <p className="notice">{c.hiddenNotice}</p>}
      <ol className="group-ranking">
        {ranking(group.members, metric).map(({ member, value, place }) => {
          const percent =
            member.stats &&
            (member.stats.progress === undefined
              ? (member.stats.chapters / member.stats.total) * 100
              : member.stats.progress / 100);
          return (
            <li key={member.memberId} className={member.me ? "me" : undefined}>
              <span className="group-place">{place ?? ""}</span>
              <span className="group-member">
                <strong>
                  {member.name}
                  {member.me && ` (${c.you})`}
                  {member.owner && <Star size={13} aria-label={c.owner} />}
                </strong>
                <small>{detail(member.stats)}</small>
                {percent !== null && (
                  <span className="group-bar" aria-hidden="true">
                    <span style={{ width: `${Math.min(100, percent)}%` }} />
                  </span>
                )}
              </span>
              <span className="group-value">{format(value)}</span>
              {group.owner && !member.me && (
                <button
                  className="icon-button"
                  disabled={busy}
                  aria-label={`${c.remove}: ${member.name}`}
                  title={c.remove}
                  onClick={() =>
                    onConfirm({
                      title: c.remove,
                      body: fill(c.removeText, { name: member.name }),
                      action: () =>
                        readingGroups.remove(group.id, member.memberId),
                    })
                  }
                >
                  <X size={16} />
                </button>
              )}
            </li>
          );
        })}
      </ol>
      {shared.length > 1 && (
        <p className="fineprint">
          {fill(c.together, {
            chapters: number(shared.reduce((n, s) => n + s.chapters, 0)),
            week: number(shared.reduce((n, s) => n + s.weekChapters, 0)),
          })}
        </p>
      )}
      <button className="secondary" onClick={onInvite}>
        <UserPlus size={17} />
        {c.invite}
      </button>
      <div className="group-actions">
        <button
          className="text-button"
          disabled={busy}
          onClick={() =>
            void readingGroups.setVisible(group.id, !group.me.visible)
          }
        >
          {group.me.visible ? c.hideMe : c.showMe}
        </button>
        {group.owner && (
          <button
            className="text-button"
            disabled={busy}
            onClick={() =>
              onConfirm({
                title: c.newCode,
                body: c.newCodeText,
                action: () => readingGroups.newCode(group.id),
              })
            }
          >
            {c.newCode}
          </button>
        )}
        <button
          className="text-button danger"
          disabled={busy}
          onClick={() =>
            onConfirm({
              title: c.leave,
              body: c.leaveText,
              action: () => readingGroups.leave(group.id),
            })
          }
        >
          {c.leave}
        </button>
      </div>
    </div>
  );
}

function GroupDialog({
  mode,
  stats,
  lang,
  onClose,
  onCreated,
}: {
  mode: "create" | "join" | "rename";
  stats: MemberStats;
  lang: Lang;
  onClose: () => void;
  onCreated: (group: ReadingGroup) => void;
}) {
  const c = communityText(lang),
    t = text(lang),
    view = useReadingGroups();
  const [value, setValue] = useState(() =>
      mode === "join" ? (linkedCode("gruppe") ?? "") : "",
    ),
    [name, setName] = useState(
      view.name || (deviceSync.view.account?.name ?? ""),
    ),
    [error, setError] = useState("");
  useEffect(clearLinkedCode, []);
  const title = {
    create: c.createTitle,
    join: c.joinTitle,
    rename: c.yourName,
  }[mode];
  return (
    <Dialog open onOpenChange={(open) => !open && !view.loading && onClose()}>
      <DialogContent>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{c.groupsPrivacy}</DialogDescription>
        <form
          className="dialog-form"
          onSubmit={async (event) => {
            event.preventDefault();
            setError("");
            let done: unknown;
            if (mode === "join") {
              const code = parseCode(value);
              if (!code) return setError(c.codeInvalid);
              done = await readingGroups.join(code, name, stats);
            } else if (mode === "create") {
              const group = await readingGroups.create(value, name, stats);
              if (group) onCreated(group);
              done = group;
            } else done = await readingGroups.rename(name, stats);
            if (done) onClose();
            else
              setError(groupErrorText(lang, readingGroups.view.error, false));
          }}
        >
          {mode !== "rename" && (
            <>
              <label htmlFor="group-value">
                {mode === "create" ? c.groupNameLabel : c.codeLabel}
              </label>
              <input
                id="group-value"
                required
                className={mode === "join" ? "code-input" : undefined}
                maxLength={mode === "create" ? 60 : 200}
                autoComplete="off"
                autoCapitalize={mode === "join" ? "characters" : "sentences"}
                spellCheck={mode === "create"}
                placeholder={mode === "create" ? c.groupNameHint : "ABCD-EFGH"}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </>
          )}
          <label htmlFor="group-member-name">{c.yourName}</label>
          <input
            id="group-member-name"
            required
            maxLength={40}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <p className="fineprint">{c.yourNameHelp}</p>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="wizard-actions">
            <button type="button" className="secondary" onClick={onClose}>
              {t.cancel}
            </button>
            <button
              className="primary"
              disabled={
                view.loading ||
                !name.trim() ||
                (mode !== "rename" && !value.trim())
              }
            >
              {view.loading
                ? c.groupsLoading
                : mode === "create"
                  ? c.createGroup
                  : mode === "join"
                    ? c.joinGroup
                    : t.save}
            </button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function InviteDialog({
  group,
  lang,
  onClose,
}: {
  group: ReadingGroup;
  lang: Lang;
  onClose: () => void;
}) {
  const c = communityText(lang),
    [copied, setCopied] = useState(false);
  const message = fill(c.inviteMessage, {
    name: group.name,
    code: group.code,
    link: inviteLink(group.code),
  });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogTitle>{fill(c.inviteTitle, { name: group.name })}</DialogTitle>
        <DialogDescription>{c.inviteHelp}</DialogDescription>
        <output className="code-display">{group.code}</output>
        {"share" in navigator && (
          <button
            className="primary"
            onClick={() =>
              void navigator.share({ text: message }).catch(() => {})
            }
          >
            <Share2 size={17} />
            {c.share}
          </button>
        )}
        <button
          className="secondary"
          onClick={async () => setCopied(await copyText(group.code))}
        >
          <Copy size={17} />
          {copied ? c.copied : c.copyCode}
        </button>
      </DialogContent>
    </Dialog>
  );
}
