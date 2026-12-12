import { useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { About } from "./components/About/About";
import { Icon } from "./components/Icon";
import { PageBoundary } from "./components/PageBoundary";
import { api } from "./lib/api";
import { appPath } from "./lib/urls";
import { AssistantPage } from "./pages/Assistant/Assistant";
import { useCluster } from "./pages/Cluster/cluster";
import { ClusterPage } from "./pages/Cluster/ClusterPage";
import { ConnectionsPage } from "./pages/Connections/ConnectionsPage";
import { DocumentsPage } from "./pages/Documents/DocumentsPage";
import { useSource } from "./pages/Today/sources";
import { TodayPage } from "./pages/Today/TodayPage";

type Reminder = { id: string; title: string; from: string; url: string; dueAt: number };

function ReminderAlert() {
  const [due, setDue] = useState<Reminder | null>(null);
  const notified = useRef(new Map<string, number>());
  const dueTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    async function check() {
      try {
        const result = await api<{ reminders: Reminder[] }>("/api/cluster/reminders");
        const currentIds = new Set(result.reminders.map((reminder) => reminder.id));
        for (const id of notified.current.keys()) if (!currentIds.has(id)) notified.current.delete(id);
        const byId = new Map(result.reminders.map((reminder) => [reminder.id, reminder]));
        setDue((current) => current && byId.get(current.id)?.dueAt !== current.dueAt ? null : current);
        const next = result.reminders.find((reminder) => reminder.dueAt <= Date.now() && notified.current.get(reminder.id) !== reminder.dueAt);
        setDue((current) => {
          if (current || !next) return current;
          notified.current.set(next.id, next.dueAt);
          return next;
        });
        if (dueTimer.current) clearTimeout(dueTimer.current);
        const upcoming = result.reminders
          .filter((reminder) => reminder.dueAt > Date.now() && notified.current.get(reminder.id) !== reminder.dueAt)
          .sort((a, b) => a.dueAt - b.dueAt)[0];
        if (upcoming) dueTimer.current = setTimeout(() => void check(), upcoming.dueAt - Date.now());
      } catch {
        // A later poll retries when the boards are temporarily unavailable.
      }
    }
    void check();
    const timer = setInterval(() => void check(), 30_000);
    window.addEventListener("reminders-updated", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      if (dueTimer.current) clearTimeout(dueTimer.current);
      window.removeEventListener("reminders-updated", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);

  if (!due) return null;
  return <p className="reminder-alert" role="alert"><strong>Reminder due:</strong> {due.url ? <a href={due.url} target="_blank" rel="noreferrer">{due.title}</a> : due.title} from {due.from}<button type="button" aria-label="Dismiss reminder alert" onClick={() => setDue(null)}>×</button></p>;
}

const pages = [
  { path: "assistant", label: "Assistant", icon: "sparkle" },
  { path: "today", label: "Today", icon: "today" },
  { path: "documents", label: "Documents", icon: "doc" },
  { path: "cluster", label: "Cluster", icon: "cluster" },
  { path: "connections", label: "Connections", icon: "plug" },
] as const;
type Page = (typeof pages)[number]["path"];

function pageFromPath(path: string): Page {
  const last = path.split("/").filter(Boolean).at(-1)?.toLowerCase();
  return pages.find((page) => page.path === last)?.path ?? "assistant";
}

function App() {
  const [aboutOpen, setAboutOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [page, setPage] = useState<Page>(() => pageFromPath(window.location.pathname));
  // One poll of the cluster and one load of each source, shared by every page.
  const { cluster, failed, reload, serverNow, lastSeen } = useCluster();
  // The Assistant job being followed, kept here so leaving the Assistant page does not lose it.
  const [shownJob, setShownJob] = useState<string | null>(null);
  // Keep the Assistant draft when its page unmounts during navigation.
  const [assistantPrompt, setAssistantPrompt] = useState("");
  const slack = useSource("slack");
  const jira = useSource("jira");
  const github = useSource("github");
  const outlook = useSource("outlook");
  const teams = useSource("teams");
  const notion = useSource("notion");
  const sources = [slack, jira, github, outlook, teams];
  const connectionSources = [...sources, notion];
  // What each source loaded, items marked done on Today included.
  const counts = Object.fromEntries(connectionSources.map((source) => [source.name, source.items.length]));

  useEffect(() => {
    const sync = () => setPage(pageFromPath(window.location.pathname));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  useEffect(() => {
    if (!aboutOpen) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setAboutOpen(false);
    }
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [aboutOpen]);

  // Links inside the app change the page without reloading it.
  function navigate(event: MouseEvent) {
    const link = (event.target as Element).closest?.("a[data-page]");
    if (!link || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    const next = link.getAttribute("data-page") as Page;
    if (window.location.pathname !== appPath(next)) window.history.pushState({}, "", appPath(next));
    setPage(next);
    setMenuOpen(false);
    window.scrollTo(0, 0);
  }

  const up = cluster?.nodes.filter((node) => node.up).length ?? 0;
  const total = cluster?.nodes.length ?? 0;

  return (
    <div className="app-shell" onClick={navigate}>
      <aside className={menuOpen ? "sidebar is-open" : "sidebar"}>
        <a className="brand" href={appPath("assistant")} data-page="assistant" aria-label="Continuum">
          <span className="brand-mark" aria-hidden="true" />
          Continuum
        </a>
        <button className="menu-button" type="button" aria-label="Menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>
          <Icon name={menuOpen ? "x" : "menu"} size={20} />
        </button>
        <nav className="nav" aria-label="Pages">
          {pages.map((entry) => (
            <a key={entry.path} href={appPath(entry.path)} data-page={entry.path} aria-current={entry.path === page ? "page" : undefined}>
              <Icon name={entry.icon} size={18} />
              {entry.label}
            </a>
          ))}
        </nav>
        <div className="sidebar-foot">
          <a className="health" href={appPath("cluster")} data-page="cluster" title="Open Cluster">
            <span className={`dot ${!cluster ? (failed ? "tone-bad" : "tone-warn") : up === total ? "tone-ok" : "tone-warn"}`} aria-hidden="true" />
            {cluster ? (
              <span>
                <strong>{up}</strong> of {total} boards online
              </span>
            ) : (
              <span>{failed ? "Cluster offline" : "Connecting…"}</span>
            )}
          </a>
          <button className="button quiet small about-button" type="button" onClick={() => setAboutOpen(true)}>
            <Icon name="info" size={16} />
            About
          </button>
        </div>
      </aside>

      {aboutOpen && <About onClose={() => setAboutOpen(false)} />}

      <main className="content">
        <ReminderAlert />
        {/* Each page has its own boundary, so a crash in one leaves the sidebar and the others working. */}
        {page === "assistant" && <PageBoundary><AssistantPage cluster={cluster} failed={failed} reload={reload} serverNow={serverNow} shown={shownJob} setShown={setShownJob} prompt={assistantPrompt} setPrompt={setAssistantPrompt} sources={connectionSources} /></PageBoundary>}
        <PageBoundary active={page === "today"}><TodayPage sources={sources} cluster={cluster} failed={failed} offset={serverNow() - Date.now()} active={page === "today"} /></PageBoundary>
        {page === "documents" && <PageBoundary><DocumentsPage notion={notion} /></PageBoundary>}
        {page === "cluster" && <PageBoundary><ClusterPage cluster={cluster} failed={failed} reload={reload} serverNow={serverNow} lastSeen={lastSeen} /></PageBoundary>}
        {page === "connections" && <PageBoundary><ConnectionsPage sources={connectionSources} counts={counts} /></PageBoundary>}
      </main>
    </div>
  );
}

export default App;
