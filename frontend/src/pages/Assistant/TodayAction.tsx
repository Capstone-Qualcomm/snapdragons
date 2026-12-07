import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { api } from "../../lib/api";
import { getJiraTransitions } from "../Today/jira";
import type { JiraChanges, JiraTransition } from "../Today/jira";
import type { Source } from "../Today/sources";
import { actionAdapters } from "./actionAdapters";
import type { JiraTicketDraft } from "./actionAdapters";

type TodaySource = "jira" | "github" | "outlook" | "slack";
type ActionSource = TodaySource | "notion";
type Target = { ready: false; question: string } | { ready: true; source: ActionSource; itemId: string; todayId: string; title: string; action: string; contextDocumentId?: string };
type Proposal = { ready: false; question: string } | { ready: true; source: ActionSource; itemId: string; todayId: string; title: string; action: string; value: string | number | null | JiraTicketDraft[] };

export function itemsForModel(sources: Source<any>[]) {
  let completed: unknown = [];
  try { completed = JSON.parse(localStorage.getItem("continuum-done") ?? "[]"); } catch { /* no saved local state */ }
  const doneIds = Array.isArray(completed) ? completed : [];
  return sources.flatMap((source) => source.items.map((item: any) => {
    const id = source.name === "jira" ? item.key : item.id;
    const timestamp = source.name === "jira" ? item.updated : source.name === "slack" ? item.sentAt : source.name === "github" ? item.updatedAt : item.receivedAt;
    const at = timestamp ? new Date(timestamp).getTime() || 0 : 0;
    const todayId = `${source.name}:${id}@${at}`;
    const done = doneIds.includes(todayId);
    if (source.name === "jira") return { source: source.name, id, todayId, done, title: String(item.summary ?? "").slice(0, 200), context: `${item.key} · ${item.status} · ${item.issueType}`.slice(0, 200), details: String(item.description ?? "").slice(0, 300) };
    if (source.name === "github") return { source: source.name, id, todayId, done, title: item.title, context: `${item.repository}#${item.number} · ${item.kind} · ${item.state}` };
    if (source.name === "outlook") return { source: source.name, id, todayId, done, title: item.subject, context: `From ${item.from}` };
    if (source.name === "notion") return { source: source.name, id, todayId, done, title: item.title, context: `Notion document updated ${item.updatedAt}` };
    return { source: source.name, id, todayId, done, title: item.text, context: `${item.kind} from ${item.from} in ${item.where}` };
  }));
}

// Say so when a long Notion page is cut instead of dropping text silently.
const DOCUMENT_LIMIT = 28_000;
const clipDocument = (text: string) => ({ text: text.slice(0, DOCUMENT_LIMIT), clipped: text.length > DOCUMENT_LIMIT });
const CLIPPED_NOTE = "This Notion page is long, so only part of it was read.";

function proposalContent(proposal: Extract<Proposal, { ready: true }>): string {
  if (proposal.value === null) return "Clear estimate";
  if (proposal.action === "createJiraTickets" && Array.isArray(proposal.value)) {
    return proposal.value.map((ticket, index) => `${index + 1}. [${ticket.projectKey}] ${ticket.summary}\n${ticket.description}`).join("\n\n");
  }
  return String(proposal.value);
}
export function TodayAction({ initialRequest = "", sources, onComplete, onCancel, compact = false }: { initialRequest?: string; sources: Source<any>[]; onComplete?: () => void; onCancel?: () => void; compact?: boolean }) {
  const [request, setRequest] = useState(initialRequest);
  const [draft, setDraft] = useState("");
  const [conversation, setConversation] = useState<Array<{ role: "user" | "assistant"; text: string }>>(() => initialRequest ? [{ role: "user", text: initialRequest }] : []);
  const historyRef = useRef<HTMLDivElement>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [transitions, setTransitions] = useState<JiraTransition[]>([]);
  const [transitionsLoaded, setTransitionsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [createdTickets, setCreatedTickets] = useState<string[]>([]);
  const autoPrepared = useRef(false);

  useEffect(() => {
    const history = historyRef.current;
    if (history) history.scrollTop = history.scrollHeight;
  }, [conversation, busy]);

  const prepare = useCallback(async (requestText = request) => {
    setBusy(true); setError(""); setMessage(""); setProposal(null);
    // Progress belongs to the proposal being confirmed. A fresh preparation
    // starts a different proposal; confirming remaining drafts does not call
    // prepare, so its successfully created keys remain available for retry.
    setCreatedTickets([]);
    setTransitions([]); setTransitionsLoaded(false);
    try {
      const target = await api<Target>("/api/assistant/action/prepare", { prompt: requestText, items: itemsForModel(sources) });
      if (!target.ready) {
        setProposal(target);
        setConversation((current) => [...current, { role: "assistant", text: target.question }]);
        return;
      }
      if (target.source === "notion" && target.action === "createJiraTickets") {
        const [document, { projects }] = await Promise.all([
          actionAdapters.notion.readDocument(target.itemId),
          actionAdapters.jira.getProjects(),
        ]);
        const { text, clipped } = clipDocument(`${document.title}\n\n${document.content}`);
        const result = await api<Proposal>("/api/assistant/action/prepare", { prompt: requestText, items: itemsForModel(sources), target: { source: target.source, itemId: target.itemId, action: target.action }, context: text, jiraProjects: projects });
        setProposal(result);
        if (clipped) setMessage(CLIPPED_NOTE);
        if (!result.ready) setConversation((current) => [...current, { role: "assistant", text: result.question }]);
        return;
      }
      if (target.action === "markDone" || target.action === "undoDone") {
        setProposal({ ...target, ready: true, value: null });
        return;
      }
      let context = "";
      let clippedNote = false;
      if (target.action === "reply" && target.source === "outlook") {
        const { messages } = await api<{ messages: Array<{ from: string; subject: string; receivedAt: string; content: string }> }>(`/api/outlook/messages/${encodeURIComponent(target.itemId)}/thread`);
        context = messages.map((item) => `${item.from} · ${item.receivedAt} · ${item.subject}\n${item.content}`).join("\n\n").slice(-12_000);
      } else if (target.action === "reply" && target.source === "slack") {
        const { messages } = await api<{ messages: Array<{ from: string; sentAt: string; text: string }> }>(`/api/slack/messages/${encodeURIComponent(target.itemId)}/context`);
        const slackContext = messages.map((item) => `${item.from} · ${item.sentAt}\n${item.text}`).join("\n\n").slice(-10_000);
        if (target.contextDocumentId) {
          const document = await actionAdapters.notion.readDocument(target.contextDocumentId);
          const full = `Notion document: ${document.title}\n${document.content}`;
          if (full.length > DOCUMENT_LIMIT) clippedNote = true;
          context = `${slackContext}\n\n${full.slice(-DOCUMENT_LIMIT)}`;
        } else context = slackContext;
      }
      const result = await api<Proposal>("/api/assistant/action/prepare", { prompt: requestText, items: itemsForModel(sources), target: { source: target.source, itemId: target.itemId, action: target.action }, context });
      setProposal(result);
      if (clippedNote) setMessage(CLIPPED_NOTE);
      if (!result.ready) setConversation((current) => [...current, { role: "assistant", text: result.question }]);
      if (result.ready && result.source === "jira" && result.action === "status") {
        setTransitions([]);
        setTransitionsLoaded(false);
        try {
          const loaded = await getJiraTransitions(result.itemId);
          setTransitions(loaded);
          setTransitionsLoaded(true);
        } catch (cause) {
          setTransitionsLoaded(true);
          throw cause;
        }
      }
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }, [request, sources]);

  async function sendFollowup() {
    const detail = draft.trim();
    if (!detail || busy) return;
    // The server retains the first 2,000 characters. Keep the latest answer
    // inside that window so earlier conversation cannot crowd it out.
    const nextRequest = `${request}\n\nAdditional details: ${detail}`.slice(-2_000);
    setConversation((current) => [...current, { role: "user", text: detail }]);
    setDraft("");
    setRequest(nextRequest);
    await prepare(nextRequest);
  }

  useEffect(() => {
    if (compact && !autoPrepared.current) {
      autoPrepared.current = true;
      void prepare();
    }
  }, [compact, prepare]);

  async function confirm() {
    if (!proposal?.ready) return;
    setBusy(true); setError("");
    try {
      if (proposal.action === "markDone" || proposal.action === "undoDone") {
        let done: string[] = [];
        try { done = JSON.parse(localStorage.getItem("continuum-done") ?? "[]"); } catch { /* no saved local state */ }
        const next = proposal.action === "markDone" ? [...done.filter((id) => id !== proposal.todayId), proposal.todayId].slice(-300) : done.filter((id) => id !== proposal.todayId);
        localStorage.setItem("continuum-done", JSON.stringify(next));
        window.dispatchEvent(new Event("today-done-updated"));
      } else if (proposal.source === "jira") {
        let changes: JiraChanges;
        if (proposal.action === "status") {
          const transition = transitions.find(({ status }) => status.trim().toLocaleLowerCase() === String(proposal.value).trim().toLocaleLowerCase());
          if (!transition) throw new Error(`Jira does not offer a transition to “${proposal.value}” for ${proposal.itemId}.`);
          changes = { transitionId: transition.id };
        } else if (proposal.action === "description") changes = { description: String(proposal.value) };
        else changes = { storyPointEstimate: proposal.value as number | null };
        await actionAdapters.jira.updateIssue(proposal.itemId, changes);
        window.dispatchEvent(new Event("jira-issue-updated"));
      } else if (proposal.source === "github") {
        const item = sources.find((source) => source.name === "github")?.items.find((candidate: any) => candidate.id === proposal.itemId) as { repository: string; number: number } | undefined;
        if (!item) throw new Error("That GitHub item is no longer in Today. Refresh and try again.");
        await actionAdapters.github.postComment(item.repository, item.number, String(proposal.value));
      } else if (proposal.source === "outlook") {
        const result = await actionAdapters.outlook.perform(proposal.itemId, proposal.action === "delete" ? "delete" : "reply", proposal.value === null ? null : String(proposal.value));
        if (proposal.action === "delete" || proposal.action === "reply" && result.markedRead === true) window.dispatchEvent(new CustomEvent("outlook-message-deleted", { detail: proposal.itemId }));
        if (proposal.action === "reply" && result.markedRead === false) setMessage("Reply sent, but Outlook could not mark the email as read.");
      } else if (proposal.source === "slack") {
        await actionAdapters.slack.sendMessage(proposal.itemId, String(proposal.value));
      } else if (proposal.source === "notion" && proposal.action === "createJiraTickets" && Array.isArray(proposal.value)) {
        const created = [...createdTickets];
        for (const [index, ticket] of proposal.value.entries()) {
          try {
            const result = await actionAdapters.jira.createTicket(ticket);
            created.push(result.key);
          } catch (cause) {
            setCreatedTickets(created);
            setProposal({ ...proposal, value: proposal.value.slice(index) });
            setMessage(`${created.length ? `Created ${created.join(", ")}. ` : ""}Could not create ${ticket.summary}: ${(cause as Error).message} ${proposal.value.length - index} ticket${proposal.value.length - index === 1 ? " remains" : "s remain"}.`);
            await Promise.all(sources.filter((source) => source.name === "jira").map((source) => source.reload()));
            return;
          }
        }
        setMessage(`Created ${created.length} Jira ticket${created.length === 1 ? "" : "s"}: ${created.join(", ")}.`);
        setCreatedTickets([]);
        setProposal(null);
        await Promise.all(sources.filter((source) => source.name === "jira").map((source) => source.reload()));
        return;
      }
      await Promise.all(sources.filter((source) => source.name === proposal.source || proposal.source === "notion" && source.name === "jira").map((source) => source.reload()));
      setMessage((current) => current || "Action completed.");
      setProposal(null);
      onComplete?.();
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  const checkingTarget = proposal?.ready && proposal.source === "jira" && proposal.action === "status" && !transitionsLoaded;
  const targetUnavailable = proposal?.ready && proposal.source === "jira" && proposal.action === "status" && transitionsLoaded && !transitions.some(({ status }) => status.trim().toLocaleLowerCase() === String(proposal.value).trim().toLocaleLowerCase());
  const actionName = proposal?.ready ? ({ status: "Change status", description: "Replace description", storyPoints: "Set story points", comment: "Post GitHub comment", reply: proposal.source === "slack" ? "Send Slack reply" : "Send Outlook reply", delete: "Delete email", markDone: "Mark done", undoDone: "Restore to Today", createJiraTickets: "Create Jira tickets from" } as Record<string, string>)[proposal.action] ?? proposal.action : "";
  return (
    <section className={`today-action${compact ? " action-feed" : ""}`} aria-label="Today action">
      {!compact && <>
        <label htmlFor="today-action-request">What should I do in your connected apps?</label>
        <textarea id="today-action-request" value={request} rows={3} disabled={busy} onChange={(event) => { setRequest(event.target.value); setProposal(null); setMessage(""); }} placeholder="For example: reply to the email from Sam, update my ticket, or comment on the pull request." />
        <div className="today-action-buttons">
          <button className="button primary" type="button" disabled={busy || !request.trim()} onClick={() => void prepare()}>{busy ? "Working…" : "Prepare action"}</button>
        </div>
      </>}
      {busy && !compact && !proposal?.ready && <p className="today-action-message" role="status">Preparing the proposed action…</p>}
      {error && <>
        <p className="today-action-message is-error" role="alert">{error}</p>
        {compact && <button className="button" type="button" disabled={busy} onClick={() => void prepare()}>{busy ? "Working…" : "Retry"}</button>}
      </>}
      {message && <p className="today-action-message" role="status">{message}</p>}
      {proposal && !proposal.ready && !compact && <p className="today-action-message" role="status">{proposal.question}</p>}
      {compact && <div className="today-action-history" ref={historyRef} aria-label="Assistant conversation" aria-live="polite">
          {conversation.map((message, index) => <p className={`today-action-chat-message is-${message.role}`} key={`${message.role}-${index}`}>{message.text}</p>)}
          {busy && <p className="today-action-chat-message is-assistant" role="status">Working…</p>}
      </div>}
      {proposal?.ready && !checkingTarget && !busy && (
        <div className="today-action-review">
          <p>{actionName}: <strong>{proposal.title}</strong></p>
          {!(["delete", "markDone", "undoDone"].includes(proposal.action)) && <dl><dt>Content</dt><dd>{proposalContent(proposal)}</dd></dl>}
          {targetUnavailable && <p className="today-action-message is-error">That status is not available for this item.</p>}
          <button className="button primary" type="button" disabled={busy || Boolean(targetUnavailable)} onClick={() => void confirm()}>{busy ? "Saving…" : "Confirm action"}</button>
        </div>
      )}
      {compact && <div className="today-action-chat-compose">
        <label className="sr-only" htmlFor="today-action-followup">Reply to the Assistant</label>
        <textarea id="today-action-followup" value={draft} rows={2} disabled={busy} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendFollowup(); } }} placeholder="Add a detail or answer the Assistant…" />
        <button className="button primary today-action-send" type="button" aria-label="Send message" title="Send message" disabled={busy || !draft.trim()} onClick={() => void sendFollowup()}><Icon name="send" size={18} /></button>
      </div>}
      {compact && onCancel && <button className="button" type="button" disabled={busy} onClick={onCancel}>Cancel action</button>}
    </section>
  );
}
