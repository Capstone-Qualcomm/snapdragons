import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { ago, ErrorBanner, Stat } from "../../components/ui";
import { api } from "../../lib/api";
import { lastRefresh, refreshes } from "../Cluster/cluster";
import type { ClusterState } from "../Cluster/cluster";
import { signInError } from "./Connections";
import { rank, rankOnBoards, rankWithGcp, rankingSignature, toItems } from "./rank";
import type { Item } from "./rank";
import type { Refresh, Source, SourceName } from "./sources";
import { titles } from "./sources";
import { isWaiting, sampleItems, TasksPanel, textOf, useDone } from "./Today";
import type { Reminder } from "./Today";

// How long Today waits for a refresh before loading the sources itself. tests/integration/boards.test.ts checks a refresh
// with a board dying mid-fetch finishes well inside it.
// ponytail: a fixed wait; follow the job's progress instead if refreshes on the boards get slower.
const REFRESH_WAIT_MS = 30_000;
// How often Today refreshes while someone is looking at it.
const REFRESH_EVERY_MS = 5 * 60_000;

const off = (source: Source<any>) => ["unconfigured", "disconnected", "disabled"].includes(source.status);

// Today: your Slack, Jira, GitHub, Outlook and Teams work in one ranked table, with the numbers that matter above it.
// It stays mounted while another page is open, so an open Jira edit survives; active is whether it is on screen.
export function TodayPage({ sources, cluster, failed, offset, active }: { sources: Source<any>[]; cluster: ClusterState | null; failed: boolean; offset: number; active: boolean }) {
  const [slack, jira, github, outlook, teams] = sources;
  const { isDone, markDone, undo } = useDone();
  const sourceItems = useMemo(() => toItems({ slack: slack.items, jira: jira.items, github: github.items, outlook: outlook.items, teams: teams.items }), [slack.items, jira.items, github.items, outlook.items, teams.items]);
  const signature = rankingSignature(sourceItems);
  const syncingSources = sources.some((source) => source.syncing);
  // The refresh every list on the page came from, if they all came from one. The boards ranked what they
  // loaded, so their order fits the page only then: a list the page loaded or kept itself may have changed
  // an item without changing its key.
  const listJobs = new Set([slack, jira, github, outlook, teams].filter((source) => source.items.length).map((source) => source.boardJob ?? null));
  const listsJob = listJobs.size === 1 ? [...listJobs][0] : null;
  const [ranking, setRanking] = useState<{ signature: string; items: Item[]; mode: "local" | "updating" | "gcp" | "boards" }>({ signature: "", items: [], mode: "local" });
  // The refresh whose lists the page is showing, so the ranking its boards made can be used for them.
  const rankedJob = useRef<string | null>(null);
  const requestedSignature = useRef("");
  const rankingRequest = useRef(0);
  const [jobId, setJobId] = useState<string | null>(null);
  // When this page started following jobId.
  const followedAt = useRef(0);
  const [signInErrors, setSignInErrors] = useState<string[]>([]);
  const [handledOutlookIds, setHandledOutlookIds] = useState<Set<string>>(() => new Set());
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [reminderError, setReminderError] = useState("");
  const reminderRevision = useRef(0);
  const lastRefreshAt = useRef(Date.now());

  const loadReminders = useCallback(async () => {
    const revision = ++reminderRevision.current;
    const result = await api<{ reminders: Reminder[] }>("/api/cluster/reminders");
    if (revision === reminderRevision.current) setReminders(result.reminders);
  }, []);

  const saveReminder = useCallback(async (item: Item, dueAt: number) => {
    if (item.source !== "slack" && item.source !== "outlook" && item.source !== "teams") return;
    setReminderError("");
    try {
      const result = await api<{ reminder: Reminder }>("/api/cluster/reminders", {
        source: item.source,
        messageId: item.data.id,
        title: textOf(item).slice(0, 600),
        from: item.data.from,
        url: item.data.url,
        dueAt,
      });
      reminderRevision.current++;
      setReminders((current) => [...current.filter((reminder) => reminder.id !== result.reminder.id), result.reminder]);
      window.dispatchEvent(new Event("reminders-updated"));
    } catch (cause) { setReminderError((cause as Error).message); }
  }, []);

  const clearReminder = useCallback(async (id: string) => {
    setReminderError("");
    try {
      await api("/api/cluster/reminders/clear", { id });
      reminderRevision.current++;
      setReminders((current) => current.filter((reminder) => reminder.id !== id));
      window.dispatchEvent(new Event("reminders-updated"));
    } catch (cause) { setReminderError((cause as Error).message); }
  }, []);

  const clearReminderForMessage = useCallback(async (source: "slack" | "outlook" | "teams", messageId: string) => {
    const id = `${source}:${messageId}`;
    if (reminders.some((reminder) => reminder.id === id)) await clearReminder(id);
  }, [clearReminder, reminders]);

  const rescheduleReminder = useCallback(async (reminder: Reminder, dueAt: number) => {
    setReminderError("");
    try {
      const result = await api<{ reminder: Reminder }>("/api/cluster/reminders", { ...reminder, dueAt });
      reminderRevision.current++;
      setReminders((current) => current.map((entry) => entry.id === reminder.id ? result.reminder : entry));
      window.dispatchEvent(new Event("reminders-updated"));
    } catch (cause) { setReminderError((cause as Error).message); }
  }, []);

  useEffect(() => {
    if (!active) return;
    const refreshReminders = () => {
      if (document.visibilityState === "visible") void loadReminders().catch(() => {});
    };
    refreshReminders();
    const timer = setInterval(refreshReminders, 30_000);
    document.addEventListener("visibilitychange", refreshReminders);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshReminders);
    };
  }, [active, loadReminders]);

  useEffect(() => {
    if (syncingSources) return;
    // A refresh that brought back the same list keeps its ranking, so the boards' order is not needed.
    if (requestedSignature.current === signature) {
      rankedJob.current = null;
      return;
    }
    requestedSignature.current = signature;
    const request = ++rankingRequest.current;
    const local = rank(sourceItems);
    if (!sourceItems.length) {
      setRanking({ signature, items: local, mode: "local" });
      return;
    }
    setRanking({ signature, items: local, mode: "updating" });
    const job = rankedJob.current && rankedJob.current === listsJob ? rankedJob.current : null;
    rankedJob.current = null;
    const ranked = job
      ? rankOnBoards(sourceItems, job).then((items) => ({ items, mode: "boards" as const }), () => rankWithGcp(sourceItems).then((items) => ({ items, mode: "gcp" as const })))
      : rankWithGcp(sourceItems).then((items) => ({ items, mode: "gcp" as const }));
    void ranked.then(({ items, mode }) => {
      if (request === rankingRequest.current) setRanking({ signature, items, mode });
    }).catch(() => {
      if (request === rankingRequest.current) {
        setRanking({ signature, items: local, mode: "local" });
        // A later completed refresh can retry a failed GCP request.
        requestedSignature.current = "";
      }
    });
  }, [sourceItems, signature, syncingSources, listsJob]);

  const ranked = (ranking.signature === signature ? ranking.items : rank(sourceItems))
    .filter((item) => item.source !== "outlook" || !handledOutlookIds.has(item.data.id));
  const rankingMode = ranking.signature === signature ? ranking.mode : "local";
  const open = ranked.filter((item) => !isDone(item));
  const cleared = ranked.filter(isDone);
  // A visitor with no source connected sees sample rows, never counted as real work.
  const sample = sources.every(off);
  const loading = !sample && open.length === 0 && sources.some((source) => source.status === "loading");
  // The all-clear needs every source that is on to have answered.
  const checked = sources.every((source) => off(source) || source.status === "ready");

  // The refresh this page asked the cluster for, and how far along it is.
  const job = cluster?.jobs.find((candidate) => candidate.id === jobId);
  const steps = cluster?.tasks.filter((task) => task.job === jobId) ?? [];
  const jobProgress = steps.length ? steps.reduce((sum, task) => sum + task.progress, 0) / steps.length : 0;
  // An unreachable cluster leaves its last state behind; it must not hold up the sources' own syncs.
  const jobRunning = Boolean(job && job.doneAt === null && cluster?.orchestrator && !failed);
  const [starting, setStarting] = useState(false);
  const busy = sources.some((source) => source.syncing) || jobRunning || starting;

  // Whether the cluster took the job. Following starts before the job is asked for, so no board can load a source before it.
  const startJob = useCallback(() => {
    followedAt.current = Date.now();
    return api<{ job?: { id: string } }>("/api/cluster/refresh", {}).then(({ job }) => { setJobId(job?.id ?? null); return Boolean(job); }, () => false);
  }, []);

  const reloadAll = useCallback((refresh?: Refresh) => {
    void slack.reload(refresh);
    void jira.reload(refresh);
    void github.reload(refresh);
    void outlook.reload(refresh);
    void teams.reload(refresh);
  }, [github.reload, jira.reload, outlook.reload, slack.reload, teams.reload]);

  // The boards load every source, and the effect below shows their lists once the job is done.
  // Without a cluster to take the job, the sources load themselves.
  const refresh = useCallback(() => {
    if (busy) return;
    lastRefreshAt.current = Date.now();
    if (failed || !cluster?.orchestrator) return reloadAll();
    setStarting(true);
    void startJob().then((started) => {
      setStarting(false);
      if (!started) reloadAll();
    });
  }, [busy, failed, cluster?.orchestrator, startJob, reloadAll]);

  // When the job this page follows is over, show what its boards loaded. A cluster that went away
  // mid-refresh has nothing to give, so the sources load themselves. Either way the page stops
  // following the job, so a cluster that comes back with it still unfinished does not hold up Refresh.
  useEffect(() => {
    if (!jobId) return;
    const done = Boolean(job?.doneAt);
    if (done || failed || !cluster?.orchestrator) {
      setJobId(null);
      rankedJob.current = done ? jobId : null;
      return reloadAll(done ? { job: jobId, since: followedAt.current } : undefined);
    }
    // A job can also be slow without the cluster going away, say a source that takes its time to answer.
    const timer = setTimeout(() => {
      setJobId(null);
      reloadAll();
    }, followedAt.current + REFRESH_WAIT_MS - Date.now());
    return () => clearTimeout(timer);
  }, [jobId, job?.doneAt, failed, cluster?.orchestrator, reloadAll]);

  const deleteOutlook = useCallback(async (messageId: string) => {
    await api(`/api/outlook/messages/${encodeURIComponent(messageId)}/delete`, {});
    // Graph can briefly return a just-updated message in a list response. Hide it
    // once the action succeeds and keep it hidden until a later sync confirms it is gone.
    setHandledOutlookIds((current) => new Set(current).add(messageId));
    await outlook.reload();
  }, [outlook.reload]);

  const replyToOutlook = useCallback(async (messageId: string, comment: string) => {
    const result = await api<{ markedRead: boolean }>(`/api/outlook/messages/${encodeURIComponent(messageId)}/reply`, { comment });
    void clearReminderForMessage("outlook", messageId).catch(() => {});
    if (result.markedRead) setHandledOutlookIds((current) => new Set(current).add(messageId));
    await outlook.reload();
    return result.markedRead;
  }, [clearReminderForMessage, outlook.reload]);

  const sendSlackMessage = useCallback(async (messageId: string, text: string) => {
    const result = await api<{ markedRead: boolean }>(`/api/slack/messages/${encodeURIComponent(messageId)}/message`, { text });
    void clearReminderForMessage("slack", messageId).catch(() => {});
    await slack.reload();
    return result.markedRead;
  }, [clearReminderForMessage, slack.reload]);

  const sendTeamsMessage = useCallback(async (messageId: string, text: string) => {
    await api(`/api/teams/messages/${encodeURIComponent(messageId)}/message`, { text });
    void clearReminderForMessage("teams", messageId).catch(() => {});
    await teams.reload();
  }, [clearReminderForMessage, teams.reload]);

  useEffect(() => {
    const currentIds = new Set(outlook.items.map((item) => item.id));
    setHandledOutlookIds((current) => {
      const remaining = new Set([...current].filter((id) => currentIds.has(id)));
      return remaining.size === current.size ? current : remaining;
    });
  }, [outlook.items]);

  useEffect(() => {
    const reloadJira = () => { void jira.reload(); };
    window.addEventListener("jira-issue-updated", reloadJira);
    return () => window.removeEventListener("jira-issue-updated", reloadJira);
  }, [jira.reload]);

  useEffect(() => {
    const deleted = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (id) setHandledOutlookIds((current) => new Set(current).add(id));
    };
    window.addEventListener("outlook-message-deleted", deleted);
    return () => window.removeEventListener("outlook-message-deleted", deleted);
  }, []);

  // Opening Today is a refresh too: the sources load on their own, and the cluster gets a job,
  // unless one is already running for Today to follow, the cluster finished one less than
  // REFRESH_EVERY_MS ago (say with auto refresh on), or the boards are busy with an Assistant job.
  // ponytail: when it does get a job, each source is loaded twice, once by the page and once by the boards.
  const followed = useRef(false);
  useEffect(() => {
    if (followed.current || !cluster || !active) return;
    followed.current = true;
    const running = refreshes(cluster.jobs).find((candidate) => candidate.doneAt === null);
    const finished = lastRefresh(cluster);
    const recent = finished && cluster.now - finished.doneAt! < REFRESH_EVERY_MS;
    if (running) {
      followedAt.current = Date.now();
      setJobId(running.id);
    } else if (!recent && !cluster.jobs.some((candidate) => candidate.plan && candidate.doneAt === null)) void startJob();
  }, [cluster, active, startJob]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const errors = (Object.keys(titles) as SourceName[]).flatMap((name) => signInError(titles[name], params.get(name) ?? "") ?? []);
    if ((Object.keys(titles) as SourceName[]).some((name) => params.has(name))) window.history.replaceState({}, "", window.location.pathname);
    setSignInErrors(errors);
  }, []);

  // Refresh again after REFRESH_EVERY_MS, but only while someone is looking, and on coming back to Today.
  useEffect(() => {
    if (!active) return;
    function refreshIfDue() {
      if (document.visibilityState === "visible" && Date.now() - lastRefreshAt.current >= REFRESH_EVERY_MS) refresh();
    }
    refreshIfDue();
    const timer = setInterval(refreshIfDue, 30_000);
    document.addEventListener("visibilitychange", refreshIfDue);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfDue);
    };
  }, [active, refresh]);

  useEffect(() => {
    if (!active) return;
    function onKey(event: KeyboardEvent) {
      const typing = event.target instanceof HTMLElement && event.target.closest("input, textarea, select");
      if (event.key === "r" && !typing && !event.metaKey && !event.ctrlKey) refresh();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, refresh]);

  // With nothing connected the table shows sample rows, so the cards count those, marked Sample.
  const items = loading ? null : sample ? sampleItems() : open;
  const waiting = items?.filter(isWaiting).length ?? 0;
  const tag = sample ? "Sample" : undefined;
  const connected = sources.filter((source) => source.status === "ready").length;
  // Until every source has answered once, the counts are not known yet.
  const checking = sources.some((source) => source.status === "loading");
  const missing = "Loading your sources…";
  const last = lastRefresh(cluster);
  const now = Date.now() + offset;

  return (
    <div className="page" hidden={!active}>
      <header className="page-head">
        <div className="page-title">
          <h1>Today</h1>
          <p className="lede">Your Slack, Jira, GitHub, Outlook and Teams work, ranked by what needs you first.</p>
        </div>
        <button
          className={busy ? "button primary refresh-button is-busy" : "button primary refresh-button"}
          type="button"
          onClick={refresh}
          disabled={busy}
          aria-keyshortcuts="r"
          style={{ "--done": jobRunning ? jobProgress : 0 } as CSSProperties}
        >
          <span>{busy ? "Refreshing" : "Refresh"}</span>
        </button>
      </header>

      {signInErrors.map((message) => <ErrorBanner key={message} message={message} />)}
      {reminderError && <ErrorBanner message={reminderError} />}
      {sources.map((source) => source.status === "error" && <ErrorBanner key={source.name} message={`${source.title}: ${source.error}`} onRetry={() => void source.reload()} />)}

      <ul className="stats is-4" aria-label="Summary">
        <Stat label="Open tasks" value={items ? String(items.length) : "—"} tag={tag} note={sample ? "Until a source is connected" : items ? "From Slack, Jira, GitHub, Outlook and Teams" : missing} />
        <Stat label="Waiting on you" value={items ? String(waiting) : "—"} tag={tag} note={sample ? "Counted in the sample rows" : items ? "Direct messages and chats, pull requests and unread email" : missing} tone={waiting && !sample ? "is-ember" : ""} />
        <Stat label="Sources connected" value={checking ? "—" : `${connected} / ${sources.length}`} note={checking ? "Loading your sources…" : connected === sources.length ? "All five sources connected" : "Connect the rest on Connections"} />
        <Stat
          label="Last refresh"
          value={last ? `${((last.doneAt! - last.queuedAt) / 1000).toFixed(1)} s` : "—"}
          note={failed ? "Cluster not reachable" : jobRunning ? `Refreshing now, ${Math.round(jobProgress * 100)}% done` : last ? `On ${last.nodes} ${last.nodes === 1 ? "board" : "boards"}, ${ago(now - last.doneAt!)}` : "None finished yet"}
        />
      </ul>

      <div className="page-body">
        <TasksPanel items={open} cleared={cleared} reminders={reminders} loading={loading} sample={sample} checked={checked} rankingMode={rankingMode} onDone={markDone} onUndo={undo} onSaved={jira.reload} onOutlookAction={deleteOutlook} onOutlookReply={replyToOutlook} onSlackMessage={sendSlackMessage} onTeamsMessage={sendTeamsMessage} onRemind={saveReminder} onClearReminder={clearReminder} onRescheduleReminder={rescheduleReminder} />
      </div>
    </div>
  );
}
