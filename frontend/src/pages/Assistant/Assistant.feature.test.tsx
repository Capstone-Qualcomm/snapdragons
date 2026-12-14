import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../App";

const now = 1_000_000;
const node = (id: string, fields: Record<string, unknown> = {}) => ({ id, up: true, member: true, role: "worker", term: 2, votes: [], members: ["Q-01", "Q-02", "Q-03", "Q-04"], commitIndex: 9, lastIndex: 9, ...fields });
const run = (worker: string, fields: Record<string, unknown> = {}) => ({ worker, start: now - 4000, heardAt: now - 500, end: null, from: 0, to: 0.5, outcome: "running", ...fields });
const step = (id: string, input: string, fields: Record<string, unknown> = {}) => ({ id, input, status: "queued", worker: null, lostBy: [], job: "J-4", after: [], progress: 0, runs: [], skill: "inbox", stage: 0, output: null, assignee: null, label: input, icon: "mail", ...fields });

const stages = [
  { label: "Read the inbox", short: "Inbox", icon: "mail" },
  { label: "Research companies + find interview times", short: "Research + slots", icon: "globe" },
  { label: "Pick times and write prep briefs", short: "Briefs", icon: "doc" },
];
const scenarios = [
  { id: "student", audience: "Student", icon: "mail", title: "Find job replies, book interviews, prep", prompt: "Go through all my emails and see which jobs got back to me.", data: { label: "Running on a demo inbox and calendar", items: ["Demo inbox: 120 emails"] }, stages },
  { id: "engineer", audience: "Engineer", icon: "github", title: "Catch up on Slack, Jira and GitHub", prompt: "Catch me up on everything since yesterday.", data: { label: "Running on demo Slack, Jira and GitHub data", items: [] }, stages: [{ label: "Read Slack, Jira and GitHub", short: "Read all", icon: "slack" }] },
];

const plan = (fields: Record<string, unknown> = {}) => ({ id: "J-4", name: "Job hunt", queuedAt: now - 20_000, doneAt: null, nodes: null, plan: { scenario: "student", prompt: scenarios[0].prompt, pace: 1, stage: 1, stages, result: null, ...fields } });

// Mid-run: the inbox is read, Board 3 is reading websites, and Board 4 died holding a calendar step that Board 2 took over.
const midRun = () => [
  step("T-1", "Read emails 1–40 and find replies from companies you applied to", { label: "Emails 1–40", status: "done", progress: 1, runs: [run("Q-02", { end: now - 9000, to: 1, outcome: "done" })], output: { summary: "Found 2 replies", short: "2 replies", data: null } }),
  step("T-2", "Read northwind-robotics.example and write what they do and what to prepare", { label: "Northwind site", icon: "globe", preview: { kind: "page", look: "browser", pages: [{ url: "northwind-robotics.example", lines: ["About: autonomous forklifts."] }, { url: "parcelandpine.example", lines: ["About: delivery."] }] }, status: "claimed", worker: "Q-03", stage: 1, skill: "research", progress: 0.5, meter: { verb: "Read", noun: "websites", total: 2 }, runs: [run("Q-03", { start: now - 3000 })] }),
  step("T-3", "Find open time in your calendar Mon–Wed", { label: "Mon–Wed slots", icon: "calendar", status: "claimed", worker: "Q-02", stage: 1, skill: "calendar", lostBy: ["Q-04"], progress: 0.6, meter: { verb: "Checked", noun: "days", total: 3 }, runs: [run("Q-04", { end: now - 2500, to: 0.4, outcome: "lost" }), run("Q-02", { start: now - 1000, from: 0.4, to: 0.6 })] }),
];

function cluster(fields: Record<string, unknown> = {}) {
  return {
    tasks: midRun(),
    jobs: [plan()],
    workers: [],
    terms: [{ term: 2, orchestrator: "Q-01", at: now - 60_000 }],
    events: [],
    now,
    auto: true,
    maxNodes: 6,
    orchestrator: "Q-01",
    term: 2,
    members: ["Q-01", "Q-02", "Q-03", "Q-04"],
    nodes: [node("Q-01", { role: "orchestrator" }), node("Q-02"), node("Q-03"), node("Q-04", { up: false, role: undefined })],
    ...fields,
  };
}

function mock(state: unknown) {
  const posts: Array<[string, unknown]> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (init?.method === "POST") {
      posts.push([path, JSON.parse(String(init.body))]);
      return Response.json({ job: { id: "J-9" } }, { status: 201 });
    }
    if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
    const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
    if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
    return Response.json(state);
  }));
  window.history.replaceState({}, "", "/assistant");
  render(<App />);
  return posts;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("Assistant: ask", () => {
  it("opens on an empty page asking what the boards should do, with an example job per audience, marked as demo data", async () => {
    mock(cluster({ jobs: [], tasks: [] }));
    expect(await screen.findByRole("heading", { name: "What should I take care of?" })).toBeTruthy();
    await screen.findByRole("button", { name: /Engineer/ });
    expect(within(screen.getByRole("navigation", { name: "Pages" })).getByRole("link", { name: "Assistant" }).getAttribute("aria-current")).toBe("page");
    expect((screen.getByRole("textbox", { name: "Job" }) as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByRole("textbox", { name: "Job" }) as HTMLTextAreaElement).placeholder).toMatch(/^Ask for anything/);
    expect(screen.getAllByText("Demo data")).toHaveLength(2);
    // Which data a job runs on is small text, not a pill.
    expect(document.querySelector(".scenario-card .badge")).toBeNull();
    // The boards that would run it are beside the prompt.
    expect(within(screen.getByRole("complementary", { name: "Boards" })).getByText("3 of 4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Student/ }));
    expect(screen.getByText("Running on a demo inbox and calendar")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Engineer/ }));
    expect((screen.getByRole("textbox", { name: "Job" }) as HTMLTextAreaElement).value).toBe(scenarios[1].prompt);
    expect(screen.queryByRole("list", { name: "Plan" })).toBeNull();
  });

  it("runs the picked job with its prompt and speed", async () => {
    const posts = mock(cluster({ jobs: [], tasks: [] }));
    fireEvent.click(await screen.findByRole("button", { name: /Engineer/ }));
    fireEvent.change(screen.getByLabelText("Speed"), { target: { value: "slow" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await act(async () => {});
    expect(posts).toEqual([["/api/assistant/run", { scenario: "engineer", prompt: scenarios[1].prompt, pace: "slow" }]]);
  });

  it("routes an open ended request through the Assistant model, then runs it as an agent job", async () => {
    const posts: Array<{ path: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        return path.endsWith("/api/assistant/route")
          ? Response.json({ destination: "agent" })
          : Response.json({ job: { id: "J-9" } }, { status: 201 });
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(cluster({ jobs: [], tasks: [] }));
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    const prompt = await screen.findByRole("textbox", { name: "Job" });
    fireEvent.change(prompt, { target: { value: "Research the latest market changes" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(posts.map((post) => post.path)).toEqual(["/api/assistant/route", "/api/assistant/run"]));
    // No scenario: the gateway starts an agent job, in the person's time zone.
    expect(posts[1].body).toEqual({ prompt: "Research the latest market changes", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  it("keeps the boards in view beside the chat when a request is an action in the user's apps", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        return path.endsWith("/api/assistant/route")
          ? Response.json({ destination: "today" })
          : Response.json({ ready: false, question: "Which ticket?" });
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(cluster({ jobs: [], tasks: [] }));
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Job" }), { target: { value: "Move my ticket to done" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const boards = await screen.findByLabelText("Boards");
    expect(within(boards).getByText("3 of 4")).toBeTruthy();
    expect(within(boards).getByText("Board 1")).toBeTruthy();
    expect(screen.getByText("“Move my ticket to done”")).toBeTruthy();
    expect(await screen.findByRole("textbox", { name: "Reply to the Assistant" })).toBeTruthy();
  });

  it("runs anything the route does not send to Today as an agent job, without the person's items", async () => {
    const posts: Array<{ path: string; body: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        posts.push({ path, body: String(init.body ?? "") });
        return path.endsWith("/api/assistant/route") ? Response.json({ destination: "answer" }) : Response.json({ job: { id: "J-1" } });
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(cluster({ jobs: [], tasks: [] }));
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Job" }), { target: { value: "What do I need to do today?" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(posts.map((post) => post.path)).toEqual(["/api/assistant/route", "/api/assistant/run"]));
    // "answer" is a destination from before the agent; the boards now read the apps themselves.
    expect(JSON.parse(posts[1].body)).toEqual({ prompt: "What do I need to do today?", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  it("locks the composer after Run while the server answers", async () => {
    const posts: unknown[] = [];
    let answer = () => {};
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        posts.push(path);
        await new Promise<void>((resolve) => (answer = resolve));
        return Response.json({ job: { id: "J-9" } }, { status: 201 });
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(cluster({ jobs: [], tasks: [] }));
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Engineer/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Run" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const working = await screen.findByRole("button", { name: "Working" });
    expect(working.hasAttribute("disabled")).toBe(true);
    fireEvent.click(working);
    expect(posts).toHaveLength(1);
    await act(async () => answer());
    expect(posts).toEqual(["/api/assistant/run"]);
  });

  it("says it is deciding how to handle a typed request while the router answers", async () => {
    let route = () => {};
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        if (path.endsWith("/api/assistant/route")) {
          await new Promise<void>((resolve) => (route = resolve));
          return Response.json({ destination: "agent" });
        }
        return new Promise<Response>(() => {});
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(cluster({ jobs: [], tasks: [] }));
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    fireEvent.change(await screen.findByRole("textbox", { name: "Job" }), { target: { value: "What is waiting on me?" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("Deciding how to handle this…")).toBeTruthy();
    // Once it is an agent job, the line goes while the job starts.
    await act(async () => route());
    expect(screen.queryByText("Deciding how to handle this…")).toBeNull();
    expect(screen.getByRole("button", { name: "Working" })).toBeTruthy();
  });

  it("guards Run before a deferred view transition callback executes", async () => {
    const calls: string[] = [];
    const transitions: Array<() => void> = [];
    let finishRequest = () => {};
    const previous = Object.getOwnPropertyDescriptor(document, "startViewTransition");
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: (update: () => void) => { transitions.push(update); return {}; },
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        calls.push(path);
        await new Promise<void>((resolve) => { finishRequest = resolve; });
        return Response.json({ job: { id: "J-9" } }, { status: 201 });
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(cluster({ jobs: [], tasks: [] }));
    }));
    try {
      window.history.replaceState({}, "", "/assistant");
      render(<App />);
      fireEvent.click(await screen.findByRole("button", { name: /Engineer/ }));
      fireEvent.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => expect(calls).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: "Run" }));
      expect(calls).toHaveLength(1);
      await act(async () => {
        transitions[0]();
        finishRequest();
      });
      expect(calls).toHaveLength(1);
    } finally {
      if (previous) Object.defineProperty(document, "startViewTransition", previous);
      else Reflect.deleteProperty(document, "startViewTransition");
    }
  });

  it("offers to retry when the example jobs could not be loaded", async () => {
    let down = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = String(url);
      if (path.endsWith("/api/assistant/scenarios")) return down ? Response.json({ error: "The app server is busy." }, { status: 503 }) : Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(cluster({ jobs: [], tasks: [] }));
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toContain("The app server is busy.");
    down = false;
    fireEvent.click(within(banner).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /Engineer/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why Run is off while too few boards are up", async () => {
    mock(cluster({ jobs: [], tasks: [], orchestrator: null, nodes: [node("Q-01", { up: false }), node("Q-02"), node("Q-03"), node("Q-04", { up: false })] }));
    // It says what a job needs, and links to Cluster, where a board can be restarted.
    const link = await screen.findByRole("link", { name: "Restart a board on Cluster" });
    expect(link.parentElement?.textContent).toBe("A job needs 3 of 4 boards up, and 2 are. Restart a board on Cluster");
    expect(screen.getByRole("button", { name: "Run" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(link);
    expect(screen.getByRole("heading", { name: "Cluster", level: 1 })).toBeTruthy();
  });
});

describe("Assistant: watch", () => {
  it("shows the phase, a one-line narration, and each board's chip and count in a few words", async () => {
    mock(cluster());
    const stage = await screen.findByRole("region", { name: "Cluster" });
    expect(screen.getByRole("list", { name: "Plan" }).querySelector("[aria-current=step]")?.textContent).toBe("Research + slots");
    const orchestrator = within(stage).getByLabelText("Orchestrator");
    expect(orchestrator.textContent).toContain("Split into 2 · 0 back");
    // Its list of pieces says who has each.
    const pieces = within(orchestrator).getByRole("list", { name: "Pieces" });
    expect(within(pieces).getByText("Northwind site").parentElement?.textContent).toContain("→ B3");
    expect(within(pieces).getByText("Mon–Wed slots").parentElement?.textContent).toContain("→ B2");

    const board3 = within(stage).getByRole("group", { name: "Board 3" });
    expect(within(board3).getByText("Northwind site")).toBeTruthy();
    expect(within(board3).getByText("Reading websites · 1/2")).toBeTruthy();
    // Its sketch shows the real page it is on: the second of two at 50%.
    expect(board3.querySelector(".preview .url")?.textContent).toBe("parcelandpine.example");
    expect(board3.getAttribute("title")).toBe("Read northwind-robotics.example and write what they do and what to prepare");

    // Board 4 died holding a step; Board 2 has it now.
    const board4 = within(stage).getByRole("group", { name: "Board 4" });
    expect(within(board4).getByText("Mon–Wed slots")).toBeTruthy();
    expect(within(board4).getByText("Down · given to Board 2")).toBeTruthy();
    expect(within(within(stage).getByRole("group", { name: "Board 2" })).getByText("Checking days · 1/3")).toBeTruthy();
    // The narration follows the cluster's clock, which it picks up a moment after the first poll.
    await waitFor(() => expect(stage.querySelector(".narration")?.textContent).toBe("Orchestrator gave Board 4's Mon–Wed slots to Board 2"));
  });

  it("restarts a dead board from its card, and stops the job", async () => {
    const posts = mock(cluster());
    const stage = await screen.findByRole("region", { name: "Cluster" });
    fireEvent.click(within(within(stage).getByRole("group", { name: "Board 4" })).getByRole("button", { name: "Restart" }));
    const stops = screen.getAllByRole("button", { name: "Stop" });
    fireEvent.click(stops[stops.length - 1]);
    await act(async () => {});
    expect(posts).toEqual([["/api/cluster/nodes/Q-04/start", {}], ["/api/assistant/stop", { job: "J-4" }]]);
  });

  it("shows the activity log while the job is running", async () => {
    mock(cluster());
    const log = await screen.findByRole("list", { name: "Log" });
    expect(within(log).getByText("Board 2 sent back “2 replies”")).toBeTruthy();
    expect(within(log).getByText("Orchestrator gave Board 4's “Mon–Wed slots” to Board 2")).toBeTruthy();
  });

  it("warns when the cluster stops answering mid-job, and keeps the last state", async () => {
    let up = true;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = String(url);
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return up ? Response.json(cluster()) : Response.json({}, { status: 503 });
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    await screen.findByRole("region", { name: "Cluster" });
    up = false;
    expect(await screen.findByText("The cluster is not reachable. Showing the last received state.")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Cluster" })).toBeTruthy();
  });

  it("while the boards elect a new orchestrator, says so", async () => {
    mock(cluster({ orchestrator: null, nodes: [node("Q-01", { up: false }), node("Q-02", { role: "candidate" }), node("Q-03"), node("Q-04")] }));
    const stage = await screen.findByRole("region", { name: "Cluster" });
    expect(stage.querySelector(".narration")?.textContent).toBe("Orchestrator died. Boards are electing a new one…");
    expect(within(stage).getByLabelText("Orchestrator").textContent).toContain("Electing…");
    expect(within(within(stage).getByRole("group", { name: "Board 2" })).getByText("Voting")).toBeTruthy();
  });

  it("when too few boards are up to elect an orchestrator, says how many it takes", async () => {
    mock(cluster({ orchestrator: null, nodes: [node("Q-01", { up: false }), node("Q-02"), node("Q-03"), node("Q-04", { up: false })] }));
    const stage = await screen.findByRole("region", { name: "Cluster" });
    expect(stage.querySelector(".narration")?.textContent).toBe("Only 2 of 4 boards are up, and it takes 3 to elect an orchestrator. Restart a board to carry on.");
    expect(within(stage).getByLabelText("Orchestrator").textContent).toContain("No orchestrator");
    expect(within(stage).queryByText(/others are electing/)).toBeNull();
  });
});

describe("Assistant: report", () => {
  const result = {
    headline: "6 companies replied and 4 want an interview.",
    stats: [{ value: "6", label: "replied" }, { value: "4", label: "want an interview" }, { value: "All", label: "fit your week" }],
    sections: [
      { title: "Companies that replied", kind: "table", columns: ["Company", "Reply", "Suggested interview time"], rows: [["Northwind Robotics", "Interview request", "Mon Oct 26, 1:30 PM–2:15 PM"]] },
      { title: "Prep briefs", kind: "cards", cards: [{ title: "Northwind Robotics", subtitle: "Autonomous forklifts", lines: ["Know the product: Pathfinder.", "Ask about the news."] }] },
    ],
  };

  it("opens empty even when an earlier job has finished", async () => {
    mock(cluster({ jobs: [{ ...plan({ stage: 2, result }), doneAt: now - 1000, nodes: 3 }] }));
    expect(await screen.findByRole("heading", { name: "What should I take care of?" })).toBeTruthy();
  });

  it("still shows the report of a job followed to another page and back", async () => {
    let state = cluster();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = String(url);
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/(connection|activity)$/);
      if (source?.[2] === "connection") return Response.json({ [source[1]]: { configured: false, connected: false, enabled: false } });
      if (source) return Response.json({ events: [] });
      return Response.json(state);
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    await screen.findByRole("region", { name: "Cluster" });
    const nav = within(screen.getByRole("navigation", { name: "Pages" }));
    fireEvent.click(nav.getByRole("link", { name: "Cluster" }));
    state = cluster({ jobs: [{ ...plan({ stage: 2, result }), doneAt: now - 1000, nodes: 3 }] });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    fireEvent.click(nav.getByRole("link", { name: "Assistant" }));
    expect(await screen.findByText("6 companies replied and 4 want an interview.")).toBeTruthy();
  });

  it("drops a failed Stop's error when going back to ask for another job", async () => {
    let state = cluster();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        state = cluster({ jobs: [{ ...plan({ stage: 2, result }), doneAt: now - 1000, nodes: 3 }] });
        return Response.json({ error: "The job already finished." }, { status: 409 });
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(state);
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    const stops = await screen.findAllByRole("button", { name: "Stop" });
    fireEvent.click(stops[stops.length - 1]);
    expect((await screen.findByRole("alert")).textContent).toBe("The job already finished.");
    fireEvent.click(await screen.findByRole("button", { name: "Run another job" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leads with a headline and stat tiles, puts each section in a tab, and goes back to ask for another", async () => {
    let state = cluster({ jobs: [], tasks: [] });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url);
      if (init?.method === "POST") {
        state = cluster({ jobs: [{ ...plan({ stage: 2, result }), doneAt: now - 1000, nodes: 3 }] });
        return Response.json({ job: { id: "J-4" } }, { status: 201 });
      }
      if (path.endsWith("/api/assistant/scenarios")) return Response.json({ scenarios });
      const source = path.match(/\/api\/(jira|slack|github)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      return Response.json(state);
    }));
    window.history.replaceState({}, "", "/assistant");
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Engineer/ }));
    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    expect(await screen.findByText("6 companies replied and 4 want an interview.")).toBeTruthy();
    const tiles = screen.getByRole("list", { name: "Summary" });
    expect(within(tiles).getByText("fit your week")).toBeTruthy();
    expect(screen.getByRole("cell", { name: "Mon Oct 26, 1:30 PM–2:15 PM" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Prep briefs" }));
    expect(screen.getByText("Know the product: Pathfinder.")).toBeTruthy();
    // A demo job's breakdown stays closed, and it read no apps.
    expect(screen.getByRole("button", { name: "See how the boards split it" }).getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".report-read")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run another job" }));
    expect(screen.getByRole("heading", { name: "What should I take care of?" })).toBeTruthy();
  });
});

describe("Assistant: agent jobs", () => {
  const PROMPT = "What is blocking me this week across Jira, GitHub and Slack?";
  const limits = { turns: 40, stepTurns: 12, steps: 8, fanout: 6, deadlineMs: 900_000 };
  const agentJob = (agent: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) => ({ id: "J-12", name: PROMPT, queuedAt: now - 20_000, doneAt: null, nodes: null, agent: { prompt: PROMPT, tools: ["slack.messages"], limits, turns: 1, steps: 1, waitingSince: null, result: null, ...agent }, ...fields });
  // An agent step as the shared cluster state carries it: how many turns, never the turns themselves.
  const agentStep = (id: string, fields: Record<string, unknown> = {}) => ({ id, input: `Work out: ${PROMPT}`, kind: "agent", label: "Work it out", status: "claimed", worker: "Q-02", assignee: "Q-02", after: [], lostBy: [], job: "J-12", progress: 0, budget: 12, turnCount: 1, runs: [run("Q-02", { start: now - 9000 })], ...fields });
  const reply = (thought: string) => JSON.stringify({ thought, action: { type: "tool", tool: "slack.messages", args: {} } });
  const turn = (n: number, fields: Record<string, unknown> = {}) => ({ n, run: 1, worker: "Q-02", kind: "tool", tool: "slack.messages", ok: true, reply: reply(`Thought ${n}`), observation: `Seen ${n}`, ms: 800, ...fields });
  // Every board up, so no step is shown as lost unless a test says so.
  const allUp = [node("Q-01", { role: "orchestrator" }), node("Q-02"), node("Q-03"), node("Q-04")];
  const agentCluster = (jobs: unknown[], tasks: unknown[], fields: Record<string, unknown> = {}) => cluster({ jobs, tasks, nodes: allUp, ...fields });

  const COMMENT = "Thanks for the report.\n<script>window.hacked = true</script>\n\nI'll look at it today.";
  const proposal = (fields: Record<string, unknown> = {}) => ({ id: "A-3", gate: "T-2", tool: "github.comment", args: { repository: "team/app", number: 15, body: COMMENT }, why: "Maya asked for an update on the bug.", sha: "sha-1", status: "proposed", proposedAt: now, ...fields });
  // A job waiting at its gate for the comment above.
  const waitingState = () => agentCluster([agentJob({ waitingSince: now - 1000, turns: 2, steps: 2 })], [
    agentStep("T-1", { status: "done", turnCount: 2, runs: [run("Q-02", { start: now - 9000, end: now - 2000, to: 1, outcome: "done" })] }),
    agentStep("T-2", { kind: "gate", label: "Approval", status: "queued", worker: null, runs: [], turnCount: undefined, budget: undefined }),
    agentStep("T-3", { label: "Continue", status: "queued", worker: null, after: ["T-2"], runs: [], turnCount: 0 }),
  ]);
  const waitingDetail = (action = proposal()) => ({
    job: agentJob({ waitingSince: now - 1000, turns: 2, steps: 2 }),
    steps: [
      agentStep("T-1", { status: "done", turns: [turn(1, { tool: "github.my_issues", reply: reply("Find the issue") }), turn(2, { kind: "propose", tool: "github.comment", ok: undefined, observation: undefined })] }),
      agentStep("T-2", { kind: "gate", label: "Approval", status: "queued", worker: null, runs: [] }),
      agentStep("T-3", { label: "Continue", status: "queued", worker: null, after: ["T-2"], runs: [], turns: [] }),
    ],
    actions: [action],
  });

  type Call = { path: string; method: string; body: unknown };
  let calls: Call[];
  let state: unknown;
  // The owner's detail of J-12, or the gateway's answer when it is not theirs to read.
  let detail: unknown;
  let post: (path: string, body: unknown) => Response | Promise<Response>;

  beforeEach(() => {
    calls = [];
    state = agentCluster([], []);
    detail = Response.json({ error: "No such job." }, { status: 404 });
    post = (path) => path.endsWith("/api/assistant/route") ? Response.json({ destination: "agent" }) : Response.json({ job: { id: "J-12" } }, { status: 201 });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).replace(/^\/snapdragons/, "");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, method, body });
      if (method === "POST") return post(path, body);
      if (path === "/api/assistant/scenarios") return Response.json({ scenarios });
      if (path === "/api/assistant/jobs/J-12") return detail instanceof Response ? detail.clone() : Response.json(detail);
      const source = path.match(/^\/api\/(\w+)\/connection$/)?.[1];
      if (source) return Response.json({ [source]: { configured: false, connected: false, enabled: false } });
      if (path === "/api/cluster/state") return Response.json(state);
      return Response.json({ error: "Not found" }, { status: 404 });
    }));
  });

  function open() {
    window.history.replaceState({}, "", "/assistant");
    return render(<App />);
  }

  const detailGets = () => calls.filter((call) => call.method === "GET" && call.path === "/api/assistant/jobs/J-12").length;
  const decisions = () => calls.filter((call) => call.path.endsWith("/decide"));
  const narration = () => screen.getByRole("region", { name: "Cluster" }).querySelector(".narration")?.textContent;
  // Long enough for the page's next poll of the cluster state.
  const nextPoll = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });

  it("follows the agent job a typed request started, drawn on the boards like any job", async () => {
    post = (path) => {
      if (path.endsWith("/api/assistant/route")) return Response.json({ destination: "agent" });
      state = agentCluster([agentJob()], [agentStep("T-1")]);
      return Response.json({ job: { id: "J-12" } }, { status: 201 });
    };
    open();
    const prompt = await screen.findByRole("textbox", { name: "Job" });
    // Speed paces the demo scenarios only.
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.change(prompt, { target: { value: PROMPT } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    const stage = await screen.findByRole("region", { name: "Cluster" });
    expect(calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/assistant/route", "/api/assistant/run"]);
    expect(screen.getByRole("list", { name: "Plan" }).querySelector("[aria-current=step]")?.textContent).toBe("Work it out");
    expect(within(stage).getByLabelText("Orchestrator").textContent).toContain("Work it out · Board 2");
    const board2 = within(stage).getByRole("group", { name: "Board 2" });
    expect(within(board2).getByText("Work it out")).toBeTruthy();
    expect(within(board2).getByText("Taking turns · 1/12")).toBeTruthy();
    // The prompt is the title, shown once, never cut off mid-word.
    expect(document.querySelector(".run-summary")?.textContent).toBe(PROMPT);
  });

  it("draws an agent job from the cluster state alone, when its detail cannot be read", async () => {
    // No plan anywhere in the state: everything the page draws comes through the adapter.
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    open();
    await screen.findByRole("region", { name: "Cluster" });
    await waitFor(() => expect(narration()).toBe("Board 2 on work it out"));
    expect(screen.getByRole("button", { name: "Simulate a failure" })).toBeTruthy();
    expect(detailGets()).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Show turns/ })).toBeNull();
  });

  it("never follows someone else's agent job, even one waiting for their approval", async () => {
    state = agentCluster([{ ...agentJob({ prompt: "Private", waitingSince: now }), name: "Private", private: true }], [agentStep("T-1", { input: "Private" })]);
    open();
    expect(await screen.findByRole("heading", { name: "What should I take care of?" })).toBeTruthy();
    await nextPoll();
    expect(detailGets()).toBe(0);
  });

  it("reads the job's turns only when the cluster state shows it changed, and shows new ones as they land", async () => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    detail = { job: agentJob(), steps: [agentStep("T-1", { turns: [turn(1)] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (1)" }));
    expect(screen.getByText("Thought 1")).toBeTruthy();
    const gets = detailGets();
    await nextPoll();
    expect(detailGets()).toBe(gets);

    state = agentCluster([agentJob({ turns: 2 })], [agentStep("T-1", { turnCount: 2 })]);
    detail = { job: agentJob({ turns: 2 }), steps: [agentStep("T-1", { turns: [turn(1), turn(2, { tool: "jira.my_issues", ok: false })] })], actions: [] };
    expect(await screen.findByText("Thought 2")).toBeTruthy();
    expect(screen.getByText("Read your open Jira issues")).toBeTruthy();
    expect(screen.getByText("Failed")).toBeTruthy();
  });

  it("names each app's searches and reads in words in the turn list", async () => {
    const tools = ["jira.search", "github.item", "slack.thread", "slack.history", "outlook.recent", "teams.chat", "notion.rows", "notion.api"];
    state = agentCluster([agentJob({ turns: tools.length })], [agentStep("T-1", { turnCount: tools.length })]);
    detail = { job: agentJob({ turns: tools.length }), steps: [agentStep("T-1", { turns: tools.map((tool, index) => turn(index + 1, { tool })) })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: `Show turns (${tools.length})` }));
    const rows = within(screen.getByRole("list", { name: "Turns of Work it out" })).getAllByRole("button");
    expect(rows.map((row) => row.querySelector(".turn-did")?.textContent)).toEqual([
      "Search Jira",
      "Read a GitHub issue or pull request",
      "Read a Slack thread",
      "Read a Slack conversation",
      "Read the newest mail in an Outlook folder",
      "Read a Teams chat",
      "Read a Notion database",
      "Read something else in Notion",
    ]);
  });

  it("keeps the turns on screen when reading them again fails", async () => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    detail = { job: agentJob(), steps: [agentStep("T-1", { turns: [turn(1)] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (1)" }));
    detail = Response.json({ error: "Cluster unavailable." }, { status: 503 });
    state = agentCluster([agentJob({ turns: 2 })], [agentStep("T-1", { turnCount: 2 })]);
    const gets = detailGets();
    await waitFor(() => expect(detailGets()).toBeGreaterThan(gets));
    expect(screen.getByText("Thought 1")).toBeTruthy();
  });

  it("shows a three-way split as a stage of parts, one board on each", async () => {
    const part = (id: string, board: string, label: string) => agentStep(id, { child: true, label, input: label, worker: board, assignee: board, budget: 4, runs: [run(board, { start: now - 9000 })] });
    state = agentCluster([agentJob({ steps: 5 })], [
      agentStep("T-1", { status: "done", runs: [run("Q-02", { start: now - 15_000, end: now - 10_000, to: 1, outcome: "done" })] }),
      part("T-2", "Q-02", "Jira"),
      part("T-3", "Q-03", "GitHub"),
      part("T-4", "Q-04", "Slack"),
      agentStep("T-5", { label: "Put it together", status: "queued", worker: null, after: ["T-2", "T-3", "T-4"], runs: [], turnCount: 0 }),
    ]);
    open();
    const stage = await screen.findByRole("region", { name: "Cluster" });
    const plan = screen.getByRole("list", { name: "Plan" });
    expect([...plan.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["Work it out", "Parts", "Put it together"]);
    expect(plan.querySelector("[aria-current=step]")?.textContent).toBe("Parts");
    expect(within(stage).getByLabelText("Orchestrator").textContent).toContain("Split into 3 · 0 back");
    expect(["Board 2", "Board 3", "Board 4"].map((name) => within(within(stage).getByRole("group", { name })).getByText(/^(Jira|GitHub|Slack)$/).textContent)).toEqual(["Jira", "GitHub", "Slack"]);
  });

  it("says what a finished part found in a few words, and counts only results the boards sent back", async () => {
    const part = (id: string, board: string, label: string, fields: Record<string, unknown> = {}) => agentStep(id, { child: true, label, input: label, worker: board, assignee: board, budget: 4, runs: [run(board, { start: now - 9000 })], ...fields });
    const tasks = [
      agentStep("T-1", { status: "done", runs: [run("Q-03", { start: now - 15_000, end: now - 10_000, to: 1, outcome: "done" })] }),
      part("T-2", "Q-02", "Jira", { status: "done", turnCount: 2, runs: [run("Q-02", { start: now - 9000, end: now - 4000, to: 1, outcome: "done" })] }),
      part("T-3", "Q-03", "GitHub"),
      part("T-4", "Q-04", "Slack"),
    ];
    state = agentCluster([agentJob({ steps: 4 })], tasks);
    detail = { job: agentJob({ steps: 4 }), steps: [...tasks.slice(0, 1), { ...tasks[1], answer: "Three of your **open** Jira issues are blocked: 1. APP-101 waits on OPS-88." }, ...tasks.slice(2)], actions: [] };
    open();
    const stage = await screen.findByRole("region", { name: "Cluster" });
    const orchestrator = within(stage).getByLabelText("Orchestrator");
    expect(orchestrator.textContent).toContain("Split into 3 · 1 back");
    // The step that split the work is not a result; the Jira part is.
    expect(orchestrator.querySelector(".results-count")?.textContent).toBe("1 result collected");
    await waitFor(() => expect(within(within(stage).getByRole("group", { name: "Board 2" })).getByText("Sent “Three of your open Jira issues…”")).toBeTruthy());
    expect(within(within(orchestrator).getByRole("list", { name: "Pieces" })).getByText("✓ Three of your open Jira issues…")).toBeTruthy();
    const log = within(screen.getByRole("list", { name: "Log" }));
    expect(log.getByText("Board 3 sent back “3 parts”")).toBeTruthy();
    expect(log.getByText("Board 2 sent back “Three of your open Jira issues…”")).toBeTruthy();
  });

  it("quotes a board's result only when it is words from an answer", async () => {
    state = agentCluster([agentJob({ turns: 2, steps: 3 })], [
      agentStep("T-1", { status: "done", runs: [run("Q-02", { start: now - 9000, end: now - 2000, to: 1, outcome: "done" })] }),
      agentStep("T-2", { kind: "gate", label: "Approval", status: "done", worker: null, assignee: null, runs: [], turnCount: undefined, budget: undefined }),
      agentStep("T-3", { label: "Continue", worker: "Q-03", assignee: "Q-03", after: ["T-2"], turnCount: 0, runs: [run("Q-03", { start: now - 500 })] }),
    ]);
    open();
    const stage = await screen.findByRole("region", { name: "Cluster" });
    // Without the job's detail there is no answer to quote, only how many turns it took.
    expect(within(within(stage).getByRole("group", { name: "Board 2" })).getByText("Sent 1 turn")).toBeTruthy();
  });

  it.each([["done", "approved"], ["rejected", "rejected"]])("says an approval whose change is %s was %s", async (status, word) => {
    const done = (id: string, fields: Record<string, unknown> = {}) => agentStep(id, { status: "done", runs: [run("Q-02", { start: now - 9000, end: now - 2000, to: 1, outcome: "done" })], ...fields });
    const gate = agentStep("T-2", { kind: "gate", label: "Approval", status: "done", worker: null, assignee: null, runs: [], turnCount: undefined, budget: undefined });
    const steps = [done("T-1"), gate, done("T-3", { label: "Continue", after: ["T-2"] })];
    const finished = agentJob({ result: "Done. Nothing else changed.\n\nThat is all.", turns: 2 }, { doneAt: now - 1000, nodes: 1 });
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    detail = { job: finished, steps, actions: [proposal({ status })] };
    open();
    await screen.findByRole("region", { name: "Cluster" });
    state = agentCluster([finished], steps);
    const row = (await screen.findByText("Approval", { selector: ".breakdown li span" })).parentElement!;
    await waitFor(() => expect(row.querySelector(".breakdown-result")?.textContent).toBe(word));
  });

  it("says when another board took a step over from one that died", async () => {
    state = agentCluster([agentJob({ turns: 3 })], [agentStep("T-1", {
      lostBy: ["Q-04"],
      turnCount: 3,
      runs: [run("Q-04", { start: now - 9000, end: now - 6000, outcome: "lost" }), run("Q-02", { start: now - 5000 })],
    })], { nodes: [node("Q-01", { role: "orchestrator" }), node("Q-02"), node("Q-03"), node("Q-04", { up: false, role: undefined })] });
    open();
    const stage = await screen.findByRole("region", { name: "Cluster" });
    expect(within(within(stage).getByRole("group", { name: "Board 4" })).getByText("Down · given to Board 2")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Log" })).getByText("Orchestrator gave Board 4's “Work it out” to Board 2")).toBeTruthy();
  });

  it("shows which board took each turn, and where another board took the step over", async () => {
    const lost = { lostBy: ["Q-04"], turnCount: 3, runs: [run("Q-04", { start: now - 9000, end: now - 6000, outcome: "lost" }), run("Q-02", { start: now - 5000 })] };
    state = agentCluster([agentJob({ turns: 3 })], [agentStep("T-1", lost)]);
    detail = { job: agentJob({ turns: 3 }), steps: [agentStep("T-1", { ...lost, turns: [turn(1, { worker: "Q-04" }), turn(2, { run: 2 }), turn(3, { run: 2 })] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (3)" }));
    const rows = [...within(screen.getByRole("list", { name: "Turns of Work it out" })).getAllByRole("button")];
    expect(rows.map((row) => row.querySelector(".turn-board")?.textContent)).toEqual(["Board 4", "Board 2 took over", "Board 2"]);
    expect(rows.map((row) => row.querySelector(".turn-board")?.classList.contains("is-takeover"))).toEqual([false, true, true]);
  });

  it("does not say a board took over a step it picked up again itself", async () => {
    const again = { turnCount: 3, runs: [run("Q-02", { start: now - 9000, end: now - 6000, outcome: "lost" }), run("Q-02", { start: now - 5000 })] };
    state = agentCluster([agentJob({ turns: 3 })], [agentStep("T-1", again)]);
    detail = { job: agentJob({ turns: 3 }), steps: [agentStep("T-1", { ...again, turns: [turn(1), turn(2, { run: 2 }), turn(3, { run: 2 })] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (3)" }));
    const rows = [...within(screen.getByRole("list", { name: "Turns of Work it out" })).getAllByRole("button")];
    expect(rows.map((row) => row.querySelector(".turn-board")?.textContent)).toEqual(["Board 2", "Board 2", "Board 2"]);
    expect(rows.map((row) => row.querySelector(".turn-board")?.classList.contains("is-takeover"))).toEqual([false, false, false]);
  });

  it("says a board took over when the board before it died before taking a turn", async () => {
    const lost = { lostBy: ["Q-04"], turnCount: 2, runs: [run("Q-04", { start: now - 9000, end: now - 6000, outcome: "lost" }), run("Q-02", { start: now - 5000 })] };
    state = agentCluster([agentJob({ turns: 2 })], [agentStep("T-1", lost)]);
    detail = { job: agentJob({ turns: 2 }), steps: [agentStep("T-1", { ...lost, turns: [turn(1, { run: 2 }), turn(2, { run: 2 })] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (2)" }));
    const rows = [...within(screen.getByRole("list", { name: "Turns of Work it out" })).getAllByRole("button")];
    expect(rows.map((row) => row.querySelector(".turn-board")?.textContent)).toEqual(["Board 2 took over", "Board 2"]);
    expect(rows.map((row) => row.querySelector(".turn-board")?.classList.contains("is-takeover"))).toEqual([true, true]);
  });

  it("goes by the earlier turns' boards when the step's runs do not reach back that far", async () => {
    const old = { turnCount: 3, runs: [] };
    state = agentCluster([agentJob({ turns: 3 })], [agentStep("T-1", old)]);
    detail = { job: agentJob({ turns: 3 }), steps: [agentStep("T-1", { ...old, turns: [turn(1, { worker: "Q-04" }), turn(2, { run: 2 }), turn(3, { run: 2 })] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (3)" }));
    const rows = [...within(screen.getByRole("list", { name: "Turns of Work it out" })).getAllByRole("button")];
    expect(rows.map((row) => row.querySelector(".turn-board")?.textContent)).toEqual(["Board 4", "Board 2 took over", "Board 2"]);
    expect(rows.map((row) => row.querySelector(".turn-board")?.classList.contains("is-takeover"))).toEqual([false, true, true]);
  });

  it("shows every argument of a proposal as text, and approves it exactly once", async () => {
    state = waitingState();
    detail = waitingDetail();
    open();
    const card = await screen.findByRole("region", { name: "Comment on a GitHub issue or pull request" });
    expect(within(card).getByText("Why: Maya asked for an update on the bug.")).toBeTruthy();
    const values = [...within(card).getByLabelText("What will be sent").querySelectorAll("dd")].map((dd) => dd.textContent);
    expect(values).toEqual(["team/app", "15", COMMENT]);
    expect([...within(card).getByLabelText("What will be sent").querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Repository, or the issue or pull request's link", "Issue or pull request number", "Comment"]);
    expect(document.querySelector("script")).toBeNull();
    expect(narration()).toBe("Waiting for your approval");
    expect(screen.getByRole("list", { name: "Plan" }).querySelector("[aria-current=step]")?.textContent).toBe("Approve");
    expect(screen.getByRole("button", { name: "Waiting for you" })).toBeTruthy();
    // The orchestrator's sketch and the log say the person has it, and no board failure is offered.
    const gateRow = within(within(screen.getByLabelText("Orchestrator")).getByRole("list", { name: "Pieces" })).getByText("Approval").parentElement!;
    expect(gateRow.querySelector(".dispatch-to")?.textContent).toBe("");
    expect(within(gateRow).getByText("waiting for you")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Log" })).getByText("Orchestrator asked for your approval")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Simulate a failure" })).toBeNull();

    let answer!: (response: Response) => void;
    post = () => new Promise((resolve) => { answer = resolve; });
    const approve = within(card).getByRole("button", { name: "Approve" });
    fireEvent.click(approve);
    fireEvent.click(approve);
    expect(decisions()).toHaveLength(1);
    expect(decisions()[0]).toMatchObject({ path: "/api/assistant/actions/A-3/decide", body: { approve: true, sha: "sha-1" } });
    expect((approve as HTMLButtonElement).disabled).toBe(true);
    expect((within(card).getByRole("button", { name: "Reject" }) as HTMLButtonElement).disabled).toBe(true);
    // Nothing changes until the server answers.
    expect(within(card).getByText("Waiting for your decision. Nothing has been sent.")).toBeTruthy();

    await act(async () => answer(Response.json({ action: proposal({ status: "done", outcome: "Commented on team/app#15." }) })));
    expect(await within(card).findByText("Done: Commented on team/app#15.")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "Approve" })).toBeNull();
    expect(decisions()).toHaveLength(1);
  });

  // One change for each app: every argument labelled in words, a list one item per line, and a yes,
  // a no, a choice or an empty list as what it means there.
  it.each([
    ["jira.update_issue", "Change a Jira issue", { key: "https://acme.atlassian.net/browse/APP-12", priority: "High", labels: [], dueDate: "2026-12-18" },
      ["Jira issue", "Priority", "Labels, replacing the old ones", "Due date"], ["https://acme.atlassian.net/browse/APP-12", "High", "None: all will be removed", "2026-12-18"]],
    ["github.create_issue", "Create a GitHub issue", { repository: "team/app", title: "Login fails on Safari", labels: ["bug", "safari"], assignees: ["octocat"] },
      ["Repository", "Title", "Labels", "Assign to (GitHub logins)"], ["team/app", "Login fails on Safari", "bug\nsafari", "octocat"]],
    ["slack.send", "Send a Slack message", { id: "https://acme.slack.com/archives/C0123ABC/p1712345678000100", text: "On it.", thread: true },
      ["Where to post (a Slack conversation or message, by id or link)", "Message", "Posted"], ["https://acme.slack.com/archives/C0123ABC/p1712345678000100", "On it.", "As a reply in the thread"]],
    ["outlook.mark", "Mark an email read, unread or flagged", { id: "AAMkAD=", read: false, flagged: true },
      ["Email (id or link)", "Read or unread", "Flag"], ["AAMkAD=", "Mark as unread", "Flag for follow-up"]],
    ["teams.send", "Send a Teams message", { chat: "19:abc@thread.v2", text: "Running late." },
      ["Teams chat (id or link)", "Message"], ["19:abc@thread.v2", "Running late."]],
    ["notion.create_page", "Create a Notion page", { parent: "0f1e2d3c4b5a69788796a5b4c3d2e1f0", parentKind: "database", title: "Ship v2" },
      ["Notion page or database it goes in (id or link)", "Under a", "Title"], ["0f1e2d3c4b5a69788796a5b4c3d2e1f0", "Database, as a new row", "Ship v2"]],
  ])("shows every argument of %s in words", async (tool, title, args, labels, values) => {
    state = waitingState();
    detail = waitingDetail(proposal({ tool, args }));
    open();
    const card = await screen.findByRole("region", { name: title });
    const fields = within(card).getByLabelText("What will be sent");
    expect([...fields.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(labels);
    expect([...fields.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual(values);
  });

  it("says what a Jira change removes rather than showing null", async () => {
    state = waitingState();
    detail = waitingDetail(proposal({ tool: "jira.update_issue", args: { key: "APP-12", assignee: null, dueDate: null, storyPointEstimate: null } }));
    open();
    const card = await screen.findByRole("region", { name: "Change a Jira issue" });
    const fields = within(card).getByLabelText("What will be sent");
    expect([...fields.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual(["Jira issue", "Assign to (Jira account id)", "Due date", "Story points"]);
    expect([...fields.querySelectorAll("dd")].map((dd) => dd.textContent)).toEqual(["APP-12", "Nobody: it will be unassigned", "The due date will be removed", "The estimate will be removed"]);
    expect(within(card).queryByText("null")).toBeNull();
  });

  it.each([
    ["jira.update_issue", "Change a Jira issue", { key: "APP-12", description: "" }, "The description will be removed"],
    ["github.update_issue", "Change a GitHub issue or pull request", { repository: "https://github.com/team/app/issues/15", body: "" }, "The description will be removed"],
  ])("says what emptying text in %s removes rather than showing nothing", async (tool, title, args, words) => {
    state = waitingState();
    detail = waitingDetail(proposal({ tool, args }));
    open();
    const card = await screen.findByRole("region", { name: title });
    const fields = within(card).getByLabelText("What will be sent");
    expect([...fields.querySelectorAll("dd")].map((dd) => dd.textContent)[1]).toBe(words);
  });

  it("rejects a proposal", async () => {
    state = waitingState();
    detail = waitingDetail();
    post = () => Response.json({ action: proposal({ status: "rejected" }) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Reject" }));
    expect(await screen.findByText("You rejected this. Nothing was sent.")).toBeTruthy();
    expect(decisions().map((call) => call.body)).toEqual([{ approve: false }]);
  });

  it("shows the server's sentence when an approval is refused, and reads the job again", async () => {
    state = waitingState();
    detail = waitingDetail();
    post = () => Response.json({ error: "That proposal has changed. Look at it again." }, { status: 409 });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    const gets = detailGets();
    expect((await screen.findByRole("alert")).textContent).toBe("That proposal has changed. Look at it again.");
    await waitFor(() => expect(detailGets()).toBeGreaterThan(gets));
    expect(screen.getByText("Waiting for your decision. Nothing has been sent.")).toBeTruthy();
  });

  it("says an uncertain write may or may not have happened", async () => {
    state = waitingState();
    detail = waitingDetail(proposal({ status: "uncertain" }));
    open();
    expect(await screen.findByText("This may or may not have happened — check the app before asking again.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("shows what came back for a write the app was sent but never clearly answered", async () => {
    state = waitingState();
    detail = waitingDetail(proposal({ status: "uncertain", outcome: "Whether the comment was posted on team/app#15 is unknown: check GitHub. GitHub answered with HTTP 503." }));
    open();
    expect(await screen.findByText("Whether the comment was posted on team/app#15 is unknown: check GitHub. GitHub answered with HTTP 503.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("keeps the person's own agent job, with its approval card, beside the chat while a change is prepared", async () => {
    post = (path) => {
      if (path.endsWith("/api/assistant/route")) return Response.json({ destination: "today" });
      return Response.json({ ready: false, question: "Which ticket?" });
    };
    open();
    fireEvent.change(await screen.findByRole("textbox", { name: "Job" }), { target: { value: "Move my ticket to done" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByRole("textbox", { name: "Reply to the Assistant" })).toBeTruthy();
    // The job was started from another tab, and now waits for this person.
    state = waitingState();
    detail = waitingDetail();
    const card = await screen.findByRole("region", { name: "Comment on a GitHub issue or pull request" });
    expect(within(card).getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(within(screen.getByLabelText("Boards")).getByText("4 of 4")).toBeTruthy();
    expect(narration()).toBe("Waiting for your approval");
    expect(screen.getByText("“Move my ticket to done”")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Reply to the Assistant" })).toBeTruthy();
  });

  it("reads a job waiting at its gate again until its approval card comes, and stops once it has", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      // Nothing in the cluster state changes while the job waits, so only a retry can bring the card.
      state = waitingState();
      detail = Response.json({ error: "Cluster unavailable." }, { status: 503 });
      open();
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(detailGets()).toBe(1);
      expect(narration()).toBe("Waiting for your approval");
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();

      detail = waitingDetail();
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(detailGets()).toBe(2);
      expect(within(screen.getByRole("region", { name: "Comment on a GitHub issue or pull request" })).getByRole("button", { name: "Approve" })).toBeTruthy();

      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(detailGets()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps drawing the boards once the approval is decided, without counting it as a board's result", async () => {
    // A person decides an approval, so no board ever claims it: it is done with no runs.
    state = agentCluster([agentJob({ turns: 2, steps: 3 })], [
      agentStep("T-1", { status: "done", turnCount: 2, runs: [run("Q-02", { start: now - 9000, end: now - 2000, to: 1, outcome: "done" })] }),
      agentStep("T-2", { kind: "gate", label: "Approval", status: "done", worker: null, runs: [], turnCount: undefined, budget: undefined }),
      agentStep("T-3", { label: "Continue", worker: "Q-03", assignee: "Q-03", after: ["T-2"], turnCount: 0, runs: [run("Q-03", { start: now - 500 })] }),
    ]);
    detail = { ...waitingDetail(proposal({ status: "done", outcome: "Commented on team/app#15." })), job: agentJob({ turns: 2, steps: 3 }) };
    open();
    const stage = await screen.findByRole("region", { name: "Cluster" });
    expect(within(stage).getByLabelText("Orchestrator").querySelector(".results-count")?.textContent).toBe("1 result collected");
    expect(within(within(stage).getByRole("group", { name: "Board 3" })).getByText("Continue")).toBeTruthy();
  });

  it("brings back a job waiting for approval after the page is opened again", async () => {
    state = waitingState();
    detail = waitingDetail();
    open();
    await screen.findByRole("region", { name: "Comment on a GitHub issue or pull request" });
    cleanup();
    open();
    expect(await screen.findByRole("region", { name: "Comment on a GitHub issue or pull request" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
  });

  it("stops a running agent job through the Assistant's one stop route", async () => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    post = () => Response.json({ job: { id: "J-12" } });
    open();
    await screen.findByRole("region", { name: "Cluster" });
    const stops = screen.getAllByRole("button", { name: "Stop" });
    fireEvent.click(stops[stops.length - 1]);
    await waitFor(() => expect(calls.filter((call) => call.method === "POST").map((call) => [call.path, call.body])).toEqual([["/api/assistant/stop", { job: "J-12" }]]));
  });

  it("reports a finished job's answer as text, what each part found, the changes made, and the turns behind it", async () => {
    const result = "Two things block you.\nBoth are reviews.\n\n**Reviews** owed, 2 * 1 of them **today\n- APP-12 waits on <b>Sam</b>\n- PR #15 needs a **second** approval";
    const done = (id: string, fields: Record<string, unknown> = {}) => agentStep(id, { status: "done", runs: [run("Q-02", { start: now - 9000, end: now - 2000, to: 1, outcome: "done" })], ...fields });
    const finished = agentJob({ result, turns: 3 }, { doneAt: now - 1000, nodes: 2 });
    // Followed while it runs, as a finished job is only shown to the page that followed it.
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    detail = {
      job: finished,
      // It read Jira, tried GitHub and failed, then a part read Slack.
      steps: [done("T-1", { turns: [turn(1, { tool: "jira.my_issues" }), turn(2, { tool: "github.my_issues", ok: false }), turn(3, { kind: "spawn", tool: undefined, ok: undefined, observation: undefined })] }), done("T-2", { child: true, label: "Jira", goal: "Find what blocks you in Jira", answer: "APP-12 waits on Sam.", turns: [turn(1), turn(2)] })],
      actions: [proposal({ status: "done", outcome: "Commented on team/app#15." })],
    };
    open();
    await screen.findByRole("region", { name: "Cluster" });
    state = agentCluster([finished], [done("T-1", { turnCount: 3 }), done("T-2", { child: true, label: "Jira", turnCount: 2 })]);
    expect(await screen.findByText("Two things block you.")).toBeTruthy();
    const answer = screen.getByRole("tabpanel");
    expect(within(answer).getByText("Two things block you.\nBoth are reviews.", { normalizer: (text) => text })).toBeTruthy();
    expect(within(answer).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["APP-12 waits on <b>Sam</b>", "PR #15 needs a second approval"]);
    expect(answer.querySelector("b")).toBeNull();
    // Starred words are bold; a lone pair of stars stays as written.
    expect([...answer.querySelectorAll("strong")].map((bold) => bold.textContent)).toEqual(["Reviews", "second"]);
    expect(within(answer).getByText(/owed, 2 \* 1 of them \*\*today$/).tagName).toBe("P");
    expect(within(screen.getByRole("list", { name: "Summary" })).getByText("changes made").previousElementSibling?.textContent).toBe("1");
    await waitFor(() => expect(document.querySelector(".report-read")?.textContent).toBe("Read Jira and Slack"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "What each part found" })).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: "What each part found" }));
    expect(screen.getByText("APP-12 waits on Sam.")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Changes" }));
    // The change says what the comment said, as text.
    expect(within(screen.getByRole("tabpanel")).getByRole("listitem").textContent).toBe(`Comment on a GitHub issue or pull request: Done: Commented on team/app#15. Comment: “${COMMENT}”`);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();

    // Which board did what is open from the start.
    expect(screen.getByRole("button", { name: "See how the boards split it" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "2 turns" }));
    expect(within(screen.getByRole("list", { name: "Turns of Jira" })).getByText("Thought 2")).toBeTruthy();
  });

  it("lists a new email under Changes with its subject and what it said", async () => {
    const steps = [agentStep("T-1", { status: "done", runs: [run("Q-02", { start: now - 9000, end: now - 2000, to: 1, outcome: "done" })] })];
    const finished = agentJob({ result: "Sent Lee the date.", turns: 2 }, { doneAt: now - 1000, nodes: 1 });
    const email = { to: ["lee@example.com"], cc: [], subject: "Demo date", body: "Thursday at 2." };
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    detail = { job: finished, steps, actions: [proposal({ tool: "outlook.send", args: email, status: "done", outcome: "Sent the email \"Demo date\" to lee@example.com." })] };
    open();
    await screen.findByRole("region", { name: "Cluster" });
    state = agentCluster([finished], steps);
    fireEvent.click(await screen.findByRole("tab", { name: "Changes" }));
    expect(within(screen.getByRole("tabpanel")).getByRole("listitem").textContent).toBe("Send a new email: Done: Sent the email \"Demo date\" to lee@example.com. Subject: “Demo date” Message: “Thursday at 2.”");
  });

  it("leads with more than a bare \"Done.\", and says 1 board, not 1 boards", async () => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    open();
    await screen.findByRole("region", { name: "Cluster" });
    const result = "Done. I posted your comment on team/app#15.\n\nNothing else changed.";
    state = agentCluster([agentJob({ result }, { doneAt: now - 1000, nodes: 1 })], [agentStep("T-1", { status: "done", runs: [run("Q-02", { end: now - 1000, to: 1, outcome: "done" })] })]);
    expect((await screen.findByText("Done. I posted your comment on team/app#15.", { selector: ".headline" })).textContent).toBe("Done. I posted your comment on team/app#15.");
    expect(within(screen.getByRole("list", { name: "Summary" })).getByText("on 1 board")).toBeTruthy();
  });

  it.each([
    ["a heading in bold", "**1. Blocked Jira issues (3)**\n- APP-101 waits on OPS-88.", null],
    ["a heading ending in a colon", "Needs your reply:\n- Ana asks for a date.", null],
    ["a single line, already shown below", "Done. I commented on team/app#15 with your words.", null],
    ["a numbered first line in stars", "**1.** Two things block you. Both are reviews.\n\nMore below.", "Two things block you."],
    ["a bullet with a bold word", "- **APP-12** waits on Sam, and nothing else moves today.\n- PR #15 waits too.", "APP-12 waits on Sam, and nothing else moves today."],
    ["a sentence starting and ending in bold", "**APP-12** is blocked by **OPS-88**\n\nNothing else blocks it.", "APP-12 is blocked by OPS-88"],
  ])("leads an answer that opens with %s with a plain headline, or none", async (_, result, headline) => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    open();
    await screen.findByRole("region", { name: "Cluster" });
    state = agentCluster([agentJob({ result }, { doneAt: now - 1000, nodes: 1 })], [agentStep("T-1", { status: "done", runs: [run("Q-02", { end: now - 1000, to: 1, outcome: "done" })] })]);
    await screen.findByRole("tabpanel");
    expect(document.querySelector(".headline")?.textContent ?? null).toBe(headline);
  });

  it("says why a job stopped before answering", async () => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    open();
    await screen.findByRole("region", { name: "Cluster" });
    state = agentCluster([agentJob({ error: "It used all 40 turns." }, { doneAt: now - 1000 })], [agentStep("T-1", { status: "done", runs: [run("Q-02", { end: now - 1000, to: 1, outcome: "done" })] })]);
    await waitFor(() => expect(narration()).toBe("Stopped: It used all 40 turns."));
    expect(screen.getByRole("button", { name: "Run another job" })).toBeTruthy();
  });

  it("shows what a turn's app sent back as text, never as markup or links", async () => {
    const observation = 'Release plan <img src=x onerror="window.hacked=true"> see <a href="https://evil.test">this</a> and https://example.test/page';
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    detail = { job: agentJob(), steps: [agentStep("T-1", { turns: [turn(1, { tool: "notion.page", observation })] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (1)" }));
    const row = screen.getByRole("button", { name: /Read a Notion page/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    const shown = screen.getByText(observation);
    expect(shown.tagName).toBe("PRE");
    expect(shown.querySelector("img, a")).toBeNull();
    expect(screen.queryByRole("link", { name: /this|example/ })).toBeNull();
    expect(screen.getByText(reply("Thought 1"))).toBeTruthy();
  });

  it("shows a repair turn quietly", async () => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    detail = { job: agentJob(), steps: [agentStep("T-1", { turns: [turn(1, { kind: "repair", tool: undefined, ok: false, reply: "not json", observation: "Your reply was not JSON." })] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (1)" }));
    const row = screen.getByRole("button", { name: /The model's reply could not be used; it tried again/ });
    expect(within(row).queryByText("Failed")).toBeNull();
    fireEvent.click(row);
    expect(screen.getByText("Why it could not be used")).toBeTruthy();
    expect(screen.getByText("Your reply was not JSON.")).toBeTruthy();
  });

  it("says which apps a turn opened, by the names the person knows", async () => {
    state = agentCluster([agentJob()], [agentStep("T-1")]);
    const opened = (n: number, apps: string[]) => turn(n, { kind: "apps", tool: undefined, ok: undefined, apps, reply: reply("I need these apps."), observation: "Open now." });
    detail = { job: agentJob({ turns: 3 }), steps: [agentStep("T-1", { turns: [opened(1, ["jira"]), opened(2, ["jira", "outlook"]), opened(3, ["github", "slack", "notion"])] })], actions: [] };
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Show turns (3)" }));
    expect(screen.getByRole("button", { name: /^Turn1Opened JiraI need these apps\./ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Turn2Opened Jira and OutlookI need/ })).toBeTruthy();
    const three = screen.getByRole("button", { name: /^Turn3Opened GitHub, Slack and NotionI need/ });
    expect(within(three).queryByText("OK")).toBeNull();
  });

  // The link to Connections comes from the gateway's code, never from how its sentence is worded.
  it.each([
    [401, "Connect a source before using Assistant actions.", "no_source", true],
    [400, "Turn on Slack or Jira first.", "no_source", true],
    [400, "Connect a source and turn it on before asking the agent.", undefined, false],
    [429, "You already have 2 requests running. Wait for one to finish, or stop one.", undefined, false],
  ])("says what a %i from the route means: %s (code %s)", async (status, error, code, connect) => {
    post = () => Response.json({ error, code }, { status });
    open();
    fireEvent.change(await screen.findByRole("textbox", { name: "Job" }), { target: { value: "Tidy my week" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(error);
    expect(Boolean(within(alert).queryByRole("link", { name: "Open Connections" }))).toBe(connect);
  });
});
