import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TodayAction } from "./TodayAction";
import { actionAdapters } from "./actionAdapters";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(fetcher: typeof fetch) {
  vi.stubGlobal("fetch", vi.fn(fetcher));
  render(<TodayAction initialRequest="Set QT1S-31 to Done" sources={[]} />);
}

describe("Assistant Today action", () => {
  it("lets the user answer a clarification in compact mode", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (calls === 1) return Response.json({ ready: false, question: "Which issue should I update?" });
      expect(body.prompt).toContain("Update QT1S-31 and set it to Done");
      return Response.json({ ready: true, source: "jira", itemId: "QT1S-31", todayId: "jira:QT1S-31@0", title: "Fix queue", action: "markDone" });
    }));
    render(<TodayAction initialRequest="Set QT1S-31 to Done" sources={[]} compact />);
    expect(await screen.findByText("Which issue should I update?")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Reply to the Assistant" }), { target: { value: "Update QT1S-31 and set it to Done" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByRole("button", { name: "Confirm action" })).toBeTruthy();
  });

  it("offers a retry after compact preparation fails", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? Response.json({ error: "Model unavailable." }, { status: 502 })
        : Response.json({ ready: true, source: "jira", itemId: "QT1S-31", todayId: "jira:QT1S-31@0", title: "Fix queue", action: "markDone" });
    }));
    render(<TodayAction initialRequest="Set QT1S-31 to Done" sources={[]} compact />);
    expect((await screen.findByRole("alert")).textContent).toContain("Model unavailable.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Confirm action" })).toBeTruthy();
  });

  it("keeps a partial Jira ticket batch visible with only uncreated tickets remaining", async () => {
    const completed = vi.fn();
    const tickets = ["First", "Second", "Third"].map((summary) => ({ projectKey: "APP", summary, description: "Details", issueType: "Task" }));
    let prepareCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const path = String(input);
      if (path.endsWith("/api/assistant/action/prepare")) {
        prepareCalls += 1;
        if (prepareCalls === 1 || prepareCalls === 3) {
          return Response.json({ ready: true, source: "notion", itemId: "page-1", todayId: "notion:page-1@0", title: "Wishlist", action: "createJiraTickets" });
        }
        return Response.json({ ready: true, source: "notion", itemId: "page-1", todayId: "notion:page-1@0", title: "Wishlist", action: "createJiraTickets", value: prepareCalls === 2 ? tickets : [ { projectKey: "APP", summary: "New batch", description: "Details", issueType: "Task" } ] });
      }
      if (path.endsWith("/api/notion/pages/page-1/content")) return Response.json({ id: "page-1", title: "Wishlist", url: "", content: "Ideas" });
      if (path.endsWith("/api/jira/projects")) return Response.json({ projects: [{ key: "APP", name: "App" }] });
      return Response.json({});
    }));
    const create = vi.spyOn(actionAdapters.jira, "createTicket")
      .mockResolvedValueOnce({ key: "APP-1", url: "" })
      .mockRejectedValueOnce(new Error("Jira rejected the ticket"))
      .mockResolvedValueOnce({ key: "APP-4", url: "" });
    const jira = { name: "jira", items: [], reload: vi.fn() } as any;
    render(<TodayAction initialRequest="Turn wishlist into tickets" sources={[jira]} compact onComplete={completed} />);

    fireEvent.click(await screen.findByRole("button", { name: "Confirm action" }));

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Created APP-1"));
    expect(screen.getByRole("status").textContent).toContain("Second");
    expect(screen.getByRole("status").textContent).toContain("2 tickets remain");
    expect(screen.getByText(/\[APP\] Second/)).toBeTruthy();
    expect(screen.getByText(/\[APP\] Third/)).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(2);
    expect(completed).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("textbox", { name: "Reply to the Assistant" }), { target: { value: "Create a different batch" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText(/New batch/)).toBeTruthy();
    const confirmNewBatch = screen.getByRole("button", { name: "Confirm action" });
    await waitFor(() => expect(confirmNewBatch.hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirmNewBatch);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Created 1 Jira ticket: APP-4."));
    expect(screen.getByRole("status").textContent).not.toContain("APP-1");
    create.mockRestore();
  });

  it("keeps Slack conversation context when the linked Notion document is large", async () => {
    let submittedContext = "";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith("/api/assistant/action/prepare")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (body.target) {
          submittedContext = body.context;
          return Response.json({ ready: true, source: "slack", itemId: "message-1", todayId: "slack:message-1@0", title: "Question", action: "reply", value: "Draft reply" });
        }
        return Response.json({ ready: true, source: "slack", itemId: "message-1", todayId: "slack:message-1@0", title: "Question", action: "reply", contextDocumentId: "page-1" });
      }
      if (path.endsWith("/api/slack/messages/message-1/context")) return Response.json({ messages: [{ from: "Sam", sentAt: "now", text: `SLACK-START${"s".repeat(15_000)}SLACK-END` }] });
      return Response.json({});
    }));
    const read = vi.spyOn(actionAdapters.notion, "readDocument").mockResolvedValue({ id: "page-1", title: "Guide", url: "", content: `NOTION-START${"n".repeat(50_000)}NOTION-END` });
    render(<TodayAction initialRequest="Reply with the guide" sources={[]} compact />);

    expect(await screen.findByRole("button", { name: "Confirm action" })).toBeTruthy();
    expect(submittedContext).toContain("SLACK-END");
    expect(submittedContext).toContain("NOTION-END");
    expect(submittedContext.length).toBeLessThan(40_000);
    read.mockRestore();
  });

  it("keeps the newest clarification inside the server prompt limit", async () => {
    let submitted = "";
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      submitted = JSON.parse(String(init?.body ?? "{}")).prompt;
      return Response.json({ ready: false, question: "One more detail?" });
    }));
    render(<TodayAction initialRequest={"x".repeat(2_000)} sources={[]} compact />);
    expect(await screen.findByText("One more detail?")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Reply to the Assistant" }), { target: { value: "Newest answer" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(submitted.length).toBe(2_000));
    expect(submitted).toContain("Newest answer");
  });

  it("lets the user cancel a compact action", async () => {
    const cancelled = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ready: false, question: "Which issue?" })));
    render(<TodayAction initialRequest="Update the issue" sources={[]} compact onCancel={cancelled} />);
    await screen.findByText("Which issue?");
    fireEvent.click(screen.getByRole("button", { name: "Cancel action" }));
    expect(cancelled).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Confirm action" })).toBeNull();
  });

  it("prepares a Jira status proposal, loads transitions, and confirms only after review", async () => {
    const calls: string[] = [];
    setup(async (input) => {
      const path = String(input); calls.push(path);
      if (path.endsWith("/api/assistant/action/prepare")) {
        return calls.filter((call) => call === path).length === 1
          ? Response.json({ ready: true, source: "jira", itemId: "QT1S-31", todayId: "jira:QT1S-31@0", title: "Fix queue", action: "status" })
          : Response.json({ ready: true, source: "jira", itemId: "QT1S-31", todayId: "jira:QT1S-31@0", title: "Fix queue", action: "status", value: "Done" });
      }
      if (path.endsWith("/transitions")) return Response.json({ transitions: [{ id: "41", name: "Finish", status: "Done" }] });
      if (path.endsWith("/api/jira/issues/QT1S-31")) return Response.json({ ok: true });
      return Response.json({});
    });
    fireEvent.click(screen.getByRole("button", { name: "Prepare action" }));
    const proposedItem = await screen.findByText("Fix queue");
    expect(proposedItem.parentElement?.textContent).toContain("Change status:");
    fireEvent.click(screen.getByRole("button", { name: "Confirm action" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Action completed."));
  });

  it("reports a prepare failure without offering a confirm button", async () => {
    setup(async () => Response.json({ error: "Model unavailable." }, { status: 502 }));
    fireEvent.click(screen.getByRole("button", { name: "Prepare action" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Model unavailable.");
    expect(screen.queryByRole("button", { name: "Confirm action" })).toBeNull();
  });

  it("keeps Jira confirmation disabled when the current issue transition lookup fails", async () => {
    setup(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/api/assistant/action/prepare")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return body.target
          ? Response.json({ ready: true, source: "jira", itemId: "QT1S-31", todayId: "jira:QT1S-31@0", title: "Fix queue", action: "status", value: "Done" })
          : Response.json({ ready: true, source: "jira", itemId: "QT1S-31", todayId: "jira:QT1S-31@0", title: "Fix queue", action: "status" });
      }
      return Response.json({ error: "Jira unavailable." }, { status: 502 });
    });
    fireEvent.click(screen.getByRole("button", { name: "Prepare action" }));
    const confirm = await screen.findByRole("button", { name: "Confirm action" });
    await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(true));
  });

  it("keeps an unread Outlook reply visible and warns when marking it read fails", async () => {
    const handled = vi.fn();
    window.addEventListener("outlook-message-deleted", handled);
    setup(async (input, init) => {
      const path = String(input);
      if (path.endsWith("/api/assistant/action/prepare")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return body.target
          ? Response.json({ ready: true, source: "outlook", itemId: "mail-1", todayId: "outlook:mail-1@0", title: "Check in", action: "reply", value: "Thanks, I will follow up." })
          : Response.json({ ready: true, source: "outlook", itemId: "mail-1", todayId: "outlook:mail-1@0", title: "Check in", action: "reply" });
      }
      if (path.endsWith("/thread")) return Response.json({ messages: [] });
      if (path.endsWith("/reply")) return Response.json({ ok: true, markedRead: false });
      return Response.json({});
    });
    fireEvent.click(screen.getByRole("button", { name: "Prepare action" }));
    fireEvent.click(await screen.findByRole("button", { name: "Confirm action" }));
    expect((await screen.findByRole("status")).textContent).toContain("Reply sent, but Outlook could not mark the email as read.");
    expect(handled).not.toHaveBeenCalled();
    window.removeEventListener("outlook-message-deleted", handled);
  });
});
