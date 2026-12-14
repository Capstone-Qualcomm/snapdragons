import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NotionPage, Source } from "../Today/sources";
import { DocumentsPage } from "./DocumentsPage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function source(overrides: Partial<Source<NotionPage>> = {}): Source<NotionPage> {
  return {
    name: "notion",
    title: "Notion",
    status: "error",
    syncing: false,
    items: [],
    error: "Notion authorization expired. Reconnect Notion.",
    loadedAt: null,
    account: "Workspace",
    reload: vi.fn(async () => {}),
    setEnabled: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    ...overrides,
  };
}

describe("Documents recovery", () => {
  it("keeps previously loaded document cards visible beside a refresh error", () => {
    render(<DocumentsPage notion={source({
      items: [{ id: "page-1", title: "Project notes", updatedAt: "2026-01-01T00:00:00Z", url: "https://notion.so/page-1" }],
      loadedAt: 1,
    })} />);

    expect(screen.getByRole("link", { name: /Project notes/ })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Notion authorization expired");
    expect(screen.getByRole("link", { name: "Reconnect Notion" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "manage connections" })).toBeTruthy();
  });

  it("shows recovery guidance when the first document load fails", () => {
    render(<DocumentsPage notion={source({ error: "Notion denied access. Check the pages shared with this connection." })} />);

    expect(screen.queryByRole("list", { name: "Documents" })).toBeNull();
    expect(screen.getByText(/Check the pages shared with this connection/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Reconnect Notion" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Manage connections" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("Documents empty states", () => {
  it("names Notion and links to Connections before Notion is connected, with no search or filter to use yet", () => {
    render(<DocumentsPage notion={source({ status: "disconnected", error: "" })} />);

    expect(screen.getByRole("heading", { name: "Connect Notion to see your documents" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Connect Notion" }).getAttribute("href")).toBe("/auth/notion/start");
    expect(screen.getByRole("link", { name: "All connections" }).getAttribute("data-page")).toBe("connections");
    expect(screen.queryByRole("textbox", { name: "Search documents" })).toBeNull();
    expect(screen.queryByText("Filter")).toBeNull();
  });

  it("hides the filter while Notion is the only app to filter by", () => {
    render(<DocumentsPage notion={source({ status: "ready", error: "", loadedAt: 1, items: [{ id: "page-1", title: "Project notes", updatedAt: "2026-01-01T00:00:00Z", url: "https://notion.so/page-1" }] })} />);

    expect(screen.getByRole("textbox", { name: "Search documents" })).toBeTruthy();
    expect(screen.queryByText("Filter")).toBeNull();
    expect(screen.queryByLabelText("Filter documents by app")).toBeNull();
  });

  it("says what to do in Notion when no page is shared, instead of a bare empty box", () => {
    render(<DocumentsPage notion={source({ status: "ready", error: "", loadedAt: 1 })} />);

    expect(screen.getByRole("heading", { name: "No Notion pages are shared with Continuum yet" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh documents" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Connections" }).getAttribute("data-page")).toBe("connections");
  });
});
