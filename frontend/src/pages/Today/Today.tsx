import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { RelativeTime, SkeletonRows, SourceLogo } from "../../components/ui";
import { api } from "../../lib/api";
import { appPath } from "../../lib/urls";
import { JiraEditor } from "./JiraEditor";
import { GitHubCommentEditor } from "./GitHubCommentEditor";
import { rank, score } from "./rank";
import type { Item } from "./rank";
import { titles } from "./sources";
import type { SourceName } from "./sources";
import "./Today.css";

const DONE_KEY = "continuum-done";

// What was marked done, kept in this browser. An item counts as done only
// until it changes again, so a new reply brings it back.
export function useDone() {
  const [done, setDone] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(DONE_KEY) ?? "[]");
      return Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : [];
    } catch {
      return [];
    }
  });
  const update = (next: string[]) => {
    // ponytail: keeps the newest 300; old items that no longer come back are not worth more
    const kept = next.slice(-300);
    setDone(kept);
    try {
      localStorage.setItem(DONE_KEY, JSON.stringify(kept));
    } catch {
      // Done still works for this visit.
    }
  };
  useEffect(() => {
    const sync = () => {
      try {
        const saved: unknown = JSON.parse(localStorage.getItem(DONE_KEY) ?? "[]");
        setDone(Array.isArray(saved) ? saved.filter((key) => typeof key === "string") : []);
      } catch { setDone([]); }
    };
    window.addEventListener("today-done-updated", sync);
    return () => window.removeEventListener("today-done-updated", sync);
  }, []);
  const id = (item: Item) => `${item.key}@${item.at}`;
  return {
    isDone: (item: Item) => done.includes(id(item)),
    markDone: (item: Item) => update([...done, id(item)]),
    undo: (item: Item) => update(done.filter((key) => key !== id(item))),
  };
}

// Someone is waiting on you: a direct message, pull request or unread email.
export const isWaiting = (item: Item) => score(item) >= 4;

type Sort = "rank" | "source" | "updated";
const sorts: Array<{ value: Sort; label: string }> = [
  { value: "rank", label: "#" },
  { value: "source", label: "Source" },
  { value: "updated", label: "Updated" },
];

export type Reminder = { id: string; source: "slack" | "outlook" | "teams"; messageId: string; title: string; from: string; url: string; dueAt: number; createdAt: number };

function ReminderMenu({ label, onSelect }: { label: string; onSelect: (dueAt: number) => void }) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLSpanElement>(null);
  const now = Date.now();
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);
  return (
    <span className="remind-menu" ref={menu}>
      <button className="button small" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{label}</button>
      {open && <span className="remind-options" role="group" aria-label="Choose reminder time">
        <button type="button" onClick={() => { onSelect(Date.now() + 5_000); setOpen(false); }}>In 5 seconds <span className="remind-demo-label">(demo)</span></button>
        <button type="button" onClick={() => { onSelect(now + 60 * 60_000); setOpen(false); }}>In 1 hour</button>
        <button type="button" onClick={() => { onSelect(now + 3 * 60 * 60_000); setOpen(false); }}>In 3 hours</button>
        <button type="button" onClick={() => { onSelect(tomorrow.getTime()); setOpen(false); }}>Tomorrow at 9 AM</button>
      </span>}
    </span>
  );
}

// Today's work as a table: ranked, filterable by source, sortable by rank,
// source or time. With nothing connected it shows sample rows, marked as such.
export function TasksPanel({ items, cleared, reminders, loading, sample, checked, rankingMode, onDone, onUndo, onSaved, onOutlookAction, onOutlookReply, onSlackMessage, onTeamsMessage, onRemind, onClearReminder, onRescheduleReminder }: {
  items: Item[];
  cleared: Item[];
  reminders: Reminder[];
  loading: boolean;
  sample: boolean;
  rankingMode: "local" | "updating" | "gcp" | "boards";
  // Every source that is on loaded, so an empty list really is empty.
  checked: boolean;
  onDone: (item: Item) => void;
  onUndo: (item: Item) => void;
  onSaved: () => Promise<void>;
  onOutlookAction: (messageId: string) => Promise<void>;
  onOutlookReply: (messageId: string, comment: string) => Promise<boolean>;
  onSlackMessage: (messageId: string, text: string) => Promise<boolean>;
  onTeamsMessage: (messageId: string, text: string) => Promise<void>;
  onRemind: (item: Item, dueAt: number) => Promise<void>;
  onClearReminder: (id: string) => Promise<void>;
  onRescheduleReminder: (reminder: Reminder, dueAt: number) => Promise<void>;
}) {
  const [filter, setFilter] = useState<SourceName | "all">("all");
  const [sort, setSort] = useState<Sort>("rank");
  const shown = sample ? rank(sampleItems()) : items;
  const ranked = shown.map((item, index) => ({ item, rank: index + 1 }));
  // Rows the filter leaves out stay mounted, hidden, so an open Jira edit keeps its draft.
  const shows = (item: Item) => filter === "all" || item.source === filter;
  const rows = ranked.sort((a, b) => (sort === "updated" ? b.item.at - a.item.at : sort === "source" ? titles[a.item.source].localeCompare(titles[b.item.source]) || a.rank - b.rank : a.rank - b.rank));
  const empty = !rows.some(({ item }) => shows(item));
  const count = (name: SourceName) => shown.filter((item) => item.source === name).length;

  return (
    <section className="panel tasks" id="tasks" aria-labelledby="tasks-title">
      <header className="panel-head">
        <h2 id="tasks-title">Today's tasks</h2>
        {sample && <span className="badge is-sample">Sample data</span>}
        {!sample && <span className="badge">{rankingMode === "updating" ? "Updating ranking…" : rankingMode === "boards" ? "Ranked on the boards" : rankingMode === "gcp" ? "GCP ranked" : "Local ranking"}</span>}
        <div className="chips" role="group" aria-label="Filter by source">
          <button className="chip-button" type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            All <span className="count">{shown.length}</span>
          </button>
          {(["slack", "jira", "github", "outlook", "teams"] as SourceName[]).map((name) => (
            <button className="chip-button" type="button" key={name} aria-pressed={filter === name} onClick={() => setFilter(name)}>
              <SourceLogo name={name} />
              {titles[name]} <span className="count">{count(name)}</span>
            </button>
          ))}
        </div>
      </header>
      {sample && (
        <p className="panel-note">
          These rows are examples. <a href={appPath("connections")} data-page="connections">Connect Slack, Jira, GitHub, Outlook or Teams</a> to see your own.
        </p>
      )}

      {loading ? (
        <SkeletonRows count={5} />
      ) : (
        <>
          {empty && <p className="panel-empty">{items.length ? "Nothing from this source." : checked ? "Nothing waiting. You are all caught up." : "Nothing to show, but a source could not be loaded."}</p>}
          {rows.length > 0 && (
            <table className="table tasks-table" aria-label={sample ? "Sample tasks" : "Today"} hidden={empty}>
              <thead>
                <tr>
                  <th className="col-done"><span className="sr-only">Done</span></th>
                  {sorts.slice(0, 2).map((column) => <SortHeader key={column.value} column={column} sort={sort} setSort={setSort} />)}
                  <th>Item</th>
                  <th>From</th>
                  <th>Status</th>
                  <SortHeader column={sorts[2]} sort={sort} setSort={setSort} />
                  <th className="col-action"><span className="sr-only">Action</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ item, rank }) => <Row key={item.key} item={item} rank={rank} sample={sample} hidden={!shows(item)} reminder={item.source === "slack" || item.source === "outlook" || item.source === "teams" ? reminders.find((reminder) => reminder.id === `${item.source}:${item.data.id}`) : undefined} onDone={() => onDone(item)} onSaved={onSaved} onOutlookAction={onOutlookAction} onOutlookReply={onOutlookReply} onSlackMessage={onSlackMessage} onTeamsMessage={onTeamsMessage} onRemind={onRemind} />)}
              </tbody>
            </table>
          )}
        </>
      )}

      {reminders.length > 0 && (
        <section className="reminders" aria-labelledby="reminders-title">
          <h3 id="reminders-title">Reminders <span className="count">{reminders.length}</span></h3>
          <ul>
            {[...reminders].sort((a, b) => a.dueAt - b.dueAt).map((reminder) => (
              <li key={reminder.id}>
                <span className="reminder-due">{reminder.dueAt <= Date.now() ? "Due now" : new Date(reminder.dueAt).toLocaleString()}</span>
                <SourceLogo name={reminder.source} />
                <span className="reminder-copy"><strong>{reminder.from}</strong><span>{reminder.title}</span></span>
                {reminder.url && <a className="button small quiet" href={reminder.url} target="_blank" rel="noreferrer">Open message</a>}
                <button className="button small" type="button" onClick={() => void onClearReminder(reminder.id)}>Done</button>
                <ReminderMenu label="Reschedule" onSelect={(dueAt) => void onRescheduleReminder(reminder, dueAt)} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {cleared.length > 0 && (
        <details className="done-list">
          <summary>
            Done today <span className="count">{cleared.length}</span>
          </summary>
          <ul>
            {cleared.map((item) => (
              <li key={item.key}>
                <SourceLogo name={item.source} />
                <span className="what">{textOf(item)}</span>
                <button className="button small" type="button" onClick={() => onUndo(item)}>Undo</button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function SortHeader({ column, sort, setSort }: { column: { value: Sort; label: string }; sort: Sort; setSort: (sort: Sort) => void }) {
  const on = sort === column.value;
  return (
    <th className={`col-${column.value}`} aria-sort={on ? (column.value === "updated" ? "descending" : "ascending") : undefined}>
      <button className="sort-button" type="button" onClick={() => setSort(column.value)} aria-label={`Sort by ${column.value === "rank" ? "rank" : column.label.toLowerCase()}`}>
        {column.label}
        <span aria-hidden="true">{on ? (column.value === "updated" ? "↓" : "↑") : ""}</span>
      </button>
    </th>
  );
}

export function textOf(item: Item) {
  switch (item.source) {
    case "slack": return item.data.text;
    case "jira": return item.data.summary;
    case "github": return item.data.title;
    case "outlook": return item.data.subject;
    case "teams": return item.data.text;
  }
}

type OutlookThreadMessage = { id: string; from: string; subject: string; receivedAt: string; content: string };
type SlackContextMessage = { id: string; from: string; sentAt: string; text: string };

function Row({ item, rank, sample, hidden, reminder, onDone, onSaved, onOutlookAction, onOutlookReply, onSlackMessage, onTeamsMessage, onRemind }: { item: Item; rank: number; sample: boolean; hidden: boolean; reminder?: Reminder; onDone: () => void; onSaved: () => Promise<void>; onOutlookAction: (messageId: string) => Promise<void>; onOutlookReply: (messageId: string, comment: string) => Promise<boolean>; onSlackMessage: (messageId: string, text: string) => Promise<boolean>; onTeamsMessage: (messageId: string, text: string) => Promise<void>; onRemind: (item: Item, dueAt: number) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [githubPosting, setGithubPosting] = useState(false);
  const [replying, setReplying] = useState(false);
  const [replyDraft, setReplyDraft] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyStatus, setReplyStatus] = useState({ text: "", isError: false });
  const [thread, setThread] = useState<{ messages: OutlookThreadMessage[] | null; loading: boolean; error: string }>({ messages: null, loading: false, error: "" });
  const [outlookBusy, setOutlookBusy] = useState(false);
  const [outlookError, setOutlookError] = useState("");
  const [slackReplying, setSlackReplying] = useState(false);
  const [slackContext, setSlackContext] = useState<{ messages: SlackContextMessage[] | null; loading: boolean; error: string }>({ messages: null, loading: false, error: "" });
  const [slackDraft, setSlackDraft] = useState("");
  const [slackBusy, setSlackBusy] = useState(false);
  const [slackStatus, setSlackStatus] = useState({ text: "", isError: false });
  const [teamsReplying, setTeamsReplying] = useState(false);
  const [teamsDraft, setTeamsDraft] = useState("");
  const [teamsBusy, setTeamsBusy] = useState(false);
  const [teamsStatus, setTeamsStatus] = useState({ text: "", isError: false });
  const editorId = `edit-${item.key}`;
  const link = sample ? undefined : item.data.url;

  async function deleteOutlook() {
    if (item.source !== "outlook") return;
    if (!window.confirm("Delete this email? You can find it in Outlook's Deleted Items.")) return;
    setOutlookBusy(true);
    setOutlookError("");
    try {
      await onOutlookAction(item.data.id);
    } catch (cause) {
      setOutlookError((cause as Error).message);
    } finally {
      setOutlookBusy(false);
    }
  }

  async function sendOutlookReply() {
    if (item.source !== "outlook" || !replyDraft.trim()) return;
    setReplyBusy(true);
    setReplyStatus({ text: "", isError: false });
    try {
      const markedRead = await onOutlookReply(item.data.id, replyDraft);
      setReplyDraft("");
      setReplying(false);
      setReplyStatus({ text: markedRead ? "Reply sent." : "Reply sent, but Outlook could not mark the email as read.", isError: !markedRead });
    } catch (cause) {
      setReplyStatus({ text: (cause as Error).message, isError: true });
    } finally {
      setReplyBusy(false);
    }
  }

  async function loadOutlookThread() {
    if (item.source !== "outlook" || thread.loading || thread.messages) return;
    setThread({ messages: null, loading: true, error: "" });
    try {
      const result = await api<{ messages: OutlookThreadMessage[] }>(`/api/outlook/messages/${encodeURIComponent(item.data.id)}/thread`);
      setThread({ messages: result.messages, loading: false, error: "" });
    } catch (cause) {
      setThread({ messages: null, loading: false, error: (cause as Error).message });
    }
  }

  async function sendSlackMessage() {
    if (item.source !== "slack" || !slackDraft.trim()) return;
    setSlackBusy(true);
    setSlackStatus({ text: "", isError: false });
    try {
      const markedRead = await onSlackMessage(item.data.id, slackDraft);
      setSlackDraft("");
      setSlackReplying(false);
      setSlackStatus({ text: markedRead ? "Message sent and DM marked read." : "Message sent, but Slack could not mark the DM read.", isError: !markedRead });
    } catch (cause) {
      setSlackStatus({ text: (cause as Error).message, isError: true });
    } finally {
      setSlackBusy(false);
    }
  }

  async function loadSlackContext() {
    if (item.source !== "slack" || slackContext.loading || slackContext.messages) return;
    setSlackContext({ messages: null, loading: true, error: "" });
    try {
      const result = await api<{ messages: SlackContextMessage[] }>(`/api/slack/messages/${encodeURIComponent(item.data.id)}/context`);
      setSlackContext({ messages: result.messages, loading: false, error: "" });
    } catch (cause) {
      setSlackContext({ messages: null, loading: false, error: (cause as Error).message });
    }
  }

  async function sendTeamsMessage() {
    if (item.source !== "teams" || !teamsDraft.trim()) return;
    setTeamsBusy(true);
    setTeamsStatus({ text: "", isError: false });
    try {
      await onTeamsMessage(item.data.id, teamsDraft);
      setTeamsDraft("");
      setTeamsReplying(false);
      setTeamsStatus({ text: "Message sent to Teams.", isError: false });
    } catch (cause) {
      setTeamsStatus({ text: (cause as Error).message, isError: true });
    } finally {
      setTeamsBusy(false);
    }
  }

  function toggleReply() {
    const open = !replying;
    setReplying(open);
    setReplyStatus({ text: "", isError: false });
    if (open) void loadOutlookThread();
  }

  return (
    <>
      <tr className={`task-row is-${item.source}${sample ? " is-sample" : ""}${isWaiting(item) ? " is-waiting" : ""}`} aria-label={textOf(item)} hidden={hidden}>
        <td className="col-done">
          {!sample && (
              <button className="done-button" type="button" aria-label="Done" title="Mark done" disabled={githubPosting || teamsBusy} onClick={onDone}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 8.5 2.5 2.5L12 5.5" /></svg>
            </button>
          )}
        </td>
        <td className="col-rank num">{rank}</td>
        <td className="col-source">
          <span className="source-cell"><SourceLogo name={item.source} />{titles[item.source]}</span>
        </td>
        <td className="col-item">
          {item.source === "jira" && (link ? <a className="jira-key" href={link} target="_blank" rel="noreferrer">{item.data.key}</a> : <span className="jira-key">{item.data.key}</span>)}
          {item.source === "github" && <span className="item-number">#{item.data.number}</span>}
          <span className="what">
            {item.source === "slack" ? withMentions(item.data.text) : textOf(item)}
          </span>
        </td>
        <td className="col-from">{fromOf(item)}</td>
        <td className="col-status"><Status item={item} /></td>
        <td className="col-updated num">{item.at > 0 ? <RelativeTime value={item.at} /> : "—"}</td>
        <td className="col-action">
          {sample ? null : item.source === "jira" || item.source === "github" ? (
            <>
              <button className={editing ? "button small is-on" : "button small"} type="button" disabled={item.source === "github" && githubPosting} aria-expanded={editing} aria-controls={editorId} onClick={() => setEditing(!editing)}>
                {item.source === "jira" ? "Edit" : "Comment"}
              </button>
              {link && <a className="button small quiet" href={link} target="_blank" rel="noreferrer" aria-label="Open in app" title="Open in app"><Icon name="launch" size={15} /></a>}
            </>
          ) : item.source === "outlook" ? (
            <div className="outlook-row-actions">
              <ReminderMenu label={reminder ? "Remind again" : "Remind me"} onSelect={(dueAt) => void onRemind(item, dueAt)} />
              <button className={replying ? "button small is-on" : "button small"} type="button" aria-expanded={replying} aria-controls={`${editorId}-reply`} disabled={outlookBusy || replyBusy} onClick={toggleReply}>Reply</button>
              <button className="button small outlook-icon-button is-delete" type="button" aria-label="Delete email" title="Delete email" disabled={outlookBusy} onClick={() => void deleteOutlook()}>
                <Icon name="trash" size={15} />
              </button>
              {link && <a className="button small quiet" href={link} target="_blank" rel="noreferrer" aria-label="Open in app" title="Open in app"><Icon name="launch" size={15} /></a>}
              {outlookError && <span className="outlook-action-error" role="alert">{outlookError}</span>}
              {replyStatus.text && <span className={replyStatus.isError ? "outlook-action-error" : "outlook-action-status"} role={replyStatus.isError ? "alert" : "status"}>{replyStatus.text}</span>}
            </div>
          ) : item.source === "slack" ? (
            <div className="outlook-row-actions">
              <ReminderMenu label={reminder ? "Remind again" : "Remind me"} onSelect={(dueAt) => void onRemind(item, dueAt)} />
              <button className={slackReplying ? "button small is-on" : "button small"} type="button" aria-expanded={slackReplying} aria-controls={`${editorId}-reply`} onClick={() => { const open = !slackReplying; setSlackReplying(open); setSlackStatus({ text: "", isError: false }); if (open) void loadSlackContext(); }}>Reply</button>
              {link && <a className="button small quiet" href={link} target="_blank" rel="noreferrer" aria-label="Open in app" title="Open in app"><Icon name="launch" size={15} /></a>}
              {slackStatus.text && <span className={slackStatus.isError ? "outlook-action-error" : "outlook-action-status"} role={slackStatus.isError ? "alert" : "status"}>{slackStatus.text}</span>}
            </div>
          ) : item.source === "teams" ? (
            <div className="outlook-row-actions">
              <ReminderMenu label={reminder ? "Remind again" : "Remind me"} onSelect={(dueAt) => void onRemind(item, dueAt)} />
              <button className={teamsReplying ? "button small is-on" : "button small"} type="button" aria-expanded={teamsReplying} aria-controls={`${editorId}-reply`} disabled={teamsBusy} onClick={() => { setTeamsReplying(!teamsReplying); setTeamsStatus({ text: "", isError: false }); }}>Reply</button>
              {link && <a className="button small quiet" href={link} target="_blank" rel="noreferrer" aria-label="Open in app" title="Open in app"><Icon name="launch" size={15} /></a>}
              {teamsStatus.text && <span className={teamsStatus.isError ? "outlook-action-error" : "outlook-action-status"} role={teamsStatus.isError ? "alert" : "status"}>{teamsStatus.text}</span>}
            </div>
          ) : (
            link && <a className="button small quiet" href={link} target="_blank" rel="noreferrer" aria-label="Open in app" title="Open in app"><Icon name="launch" size={15} /></a>
          )}
        </td>
      </tr>
      {(item.source === "jira" || item.source === "github") && editing && (
        <tr className="editor-row" hidden={hidden}>
          <td colSpan={8}>
            {item.source === "jira"
              ? <JiraEditor issue={item.data} id={editorId} onSaved={onSaved} onClose={() => setEditing(false)} />
              : <GitHubCommentEditor issue={item.data} id={editorId} onClose={() => setEditing(false)} onPostingChange={setGithubPosting} />}
          </td>
        </tr>
      )}
      {item.source === "outlook" && replying && (
        <tr className="editor-row outlook-reply-row" hidden={hidden}>
          <td colSpan={8}>
            <div className="jira-details outlook-reply-editor" id={`${editorId}-reply`}>
              <section className="outlook-thread" aria-label="Email conversation">
                <h3>Email conversation</h3>
                {thread.loading && <p className="outlook-thread-note" role="status">Loading conversation…</p>}
                {thread.error && <p className="outlook-thread-error" role="alert">{thread.error} <button className="button small" type="button" onClick={() => void loadOutlookThread()}>Retry</button></p>}
                {thread.messages?.map((message) => (
                  <article className="outlook-thread-message" key={message.id}>
                    <header className="outlook-thread-head">
                      <strong>{message.from}</strong>
                      <time dateTime={message.receivedAt}>{new Date(message.receivedAt).toLocaleString()}</time>
                      <span>{message.subject}</span>
                    </header>
                    <div className="outlook-thread-content">{message.content || "(No message content)"}</div>
                  </article>
                ))}
              </section>
              <label className="outlook-reply-label">
                Reply to {item.data.from}
                <textarea autoFocus rows={4} value={replyDraft} onChange={(event) => setReplyDraft(event.target.value)} placeholder="Write your reply…" disabled={replyBusy} />
              </label>
              <div className="jira-actions">
                <button className="button small primary" type="button" disabled={replyBusy || !replyDraft.trim()} onClick={() => void sendOutlookReply()}>{replyBusy ? "Sending…" : "Send reply"}</button>
                <button className="button small quiet" type="button" disabled={replyBusy} onClick={() => setReplying(false)}>Cancel</button>
              </div>
            </div>
          </td>
        </tr>
      )}
      {item.source === "slack" && slackReplying && (
        <tr className="editor-row" hidden={hidden}>
          <td colSpan={8}>
            <div className="jira-details outlook-reply-editor" id={`${editorId}-reply`}>
              <section className="outlook-thread" aria-label="Recent Slack messages">
                <h3>Unread messages</h3>
                {slackContext.loading && <p className="outlook-thread-note" role="status">Loading messages…</p>}
                {slackContext.error && <p className="outlook-thread-error" role="alert">{slackContext.error} <button className="button small" type="button" onClick={() => void loadSlackContext()}>Retry</button></p>}
                {slackContext.messages?.map((message) => (
                  <article className="outlook-thread-message" key={message.id}>
                    <header className="outlook-thread-head"><strong>{message.from}</strong><time dateTime={message.sentAt}>{new Date(message.sentAt).toLocaleString()}</time></header>
                    <div className="outlook-thread-content">{withMentions(message.text)}</div>
                  </article>
                ))}
              </section>
              <label className="outlook-reply-label">New message in {item.data.where}
                <textarea autoFocus rows={3} value={slackDraft} onChange={(event) => setSlackDraft(event.target.value)} placeholder="Write a message…" disabled={slackBusy} />
              </label>
              <div className="jira-actions">
                <button className="button small primary" type="button" disabled={slackBusy || !slackDraft.trim()} onClick={() => void sendSlackMessage()}>{slackBusy ? "Sending…" : "Send reply"}</button>
                <button className="button small quiet" type="button" disabled={slackBusy} onClick={() => setSlackReplying(false)}>Cancel</button>
              </div>
            </div>
          </td>
        </tr>
      )}
      {item.source === "teams" && teamsReplying && (
        <tr className="editor-row" hidden={hidden}>
          <td colSpan={8}>
            <div className="jira-details outlook-reply-editor" id={`${editorId}-reply`}>
              <label className="outlook-reply-label">Message in {item.data.where}
                <textarea autoFocus rows={3} value={teamsDraft} onChange={(event) => setTeamsDraft(event.target.value)} placeholder="Write a message…" disabled={teamsBusy} />
              </label>
              <div className="jira-actions">
                <button className="button small primary" type="button" disabled={teamsBusy || !teamsDraft.trim()} onClick={() => void sendTeamsMessage()}>{teamsBusy ? "Sending…" : "Send message"}</button>
                <button className="button small quiet" type="button" disabled={teamsBusy} onClick={() => setTeamsReplying(false)}>Cancel</button>
              </div>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

function fromOf(item: Item) {
  switch (item.source) {
    case "slack":
      return item.data.from;
    case "jira":
      return item.data.reporter;
    case "github":
      return <span title={item.data.repository}>{item.data.repository.split("/").at(-1)}</span>;
    case "outlook":
      return item.data.from;
    case "teams":
      return item.data.from;
  }
}

function Status({ item }: { item: Item }) {
  switch (item.source) {
    case "slack":
      return <span className="badge">{item.data.kind === "dm" ? "Direct message" : `Mention in ${item.data.where}`}</span>;
    case "jira":
      return <span className={/progress|review/i.test(item.data.status) ? "badge is-ok" : "badge"}>{item.data.status}</span>;
    case "github":
      return <span className="badge">{item.data.kind === "pull_request" ? "Pull request" : "Issue"}</span>;
    case "outlook":
      return <span className="badge">Unread email</span>;
    case "teams":
      return <span className="badge">{item.data.kind === "dm" ? "Direct chat" : `Mention in ${item.data.where}`}</span>;
  }
}

function withMentions(text: string) {
  return text.split(/(@you\b)/).map((part, index) => (part === "@you" ? <mark key={index}>@you</mark> : part));
}

const sampleAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// Illustrative only: these are never written anywhere, and never counted as real work.
// The stat cards count them too while they are shown, marked Sample.
export function sampleItems(): Item[] {
  const at = (minutes: number) => Date.now() - minutes * 60_000;
  return [
    {
      key: "sample:slack", source: "slack", at: at(3),
      data: { id: "sample-slack", kind: "dm", from: "Priya Raman", where: "Direct message", text: "Can you look over the demo script before standup?", sentAt: sampleAgo(3), url: "" },
    },
    {
      key: "sample:jira", source: "jira", at: at(41),
      data: { key: "QT1S-42", summary: "Wire the failover test into CI", status: "In Progress", issueType: "Task", updated: sampleAgo(41), url: "", description: "", sprints: ["Sprint 5"], labels: [], storyPointEstimate: 3, reporter: "Alex Kim" },
    },
    {
      key: "sample:github", source: "github", at: at(95),
      data: { id: "sample-github", kind: "pull_request", repository: "Capstone-Qualcomm/snapdragons", number: 15, title: "Today and Cluster redesign", state: "open", updatedAt: sampleAgo(95), url: "" },
    },
    {
      key: "sample:mention", source: "slack", at: at(12),
      data: { id: "sample-mention", kind: "mention", from: "Jordan Lee", where: "#dev", text: "@you the nightly build failed on the board image", sentAt: sampleAgo(12), url: "" },
    },
  ];
}
