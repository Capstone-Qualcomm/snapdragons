import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../../App";
import { titles } from "../Today/sources";

// A source request for any source the app knows, so one added to the app is mocked here too.
const sourceRoute = (url: string) => {
  const match = String(url).match(/\/api\/(\w+)\/(connection|activity)$/);
  return match && match[1] in titles ? { name: match[1], route: match[2] } : null;
};
const notSetUp = (name: string) => Response.json({ [name]: { configured: false, connected: false, enabled: false } });

const now = 1_000_000;
const node = (id: string, fields: Record<string, unknown> = {}) => ({ id, up: true, member: true, role: "worker", term: 3, votes: [], members: ["Q-01", "Q-02", "Q-03"], commitIndex: 40, lastIndex: 41, electionIn: 1800, quietFor: 100, ...fields });
const run = (worker: string, fields: Record<string, unknown> = {}) => ({ worker, start: now - 4000, heardAt: now - 1000, end: null, from: 0, to: 0.5, outcome: "running", ...fields });
const task = (id: string, input: string, fields: Record<string, unknown> = {}) => ({ id, input, status: "queued", worker: null, lostBy: [], job: "J-2", after: [], progress: 0, runs: [], ...fields });

function cluster(fields: Record<string, unknown> = {}) {
  return {
    tasks: [],
    jobs: [],
    workers: [],
    terms: [],
    events: [],
    now,
    auto: true,
    maxNodes: 6,
    orchestrator: "Q-02",
    term: 3,
    members: ["Q-01", "Q-02", "Q-03"],
    nodes: [node("Q-01"), node("Q-02", { role: "orchestrator" }), node("Q-03")],
    ...fields,
  };
}

// Answers the cluster's GET with the given state, every source as not set up,
// and records every POST to the cluster except the refresh the page starts on its own.
function mockCluster(state: unknown, postReply: () => Response = () => Response.json({ ok: true })) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const source = sourceRoute(url);
    if (source?.route === "connection") return notSetUp(source.name);
    if (source) return Response.json({ events: [] });
    if (init?.method === "POST") return postReply();
    // Anything else is a 404, so a request the mock does not know fails loudly instead of getting the cluster state.
    return String(url).endsWith("/api/cluster/state") ? Response.json(state) : Response.json({ error: "Not found" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  return () => fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [url, JSON.parse(String(init?.body))]);
}

function renderCluster() {
  window.history.replaceState({}, "", "/cluster");
  render(<App />);
}

const row = (name: string) => screen.getByRole("row", { name });
const boardsLoaded = () => screen.findByRole("row", { name: "Board 1" });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
  window.history.replaceState({}, "", "/");
});

describe("Cluster boards", () => {
  it("says which board is the orchestrator and which are workers, and shows a board's Raft numbers once it is opened", async () => {
    mockCluster(cluster());
    renderCluster();
    await boardsLoaded();

    expect(within(row("Board 2")).getByText("Orchestrator")).toBeTruthy();
    expect(within(row("Board 1")).getByText("Worker")).toBeTruthy();
    expect(within(row("Board 1")).getByText("Online")).toBeTruthy();
    expect(screen.queryByText("term 3")).toBeNull();
    fireEvent.click(within(row("Board 1")).getByRole("button", { name: "Board 1" }));
    expect(screen.getByText("term 3")).toBeTruthy();
    expect(screen.getByText("log 41")).toBeTruthy();
    expect(screen.getByText("commit 40")).toBeTruthy();
  });

  it("while there is no orchestrator, shows each worker's election countdown and a candidate's votes", async () => {
    mockCluster(cluster({ orchestrator: null, nodes: [node("Q-01", { electionIn: 1200 }), node("Q-03", { role: "candidate", term: 4, votes: ["Q-03"] })] }));
    renderCluster();
    await boardsLoaded();

    expect(screen.queryByText("Orchestrator", { selector: "td" })).toBeNull();
    expect(within(row("Board 1")).getByText("Worker, election in 1.2 s")).toBeTruthy();
    expect(within(row("Board 3")).getByText("Candidate, 1 of 2 votes")).toBeTruthy();
  });

  it("says a board that answered is seen now, and keeps how long ago a board last heard an orchestrator in its Raft details", async () => {
    mockCluster(cluster({ orchestrator: null, nodes: [node("Q-01", { quietFor: 65_524_400 }), node("Q-02", { quietFor: 1500 })] }));
    renderCluster();
    await boardsLoaded();

    expect(screen.getByRole("columnheader", { name: "Last seen" })).toBeTruthy();
    expect(screen.queryByRole("columnheader", { name: "Last heartbeat" })).toBeNull();
    expect(within(row("Board 1")).getByText("Now")).toBeTruthy();
    expect(within(row("Board 1")).queryByText("18 h ago")).toBeNull();
    fireEvent.click(within(row("Board 1")).getByRole("button", { name: "Board 1" }));
    expect(screen.getByText("heard from an orchestrator 18 h ago")).toBeTruthy();
    fireEvent.click(within(row("Board 2")).getByRole("button", { name: "Board 2" }));
    expect(screen.getByText("heard from an orchestrator 1.5 s ago")).toBeTruthy();
  });

  it("says when a down board was last seen: when this page saw it up, or when the orchestrator last heard from it", async () => {
    const state = cluster({
      tasks: [task("T-5", "Fetch Slack messages", { status: "queued", lostBy: ["Q-03"], progress: 0.4, runs: [run("Q-03", { end: now - 90_000, heardAt: now - 90_000, to: 0.4, outcome: "lost" })] })],
      nodes: [node("Q-01"), node("Q-02", { role: "orchestrator" }), node("Q-03", { up: false })],
    });
    mockCluster(state);
    renderCluster();
    await boardsLoaded();
    expect(within(row("Board 1")).getByText("Now")).toBeTruthy();

    // Board 1 goes down 2 minutes later; Board 3 was never up while the page was open.
    state.now = now + 120_000;
    state.nodes = [node("Q-01", { up: false }), node("Q-02", { role: "orchestrator" }), node("Q-03", { up: false })];
    await waitFor(() => expect(within(row("Board 1")).getByText("Down")).toBeTruthy());

    expect(within(row("Board 1")).getByText("2 min ago")).toBeTruthy();
    expect(within(row("Board 3")).getByText("3 min ago")).toBeTruthy();
    // When the orchestrator gave up on a board is later than when it last heard from it, so it is not "last seen".
    state.events = [{ at: now + 100_000, text: "Q-03 stopped responding" }] as never[];
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    expect(within(row("Board 3")).getByText("3 min ago")).toBeTruthy();
    expect(within(row("Board 2")).getByText("Now")).toBeTruthy();
  });

  it("shows how each board reaches the relay when the cluster says, and no Link column when it does not", async () => {
    mockCluster(cluster({
      nodes: [
        node("Q-01", { link: { via: "relay", connected: true, since: now - 60_000, rttMs: 310 } }),
        node("Q-02", { role: "orchestrator", link: { via: "relay", connected: false, since: now - 180_000, rttMs: null } }),
        node("Q-03"),
      ],
    }));
    renderCluster();
    await boardsLoaded();

    expect(screen.getByRole("columnheader", { name: "Link" })).toBeTruthy();
    expect(within(row("Board 1")).getByText(/Relay/).textContent).toBe("Relay · 310 ms");
    expect(within(row("Board 2")).getByText(/Relay/).textContent).toBe("Relay · not connected, 3 min ago");
    cleanup();

    mockCluster(cluster());
    renderCluster();
    await boardsLoaded();
    expect(screen.queryByRole("columnheader", { name: "Link" })).toBeNull();
    expect(screen.queryByText(/Relay/)).toBeNull();
  });

  it("shows a step picked up from a dead board continuing from its checkpoint", async () => {
    const resumed = task("T-5", "Fetch Slack messages", {
      status: "claimed",
      worker: "Q-03",
      lostBy: ["Q-01"],
      progress: 0.7,
      runs: [run("Q-01", { end: now - 6000, to: 0.4, outcome: "lost" }), run("Q-03", { start: now - 3000, from: 0.4, to: 0.7 })],
    });
    mockCluster(cluster({ tasks: [resumed], nodes: [node("Q-01", { up: false, role: undefined }), node("Q-02", { role: "orchestrator" }), node("Q-03")] }));
    renderCluster();
    await boardsLoaded();

    expect(within(row("Board 1")).getByText("Down")).toBeTruthy();
    expect(within(row("Board 1")).getByText("Lost fetching Slack at 40%")).toBeTruthy();
    expect(within(row("Board 1")).getByText("Moved to Board 3")).toBeTruthy();
    expect(within(row("Board 3")).getByText("Fetching Slack")).toBeTruthy();
    expect(within(row("Board 3")).getByText("Taken over from Board 1 at 40%")).toBeTruthy();
    expect(screen.getByText(/went down/).parentElement?.textContent).toBe("Board 1 went down 6 s ago while running “Fetch Slack messages”. Board 3 picked it up at 40%, where Board 1’s last checkpoint left it.");
    expect(within(screen.getByRole("list", { name: "Summary" })).getByText("Last: Board 1 → Board 3")).toBeTruthy();
    expect(document.querySelectorAll(".run.is-lost")).toHaveLength(1);
    expect(document.querySelectorAll(".handoff")).toHaveLength(1);
  });

  it("counts a step as moved only when another board took it, not while it waits in the queue or when the same board takes it back", async () => {
    const stat = () => within(screen.getByRole("list", { name: "Summary" })).getByText("Steps moved").parentElement!;
    const queued = task("T-6", "Fetch Jira tickets", { status: "queued", lostBy: ["Q-03"], progress: 0.2, runs: [run("Q-03", { end: now - 9000, to: 0.2, outcome: "lost" })] });
    const again = task("T-7", "Fetch mail", { status: "claimed", worker: "Q-01", lostBy: ["Q-01"], progress: 0.5, runs: [run("Q-01", { end: now - 8000, to: 0.3, outcome: "lost" }), run("Q-01", { start: now - 4000, from: 0.3, to: 0.5 })] });
    const moved = task("T-5", "Fetch Slack messages", { status: "claimed", worker: "Q-03", lostBy: ["Q-01"], progress: 0.7, runs: [run("Q-01", { end: now - 20_000, to: 0.4, outcome: "lost" }), run("Q-03", { start: now - 15_000, from: 0.4, to: 0.7 })] });
    mockCluster(cluster({ tasks: [queued, again, moved], nodes: [node("Q-01"), node("Q-02", { role: "orchestrator" }), node("Q-03")] }));
    renderCluster();
    await boardsLoaded();
    expect(stat().querySelector(".stat-value")?.textContent).toBe("1");
    expect(within(stat()).getByText("Last: Board 1 → Board 3")).toBeTruthy();
  });

  it("says a dead board still holds its step until an orchestrator takes it back, and does not repeat a step it lost in an earlier outage", async () => {
    const held = task("T-6", "Fetch Slack messages", { status: "claimed", worker: "Q-01", progress: 0.4, runs: [run("Q-01", { start: now - 9000, heardAt: now - 5000, to: 0.4 })] });
    const older = task("T-2", "Fetch Jira tickets", { status: "done", lostBy: ["Q-01"], progress: 1, runs: [run("Q-01", { start: now - 600_000, end: now - 590_000, to: 0.2, outcome: "lost" }), run("Q-02", { start: now - 588_000, end: now - 580_000, from: 0.2, to: 1, outcome: "done" })] });
    mockCluster(cluster({ orchestrator: null, tasks: [older, held], nodes: [node("Q-01", { up: false }), node("Q-02", { up: false }), node("Q-03")] }));
    renderCluster();
    await boardsLoaded();

    expect(within(row("Board 1")).getByText("Was fetching Slack at 40%")).toBeTruthy();
    expect(within(row("Board 1")).getByText("Moves to another board once there is an orchestrator again")).toBeTruthy();
    expect(within(row("Board 1")).queryByText(/Lost fetching Jira/)).toBeNull();
    // Its lane stops where it was last heard from, cut off, rather than growing as if it were still working.
    expect(document.querySelectorAll(".run.is-running")).toHaveLength(0);
  });

  it("says when the board that went down was the orchestrator, and who was elected after it", async () => {
    const resumed = task("T-5", "Fetch Slack messages", {
      status: "claimed",
      worker: "Q-03",
      lostBy: ["Q-02"],
      progress: 0.5,
      runs: [run("Q-02", { end: now - 6000, to: 0.3, outcome: "lost" }), run("Q-03", { start: now - 3000, from: 0.3, to: 0.5 })],
    });
    const terms = [{ term: 2, orchestrator: "Q-02", at: now - 60_000 }, { term: 3, orchestrator: "Q-01", at: now - 3500 }];
    mockCluster(cluster({ tasks: [resumed], terms, orchestrator: "Q-01", nodes: [node("Q-01", { role: "orchestrator" }), node("Q-02", { up: false }), node("Q-03")] }));
    renderCluster();
    await boardsLoaded();

    expect(within(row("Board 2")).getByText("Was orchestrator, Board 1 took over")).toBeTruthy();
    expect(screen.getByText(/went down/).parentElement?.textContent).toContain("Board 1 was elected orchestrator 2.5 s later.");
  });

  it("has no per-row commands; they are all in Board commands", async () => {
    mockCluster(cluster());
    renderCluster();
    await boardsLoaded();

    expect(within(row("Board 2")).queryByRole("button", { name: /Kill|Terminate|Remove|Restart/ })).toBeNull();
    expect(screen.getByRole("region", { name: "Board commands" })).toBeTruthy();
    expect(screen.queryByText(/agent/i)).toBeNull();
  });
});

const commands = () => within(screen.getByRole("region", { name: "Board commands" }));
const target = (name: string) => commands().getByRole("button", { name: new RegExp(`^${name},`) });

describe("Board commands", () => {
  it("runs a refresh, adds a board and turns auto refresh off", async () => {
    const posts = mockCluster(cluster());
    renderCluster();
    await boardsLoaded();
    fireEvent.click(commands().getByRole("button", { name: "Run refresh" }));
    await act(async () => {});
    fireEvent.click(commands().getByRole("button", { name: "Add board" }));
    await act(async () => {});
    fireEvent.click(commands().getByLabelText("Auto refresh"));
    await act(async () => {});

    expect(posts()).toEqual([["/api/cluster/refresh", {}], ["/api/cluster/nodes", {}], ["/api/cluster/auto", { on: false }]]);
  });

  it("terminates the picked board only after a second, confirming click", async () => {
    const posts = mockCluster(cluster({ tasks: [task("T-1", "Fetch Jira issues", { status: "claimed", worker: "Q-03", runs: [run("Q-03")] })] }));
    renderCluster();
    await boardsLoaded();

    fireEvent.click(target("Board 3"));
    fireEvent.click(commands().getByRole("button", { name: /^Terminate Board/ }));
    expect(posts()).toEqual([]);
    fireEvent.click(commands().getByRole("button", { name: "Confirm terminate" }));
    await act(async () => {});

    expect(posts()).toEqual([["/api/cluster/nodes/Q-03/kill", {}]]);
    expect(commands().getByRole("status").textContent).toBe("Terminated Board 3. Its step moves to another board once its lease runs out.");
  });

  it("sends nothing when a terminate is cancelled or the target changes", async () => {
    const posts = mockCluster(cluster());
    renderCluster();
    await boardsLoaded();

    fireEvent.click(commands().getByRole("button", { name: /^Terminate Board/ }));
    fireEvent.click(commands().getByRole("button", { name: "Cancel" }));
    fireEvent.click(commands().getByRole("button", { name: /^Terminate Board/ }));
    fireEvent.click(target("Board 2"));
    await act(async () => {});

    expect(commands().queryByRole("button", { name: "Confirm terminate" })).toBeNull();
    expect(posts()).toEqual([]);
  });

  it("says when the terminated board was the orchestrator", async () => {
    mockCluster(cluster());
    renderCluster();
    await boardsLoaded();

    fireEvent.click(target("Board 2"));
    fireEvent.click(commands().getByRole("button", { name: /^Terminate Board/ }));
    fireEvent.click(commands().getByRole("button", { name: "Confirm terminate" }));
    await act(async () => {});

    expect(commands().getByRole("status").textContent).toBe("Terminated Board 2. The other boards will elect a new orchestrator.");
  });

  it("warns before, and says after, when a terminate leaves too few boards for Raft to elect an orchestrator", async () => {
    mockCluster(cluster({ nodes: [node("Q-01", { up: false }), node("Q-02", { role: "orchestrator" }), node("Q-03")] }));
    renderCluster();
    await boardsLoaded();

    fireEvent.click(target("Board 2"));
    fireEvent.click(commands().getByRole("button", { name: /^Terminate Board/ }));
    expect(commands().getByText("Only 1 of 3 boards would be up and Raft needs 2, so the cluster stops until you restart a board.")).toBeTruthy();
    fireEvent.click(commands().getByRole("button", { name: "Confirm terminate" }));
    await act(async () => {});

    expect(commands().getByRole("status").textContent).toBe("Terminated Board 2. Only 1 of 3 boards are up and Raft needs 2, so the cluster stops until you restart a board.");
  });

  it("drops a pending confirm when its board disappears, instead of terminating another board", async () => {
    const state = cluster();
    const posts = mockCluster(state);
    renderCluster();
    await boardsLoaded();

    fireEvent.click(target("Board 3"));
    fireEvent.click(commands().getByRole("button", { name: /^Terminate Board/ }));
    // Someone else removes Board 3 before the second click; the next poll no longer has it.
    state.nodes = state.nodes.filter((board) => board.id !== "Q-03");
    await waitFor(() => expect(screen.queryByRole("row", { name: "Board 3" })).toBeNull());

    expect(commands().queryByRole("button", { name: "Confirm terminate" })).toBeNull();
    expect(posts()).toEqual([]);
  });

  it("offers restart for a down board and remove for a live one, each for the picked board", async () => {
    const posts = mockCluster(cluster({ nodes: [node("Q-01", { up: false }), node("Q-02", { role: "orchestrator" })] }));
    renderCluster();
    await boardsLoaded();

    fireEvent.click(target("Board 1"));
    expect((commands().getByRole("button", { name: "Terminate Board 1" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(commands().getByRole("button", { name: "Restart Board 1" }));
    await act(async () => {});
    fireEvent.click(target("Board 2"));
    expect((commands().getByRole("button", { name: "Restart Board 2" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(commands().getByRole("button", { name: "Remove Board 2 from the cluster" }));
    fireEvent.click(commands().getByRole("button", { name: "Confirm remove" }));
    await act(async () => {});

    expect(posts().map(([url]) => url)).toEqual(["/api/cluster/nodes/Q-01/start", "/api/cluster/nodes/Q-02/remove"]);
  });

  it("shows why the cluster turned a request away", async () => {
    mockCluster(cluster(), () => Response.json({ error: "All 6 nodes are in use." }, { status: 409 }));
    renderCluster();
    // Add board stays disabled until the first state arrives.
    await boardsLoaded();
    fireEvent.click(commands().getByRole("button", { name: "Add board" }));

    expect((await screen.findByRole("alert")).textContent).toBe("All 6 nodes are in use.");
  });

  it("says when the cluster cannot be reached, and rejects malformed data", async () => {
    mockCluster({ nodes: "nope" });
    renderCluster();

    expect((await screen.findByRole("alert")).textContent).toBe("The cluster is not reachable.");
    expect(screen.queryByRole("table", { name: "Boards" })).toBeNull();
  });

  it("says it is connecting, not that the cluster is down, until the first state comes in", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    renderCluster();

    expect(screen.getAllByText("Connecting…")).toHaveLength(3);
    expect(screen.queryByText("Cluster offline")).toBeNull();
    expect(screen.queryByText("Cluster not reachable")).toBeNull();
  });

  it("warns when the cluster stops answering, and keeps the last state it got", async () => {
    mockCluster(cluster());
    renderCluster();
    await boardsLoaded();

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect((await screen.findByRole("alert")).textContent).toBe("The cluster is not reachable. Showing the last received state.");
    expect(row("Board 1")).toBeTruthy();
  });

  it("asks for the next state only after the last one answered, and not while the tab is hidden", async () => {
    vi.useFakeTimers();
    let answer = () => {};
    const fetch = vi.fn(async (url: string) => {
      if (!String(url).endsWith("/api/cluster/state")) return Response.json({ error: "Not found" }, { status: 404 });
      return new Promise<Response>((resolve) => { answer = () => resolve(Response.json(cluster())); });
    });
    vi.stubGlobal("fetch", fetch);
    const polls = () => fetch.mock.calls.filter(([url]) => String(url).endsWith("/api/cluster/state")).length;
    renderCluster();

    // A slow server: nothing more goes out while the first poll waits.
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(polls()).toBe(1);
    await act(async () => { answer(); await vi.advanceTimersByTimeAsync(500); });
    expect(polls()).toBe(2);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => { answer(); await vi.advanceTimersByTimeAsync(5000); });
    expect(polls()).toBe(2);
  });

  it("says why no orchestrator can be elected while too few boards are up", async () => {
    mockCluster(cluster({ orchestrator: null, nodes: [node("Q-01"), node("Q-02", { up: false }), node("Q-03", { up: false })] }));
    renderCluster();
    expect((await screen.findByText(/No orchestrator\./)).parentElement?.textContent).toBe("No orchestrator. 1 of 3 boards are up, and electing one takes 2. Waiting for a second board: restart one in Board commands.");
    expect(within(screen.getByRole("list", { name: "Summary" })).getByText("Waiting for a second board")).toBeTruthy();
    // Each board that is up says it is waiting, not that an election is a second away.
    expect(within(row("Board 1")).getByText("Waiting for a second board")).toBeTruthy();
    expect(within(row("Board 1")).queryByText(/election in/)).toBeNull();
  });

  it("says how many more boards a stalled cluster waits for when it needs more than one", async () => {
    const members = ["Q-01", "Q-02", "Q-03", "Q-04", "Q-05"];
    mockCluster(cluster({ orchestrator: null, members, nodes: [node("Q-01", { role: "candidate", votes: ["Q-01"] }), ...members.slice(1).map((id) => node(id, { up: false }))] }));
    renderCluster();
    await boardsLoaded();
    expect(within(row("Board 1")).getByText("Waiting for 2 more boards")).toBeTruthy();
    expect(within(row("Board 1")).queryByText(/Candidate/)).toBeNull();
  });
});

describe("Board commands: remove", () => {
  it("keeps Remove apart from Restart, says it can't be undone, and asks again before removing", async () => {
    const posts = mockCluster(cluster());
    renderCluster();
    await boardsLoaded();

    fireEvent.click(target("Board 3"));
    const remove = commands().getByRole("button", { name: "Remove Board 3 from the cluster" });
    expect(remove.closest(".command-apart")?.textContent).toContain("Can’t be undone");
    expect(commands().getByRole("button", { name: "Restart Board 3" }).closest(".command-apart")).toBeNull();
    fireEvent.click(remove);
    expect(posts()).toEqual([]);
    expect(commands().getByText(/leaves the cluster for good/).textContent).toBe("Board 3 finishes its step and leaves the cluster for good. This can’t be undone; it would have to join again as a new board.");
    fireEvent.click(commands().getByRole("button", { name: "Cancel" }));
    expect(commands().queryByRole("button", { name: "Confirm remove" })).toBeNull();
    fireEvent.click(commands().getByRole("button", { name: "Remove Board 3 from the cluster" }));
    fireEvent.click(commands().getByRole("button", { name: "Confirm remove" }));
    await act(async () => {});

    expect(posts()).toEqual([["/api/cluster/nodes/Q-03/remove", {}]]);
  });
});

describe("Cluster summary and charts", () => {
  it("counts boards online and names the orchestrator in the stat cards", async () => {
    mockCluster(cluster({ nodes: [node("Q-01", { up: false }), node("Q-02", { role: "orchestrator" }), node("Q-03")] }));
    renderCluster();
    await boardsLoaded();
    const stats = screen.getByRole("list", { name: "Summary" });

    expect(within(stats).getByText("2 / 3")).toBeTruthy();
    expect(within(stats).getByText("1 down")).toBeTruthy();
    expect(within(stats).getByText("Board 2")).toBeTruthy();
  });

  it("charts each finished refresh in seconds, and labels the newest", async () => {
    const job = (id: number, seconds: number, nodes: number) => ({ id: `J-${id}`, name: "Morning refresh", queuedAt: 0, doneAt: seconds * 1000, nodes });
    mockCluster(cluster({ jobs: [job(1, 20, 1), job(2, 10, 3), job(3, 8, 3), { id: "J-4", name: "Morning refresh", queuedAt: 0, doneAt: null, nodes: null }] }));
    renderCluster();
    const chart = await screen.findByRole("figure", { name: "Seconds per refresh, last 3" });

    expect(chart.querySelectorAll(".plot li")).toHaveLength(3);
    expect(chart.querySelector(".is-latest")?.textContent).toContain("8.0 s");
    expect(screen.getByText("12.7 s")).toBeTruthy();
  });

  it("cuts off refreshes that stalled, labels them, and leaves them out of the average and the axis", async () => {
    const job = (id: number, seconds: number) => ({ id: `J-${id}`, name: "Morning refresh", queuedAt: 0, doneAt: seconds * 1000, nodes: 2 });
    // Two refreshes sat for days while too few boards were up.
    mockCluster(cluster({ jobs: [job(1, 20), job(2, 600_000), job(3, 10), job(4, 250_000), job(5, 12)] }));
    renderCluster();
    const chart = await screen.findByRole("figure", { name: "Seconds per refresh, last 5" });

    expect(screen.getByText("14.0 s")).toBeTruthy();
    expect(document.querySelector(".refresh-panel .panel-meta")?.textContent).toBe("Average 14.0 s · last 5 refreshes, 2 stalled");
    expect([...chart.querySelectorAll(".y-ticks span")].map((tick) => tick.textContent)).toEqual(["20", "10", "0"]);
    const stalled = [...chart.querySelectorAll(".plot li.is-stalled")];
    expect(stalled.map((bar) => bar.querySelector(".column-value")?.textContent)).toEqual(["7 d", "3 d"]);
    expect(stalled.every((bar) => (bar as HTMLElement).style.getPropertyValue("--h") === "1")).toBe(true);
    expect(chart.textContent).toContain("Stalled: took over 2 min.");
  });

  it("leaves agent jobs out of the refresh chart", async () => {
    const job = (id: number, seconds: number) => ({ id: `J-${id}`, name: "Morning refresh", queuedAt: 0, doneAt: seconds * 1000, nodes: 2 });
    const agent = { prompt: "What is blocking me?", tools: [], limits: { turns: 40, stepTurns: 12, steps: 8, fanout: 6, deadlineMs: 900_000 }, turns: 3, steps: 1, waitingSince: null, result: "Nothing." };
    mockCluster(cluster({ jobs: [job(1, 20), job(2, 10), { id: "J-3", name: "What is blocking me?", queuedAt: 0, doneAt: 90_000, nodes: 1, agent }] }));
    renderCluster();
    const chart = await screen.findByRole("figure", { name: "Seconds per refresh, last 2" });
    expect(chart.querySelector(".is-latest")?.textContent).toContain("10.0 s");
  });

  it("shows the timeline with board names on its lanes", async () => {
    mockCluster(cluster());
    renderCluster();
    const timeline = await screen.findByRole("region", { name: "Timeline" });
    expect(timeline.querySelector(".lane-names")?.textContent).toBe("Board 1Board 2Board 3");
  });
});

describe("Cluster activity", () => {
  it("says how long ago within the hour, and the day for anything older", async () => {
    const at = Date.now();
    const today = new Date(at);
    // 00:30 today, or a minute ago when the test runs before then, so it is never in the future and
    // always sorts between the other two.
    const earlier = Math.min(new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 30).getTime(), at - 60_000);
    const lastWeek = at - 7 * 86_400_000;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const source = sourceRoute(url);
      if (source?.route === "connection") return notSetUp(source.name);
      if (source) return Response.json({ events: [] });
      if (!String(url).endsWith("/api/cluster/state")) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json(cluster({ now: at, events: [
        { at: at - 12_000, text: "Q-01 elected orchestrator for term 5" },
        { at: earlier, text: "Q-02 elected orchestrator for term 4" },
        { at: lastWeek, text: "Q-03 elected orchestrator for term 3" },
      ] }));
    }));
    renderCluster();
    const activity = await screen.findByRole("list", { name: "Activity" });
    const times = () => [...activity.querySelectorAll("time")].map((time) => time.textContent);
    await waitFor(() => expect(times()).toHaveLength(3));

    const clock = (value: number) => new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const day = new Date(lastWeek).toLocaleDateString([], { month: "short", day: "numeric" });
    expect(times()[0]).toMatch(/^1[23] s ago$/);
    // Within the first hour of the day, earlier today is still under an hour ago.
    if (at - earlier >= 3_600_000) expect(times()[1]).toBe(`Today, ${clock(earlier)}`);
    expect(times()[2]).toBe(`${day}, ${clock(lastWeek)}`);
  });

  function mockActivity(sources: Record<string, unknown[]>, events: unknown[] = []) {
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const source = sourceRoute(url);
      if (source?.route === "connection") return notSetUp(source.name);
      if (source?.name === "slack") return Response.json({}, { status: 503 });
      if (source) return Response.json({ events: sources[source.name] ?? [] });
      if (init?.method === "POST") return Response.json({ ok: true });
      if (!String(url).endsWith("/api/cluster/state")) return Response.json({ error: "Not found" }, { status: 404 });
      return Response.json(cluster({ now: Date.now(), events, tasks: [task("T-4", "Fetch Slack messages")] }));
    }));
  }

  it("merges what the cluster did with each source's syncs, newest first, in plain sentences", async () => {
    const at = Date.now();
    mockActivity({
      jira: [{ id: 1, timestamp: new Date(at - 3000).toISOString(), status: 200, count: 4 }, { id: 2, timestamp: new Date(at - 5000).toISOString(), status: 401, count: null }],
      github: [{ id: 1, timestamp: new Date(at - 1000).toISOString(), status: 502, count: null }],
    }, [{ at: at - 2000, text: "Q-02 resumed T-4 (Fetch Slack messages) at 40%, lost by Q-01" }]);
    renderCluster();
    const activity = await screen.findByRole("list", { name: "Activity" });
    await within(activity).findByText("Jira: Loaded 4 items");

    expect([...activity.querySelectorAll("li")].map((item) => item.lastElementChild?.textContent)).toEqual([
      "GitHub: Fetch failed (HTTP 502)",
      "Orchestrator gave Board 1's “Fetch Slack messages” to Board 2 at 40%",
      "Jira: Loaded 4 items",
      "Jira: Sign-in required",
    ]);
    expect(screen.getByText("Slack activity could not be loaded. Showing what came in before.")).toBeTruthy();
  });
});
