import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { appPath } from "../../lib/urls";
import { ErrorBanner, SourceLogo, StatusDot } from "../../components/ui";
import { Icon } from "../../components/Icon";
import type { NotionPage, Source } from "../Today/sources";
import "./Documents.css";

const pageLimit = 20;
const documentApps = [{ id: "notion", label: "Notion" }] as const;

function editedAt(value: string) {
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0
    ? new Intl.DateTimeFormat([], { month: "short", day: "numeric", year: "numeric" }).format(time)
    : "Date unavailable";
}

export function DocumentsPage({ notion }: { notion: Source<NotionPage> }) {
  const [query, setQuery] = useState("");
  const [selectedApps, setSelectedApps] = useState<string[] | null>(null);
  const filterRef = useRef<HTMLDetailsElement>(null);
  const normalizedQuery = query.trim();
  const hasLoadedList = notion.loadedAt !== null;

  useEffect(() => {
    function closeFilter(event: PointerEvent) {
      if (event.target instanceof Node && !filterRef.current?.contains(event.target)) {
        if (filterRef.current) filterRef.current.open = false;
      }
    }
    function closeFilterOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && filterRef.current) filterRef.current.open = false;
    }
    document.addEventListener("pointerdown", closeFilter);
    document.addEventListener("keydown", closeFilterOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeFilter);
      document.removeEventListener("keydown", closeFilterOnEscape);
    };
  }, []);

  const searching = Boolean(normalizedQuery);
  const listed = notion.status === "ready" || hasLoadedList;
  const pattern = searching ? new RegExp(normalizedQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : null;
  const allDocuments = notion.items.map((document) => ({ ...document, app: "notion" }));
  const matchingDocuments = allDocuments.filter((document) =>
    (selectedApps === null || selectedApps.includes(document.app)) && (!pattern || pattern.test(document.title)));
  const documents = matchingDocuments.slice(0, pageLimit);

  function toggleApp(app: string) {
    const current = new Set(selectedApps ?? documentApps.map(({ id }) => id));
    if (current.has(app)) current.delete(app);
    else current.add(app);
    const next = [...current];
    setSelectedApps(next.length === documentApps.length ? null : next);
  }

  return (
    <div className="page documents-page">
      <header className="page-head">
        <div className="page-title">
          <h1>Documents</h1>
          <p className="lede">Your Notion pages, newest edits first. Search by title to find pages beyond the first 20.</p>
        </div>
        {(notion.status === "ready" || hasLoadedList) && (
          <button className="button quiet documents-refresh" type="button" disabled={notion.syncing} onClick={() => void notion.reload()}>
            <Icon name="restart" size={15} />
            {notion.syncing ? "Refreshing" : "Refresh documents"}
          </button>
        )}
      </header>

      {/* Searching and filtering need a list to work on, so they wait for the first one. */}
      {listed && <div className="documents-search">
        <Icon name="search" size={18} />
        <label className="sr-only" htmlFor="document-search">Search documents</label>
        <input
          id="document-search"
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search documents"
        />
        {/* With one app there is nothing to filter by, so the filter waits for a second. */}
        {documentApps.length > 1 && <details className="documents-filter" ref={filterRef}>
          <summary className="documents-filter-button" aria-label="Filter documents by app">
            <Icon name="filter" size={16} />
            Filter
            {selectedApps !== null && <span className="documents-filter-count">{selectedApps.length}</span>}
          </summary>
          <div className="documents-filter-menu" role="group" aria-label="Filter by app">
            <strong>Apps</strong>
            {documentApps.map((app) => (
              <label className="documents-filter-option" key={app.id}>
                <input
                  type="checkbox"
                  checked={selectedApps === null || selectedApps.includes(app.id)}
                  onChange={() => toggleApp(app.id)}
                />
                <SourceLogo name="notion" />
                {app.label}
              </label>
            ))}
            {selectedApps !== null && <button className="text-button" type="button" onClick={() => setSelectedApps(null)}>All apps</button>}
          </div>
        </details>}
      </div>}

      {notion.status === "unconfigured" && (
        <EmptyState title="Notion isn’t set up on this server yet">
          <p>Documents shows the Notion pages shared with Continuum. Notion has to be set up on the server before it can be connected; Connections shows where it stands.</p>
          <a className="button small" href={appPath("connections")} data-page="connections">Open Connections</a>
        </EmptyState>
      )}
      {notion.status === "disconnected" && (
        <EmptyState title="Connect Notion to see your documents">
          <p>Documents shows the Notion pages you share with Continuum, newest edits first, and searches them by title.</p>
          <a className="button small primary" href={appPath("auth/notion/start")}>Connect Notion</a>
          <a className="text-link" href={appPath("connections")} data-page="connections">All connections</a>
        </EmptyState>
      )}
      {notion.status === "disabled" && (
        <EmptyState title="Notion is turned off">
          <p>Turn it back on to list its pages here. Connections has the same switch.</p>
          <button className="button small" type="button" disabled={notion.syncing} onClick={() => void notion.setEnabled(true)}>Turn on Notion</button>
          <a className="text-link" href={appPath("connections")} data-page="connections">Open Connections</a>
        </EmptyState>
      )}
      {notion.status === "loading" && (
        <div className="documents-state" role="status"><StatusDot tone="busy" /> Loading shared documents…</div>
      )}
      {notion.status === "error" && (
        hasLoadedList ? (
          <div className="documents-error">
            <ErrorBanner message={notion.error || "Documents couldn’t be refreshed."} onRetry={() => void notion.reload()} />
            <span><a href={appPath("auth/notion/start")}>Reconnect Notion</a> or <a href={appPath("connections")} data-page="connections">manage connections</a>.</span>
          </div>
        ) : (
          <div className="documents-state" role="alert">
            <SourceLogo name="notion" />
            <strong>Documents couldn’t be loaded.</strong>
            <span>{notion.error || "Check the Notion connection and try again."}</span>
            <a className="button" href={appPath("auth/notion/start")}>Reconnect Notion</a>
            <a href={appPath("connections")} data-page="connections">Manage connections</a>
            <button className="text-button" type="button" onClick={() => void notion.reload()}>Retry</button>
          </div>
        )
      )}
      {(notion.status === "ready" || (notion.status === "error" && hasLoadedList)) && (
        <>
          {documents.length ? (
            <ul className="documents-grid" aria-label="Documents">
              {documents.map((document) => (
                <li key={document.id}>
                  <a className="document-card" href={document.url} target="_blank" rel="noreferrer" title={`Open ${document.title}`}>
                    <span className="document-card-top">
                      <span className="document-logo"><SourceLogo name="notion" /></span>
                      <Icon name="launch" size={15} className="document-launch" />
                    </span>
                    <strong>{document.title}</strong>
                    <span className="document-card-meta">Edited {editedAt(document.updatedAt)}</span>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            searching ? (
              <div className="documents-state">No documents found for “{normalizedQuery}”.</div>
            ) : (
              <EmptyState title="No Notion pages are shared with Continuum yet">
                <p>In Notion, share the pages you want here with the connection you made, then use Refresh documents above.</p>
                <a className="button small" href={appPath("connections")} data-page="connections">Open Connections</a>
              </EmptyState>
            )
          )}
        </>
      )}
    </div>
  );
}

// What to do when there is nothing to show yet: Notion named, and the way to Connections.
function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="documents-empty" aria-label={title}>
      <span className="documents-empty-logo"><SourceLogo name="notion" /></span>
      <div className="documents-empty-text">
        <h2>{title}</h2>
        {children}
      </div>
    </section>
  );
}
