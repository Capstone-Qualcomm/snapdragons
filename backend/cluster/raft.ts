// A small Raft peer. Every node runs one, and the queue is the state machine
// they replicate. The Raft leader is called the orchestrator here and the
// followers are workers, since every node also runs steps. The orchestrator
// appends each change to its log and copies it to the other nodes; once a
// majority has it the change is committed and every node applies it in order. The transport, the clock and the storage
// are passed in, so tests can run a whole cluster in one process.

export type Command = { type: string; [key: string]: unknown };
export type Entry = { term: number; command: Command };
export type Role = "worker" | "candidate" | "orchestrator";

// Everything before index is folded into state, so the log does not grow forever.
export type Snapshot = { index: number; term: number; members: string[]; state: unknown };
export type Persisted = { term: number; votedFor: string | null; log: Entry[]; snapshot: Snapshot };

// preVote asks only whether this node would vote for the candidate at that term, and changes nothing on it.
// A node from before pre-votes ignores the flag and votes for real, which is safe: the candidate then runs
// for that very term, and that node's vote is already its own.
// transfer marks an election the orchestrator asked for, to hand over to the preferred node: voters do not
// wait out the orchestrator's silence first (Raft thesis section 3.10).
export type VoteRequest = { term: number; candidate: string; lastIndex: number; lastTerm: number; preVote?: boolean; transfer?: boolean };
export type VoteReply = { term: number; granted: boolean };
export type AppendRequest = {
  term: number;
  orchestrator: string;
  orchestratorCommit: number;
  // The orchestrator handing over to this node, which runs for orchestrator at once once it has these entries.
  transferTo?: string;
  // Either a run of entries after prevIndex, or a snapshot for a node that is too far behind.
  prevIndex?: number;
  prevTerm?: number;
  entries?: Entry[];
  snapshot?: Snapshot;
};
export type AppendReply = { term: number; success: boolean; conflictIndex?: number };

export type StateMachine = {
  apply(command: Command): unknown;
  save(): unknown;
  load(state: unknown): void;
};

type RaftOptions = {
  id: string;
  // The first members. Used only by a node starting with nothing saved.
  bootstrap?: string[];
  // Resolves with the other node's reply, a VoteReply or an AppendReply.
  send(to: string, type: "vote" | "append", body: VoteRequest | AppendRequest): Promise<unknown>;
  storage: { load(): Persisted | null; save(data: Persisted): void };
  machine: StateMachine;
  heartbeatMs?: number;
  electionMs?: [number, number];
  snapshotEvery?: number;
  now?: () => number;
  random?: () => number;
  // Called on the orchestrator once its own removal from the cluster is committed.
  onRemoved?: () => void;
  // The node that should be orchestrator whenever it is a member, answering and up to date. Another
  // orchestrator hands over to it as soon as it is.
  preferred?: string;
};

export class NotOrchestrator extends Error {
  constructor(orchestrator: string | null) {
    super(orchestrator ? `${orchestrator} is the orchestrator.` : "There is no orchestrator right now.");
  }
}

export function createRaft(options: RaftOptions) {
  const { id, machine, storage, heartbeatMs = 300, electionMs = [1500, 3000], snapshotEvery = 300, preferred } = options;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const send = options.send as (to: string, type: "vote" | "append", body: VoteRequest | AppendRequest) => Promise<never>;

  // Saved to disk before answering anyone, so a node that restarts keeps its promises.
  const saved = storage.load();
  let term = saved?.term ?? 0;
  let votedFor = saved?.votedFor ?? null;
  let snapshot: Snapshot = saved?.snapshot ?? { index: 0, term: 0, members: [], state: null };
  // A new cluster starts with the same first entry on every member: who the members are.
  let log: Entry[] = saved?.log ?? (options.bootstrap?.includes(id) ? [{ term: 0, command: { type: "config", members: options.bootstrap } }] : []);
  if (snapshot.state !== null) machine.load(structuredClone(snapshot.state));
  if (!saved) persist();

  let commitIndex = snapshot.index;
  let lastApplied = snapshot.index;
  let role: Role = "worker";
  let orchestrator: string | null = null;
  let votes = new Set<string>();
  // Each pre-vote round's number, so the answers of an earlier round are not counted.
  let preVoteRound = 0;
  let electionAt = now() + electionTimeout();
  let heardFromOrchestratorAt = -Infinity;
  let heartbeatAt = 0;
  let removed = false;
  // Orchestrator only: the next entry to send each node, and the last one it is known to have.
  const nextIndex = new Map<string, number>();
  const matchIndex = new Map<string, number>();
  const inFlight = new Set<string>();
  // Orchestrator only: when each node last answered it, success or not.
  const answeredAt = new Map<string, number>();
  // Orchestrator only: when it last asked the preferred node to take over, so it asks at most once per election timeout.
  let transferAskedAt = -Infinity;
  // Orchestrator only: while handing over it takes no new entries, so the preferred node's log stays as
  // long as everyone's and they can vote for it.
  let handingOverUntil = -Infinity;
  let transferSent = false;
  // Clients waiting for their entry to be committed, by log index.
  const waiting = new Map<number, { term: number; resolve: (result: unknown) => void; reject: (cause: Error) => void }>();

  function persist(): void {
    storage.save({ term, votedFor, log, snapshot });
  }

  function electionTimeout(): number {
    const [min, max] = electionMs;
    return min + random() * (max - min);
  }

  const lastIndex = () => snapshot.index + log.length;
  const entryAt = (index: number) => log[index - snapshot.index - 1];
  const termAt = (index: number) => (index === snapshot.index ? snapshot.term : entryAt(index)?.term ?? 0);

  // The newest membership entry in the log counts as soon as it is appended, committed or not.
  function membersAt(index: number): string[] {
    for (let i = index; i > snapshot.index; i--) {
      const { command } = entryAt(i);
      if (command.type === "config") return command.members as string[];
    }
    return snapshot.members;
  }

  const members = () => membersAt(lastIndex());
  const others = () => members().filter((member) => member !== id);
  const majority = () => Math.floor(members().length / 2) + 1;

  function becomeWorker(newTerm: number): void {
    if (newTerm > term) {
      term = newTerm;
      votedFor = null;
      // Whoever led the old term no longer does; the new term's orchestrator says so when it is heard from.
      orchestrator = null;
      persist();
    }
    if (role === "orchestrator") {
      for (const waiter of waiting.values()) waiter.reject(new NotOrchestrator(null));
      waiting.clear();
    }
    if (role !== "worker") electionAt = now() + electionTimeout();
    role = "worker";
    votes = new Set();
  }

  // Before raising its term, a node asks the others whether they would vote for it (a pre-vote, Raft
  // thesis section 9.6), and runs only once a majority would. A node that cannot reach a majority, such as
  // a board cut off from the rest or two boards of five, keeps its term instead of raising it every election
  // timeout, so a board coming back does not unseat a working orchestrator with a higher term.
  // A candidate whose election failed (a split vote, or replies lost) runs this again too, so its
  // replies count whether it is a worker or a candidate.
  function preCampaign(): void {
    electionAt = now() + electionTimeout();
    const round = ++preVoteRound;
    const startTerm = term;
    const startedAt = now();
    const granted = new Set(members().includes(id) ? [id] : []);
    if (granted.size >= majority()) return campaign();
    const request: VoteRequest = { term: term + 1, candidate: id, lastIndex: lastIndex(), lastTerm: termAt(lastIndex()), preVote: true };
    for (const peer of others()) {
      send(peer, "vote", request)
        .then((reply: VoteReply) => {
          if (round !== preVoteRound || role === "orchestrator" || term !== startTerm || heardFromOrchestratorAt >= startedAt) return;
          if (!reply.granted) return void (reply.term > term && becomeWorker(reply.term));
          granted.add(peer);
          if (granted.size < majority()) return;
          preVoteRound += 1;
          campaign();
        })
        .catch(() => {});
    }
  }

  function campaign(transfer = false): void {
    role = "candidate";
    term += 1;
    votedFor = id;
    orchestrator = null;
    // A node its own log takes out of the members still asks for votes, since the change may need it to commit, but does not vote for itself.
    votes = new Set(members().includes(id) ? [id] : []);
    electionAt = now() + electionTimeout();
    persist();
    if (votes.size >= majority()) return becomeOrchestrator();
    const electionTerm = term;
    const request: VoteRequest = { term, candidate: id, lastIndex: lastIndex(), lastTerm: termAt(lastIndex()), ...(transfer && { transfer: true }) };
    for (const peer of others()) {
      send(peer, "vote", request)
        .then((reply: VoteReply) => {
          if (reply.term > term) return becomeWorker(reply.term);
          if (role !== "candidate" || term !== electionTerm || !reply.granted) return;
          votes.add(peer);
          if (votes.size >= majority()) becomeOrchestrator();
        })
        .catch(() => {});
    }
  }

  function becomeOrchestrator(): void {
    role = "orchestrator";
    orchestrator = id;
    nextIndex.clear();
    matchIndex.clear();
    answeredAt.clear();
    transferAskedAt = -Infinity;
    handingOverUntil = -Infinity;
    // Each node is first sent from the end of this log, so its first message carries the empty entry below.
    for (const peer of others()) nextIndex.set(peer, lastIndex() + 1);
    // An orchestrator can only commit entries from its own term by counting copies, so
    // it starts with an empty one. Committing it commits everything before it.
    append({ type: "noop", orchestrator: id, term, at: now() });
  }

  function append(command: Command): number {
    log.push({ term, command });
    persist();
    return lastIndex();
  }

  function replicateAll(): void {
    heartbeatAt = now() + heartbeatMs;
    handOver();
    for (const peer of others()) void replicate(peer);
    advanceCommit();
  }

  // The preferred node leads whenever it can. Once it is a member, answered within a heartbeat or two and is
  // nearly caught up, this orchestrator stops taking new entries; as soon as the preferred node has them all it
  // is told to run now. If that does not happen within the shortest election timeout, it goes on as before and
  // tries again after the longest.
  function handOver(): void {
    if (role !== "orchestrator" || !preferred || preferred === id || !members().includes(preferred)) return;
    if (termAt(commitIndex) !== term || now() - (answeredAt.get(preferred) ?? -Infinity) > heartbeatMs * 4) return;
    const match = matchIndex.get(preferred) ?? 0;
    if (now() >= handingOverUntil) {
      if (now() - transferAskedAt < electionMs[1] || match < lastIndex() - 100) return;
      transferAskedAt = now();
      handingOverUntil = now() + electionMs[0];
      transferSent = false;
    }
    if (transferSent || match < lastIndex() || inFlight.has(preferred)) return;
    transferSent = true;
    void replicate(preferred, true);
  }

  async function replicate(peer: string, transfer = false): Promise<void> {
    if (role !== "orchestrator" || inFlight.has(peer)) return;
    inFlight.add(peer);
    const sentTerm = term;
    const next = nextIndex.get(peer) ?? lastIndex() + 1;
    const request: AppendRequest =
      next <= snapshot.index
        ? { term, orchestrator: id, orchestratorCommit: commitIndex, snapshot }
        : { term, orchestrator: id, orchestratorCommit: commitIndex, prevIndex: next - 1, prevTerm: termAt(next - 1), entries: log.slice(next - snapshot.index - 1, next - snapshot.index + 99), ...(transfer && { transferTo: peer }) };
    let more = false;
    try {
      const reply: AppendReply = await send(peer, "append", request);
      if (reply.term > term) return becomeWorker(reply.term);
      if (role !== "orchestrator" || term !== sentTerm) return;
      answeredAt.set(peer, now());
      if (reply.success) {
        const match = request.snapshot ? request.snapshot.index : request.prevIndex! + request.entries!.length;
        matchIndex.set(peer, Math.max(match, matchIndex.get(peer) ?? 0));
        nextIndex.set(peer, match + 1);
        advanceCommit();
      } else {
        // That node's log does not line up here. Back up and try again.
        nextIndex.set(peer, Math.max(1, Math.min(reply.conflictIndex ?? next - 1, next - 1)));
      }
      more = (nextIndex.get(peer) ?? 0) <= lastIndex();
    } catch {
      // The node is down or cut off. The next heartbeat tries again.
    } finally {
      inFlight.delete(peer);
    }
    if (more) void replicate(peer);
  }

  function advanceCommit(): void {
    for (let index = lastIndex(); index > commitIndex && termAt(index) === term; index--) {
      const copies = members().filter((member) => member === id || (matchIndex.get(member) ?? 0) >= index).length;
      if (copies >= majority()) {
        commitIndex = index;
        applyCommitted();
        return;
      }
    }
  }

  function applyCommitted(): void {
    while (lastApplied < commitIndex) {
      lastApplied += 1;
      const entry = entryAt(lastApplied);
      // A command the state machine refuses is still applied, the same on every node; its client gets the error.
      let result: unknown;
      let failure: Error | null = null;
      try {
        result = machine.apply(entry.command);
      } catch (cause) {
        failure = cause as Error;
      }
      const waiter = waiting.get(lastApplied);
      if (waiter) {
        waiting.delete(lastApplied);
        if (waiter.term !== entry.term) waiter.reject(new NotOrchestrator(orchestrator));
        else if (failure) waiter.reject(failure);
        else waiter.resolve(result);
      }
    }
    if (role === "orchestrator" && !membersAt(commitIndex).includes(id)) {
      // This node's own removal is committed. It steps down and the rest elect a new orchestrator.
      role = "worker";
      removed = true;
      options.onRemoved?.();
    }
    if (lastApplied - snapshot.index >= snapshotEvery) {
      const dropped = lastApplied - snapshot.index;
      snapshot = { index: lastApplied, term: termAt(lastApplied), members: membersAt(lastApplied), state: machine.save() };
      log = log.slice(dropped);
      persist();
    }
  }

  // Whether a majority answered this orchestrator within the longest election timeout. A node it has not
  // heard from yet, just elected or just added, gets that long from now.
  // ponytail: a node still taking in a long catch-up message has not answered yet; with the other workers down that
  // costs one extra election, not data, since the message still lands. Count requests in flight if that bites.
  function majorityAnswering(): boolean {
    const recent = members().filter((member) => {
      if (member === id) return true;
      if (!answeredAt.has(member)) answeredAt.set(member, now());
      return now() - answeredAt.get(member)! < electionMs[1];
    });
    return recent.length >= majority();
  }

  function tick(): void {
    if (removed) return;
    if (role === "orchestrator") {
      // Without a majority nothing can commit, so it stops claiming to be the orchestrator and the
      // cluster shows it has none. Once enough nodes are back, one of them is elected.
      if (!majorityAnswering()) {
        orchestrator = null;
        return becomeWorker(term);
      }
      if (now() >= heartbeatAt) replicateAll();
    } else if (now() >= electionAt && members().length) {
      preCampaign();
    }
  }

  function handleVote(request: VoteRequest): VoteReply {
    // The orchestrator, and a node that heard from it moments ago, ignore candidates, so a
    // node that was cut off or removed cannot unseat an orchestrator that is still working.
    if (!request.transfer && (role === "orchestrator" || now() - heardFromOrchestratorAt < electionMs[0])) return { term, granted: false };
    const myLastTerm = termAt(lastIndex());
    // Only vote for a candidate whose log has everything this node has, so a new
    // orchestrator always has every committed entry.
    const upToDate = request.lastTerm > myLastTerm || (request.lastTerm === myLastTerm && request.lastIndex >= lastIndex());
    // A pre-vote: whether this node would vote at that term. Its term, vote and timer stay as they are.
    if (request.preVote) return { term, granted: request.term > term && upToDate };
    if (request.term > term) becomeWorker(request.term);
    const granted = request.term === term && (votedFor === null || votedFor === request.candidate) && upToDate;
    if (granted) {
      votedFor = request.candidate;
      electionAt = now() + electionTimeout();
      persist();
    }
    return { term, granted };
  }

  function handleAppend(request: AppendRequest): AppendReply {
    if (request.term < term) return { term, success: false };
    if (request.term > term || role !== "worker") becomeWorker(request.term);
    orchestrator = request.orchestrator;
    heardFromOrchestratorAt = now();
    electionAt = now() + electionTimeout();

    if (request.snapshot) {
      const incoming = structuredClone(request.snapshot);
      if (incoming.index > lastApplied) {
        const keep = incoming.index <= lastIndex() && termAt(incoming.index) === incoming.term;
        log = keep ? log.slice(incoming.index - snapshot.index) : [];
        snapshot = incoming;
        machine.load(structuredClone(incoming.state));
        commitIndex = lastApplied = incoming.index;
        persist();
      }
      return { term, success: true };
    }

    const prevIndex = request.prevIndex!;
    if (prevIndex > lastIndex()) return { term, success: false, conflictIndex: lastIndex() + 1 };
    if (prevIndex > snapshot.index && termAt(prevIndex) !== request.prevTerm) {
      // Skip back over the whole term that disagrees instead of one entry per round trip.
      const badTerm = termAt(prevIndex);
      let first = prevIndex;
      while (first - 1 > snapshot.index && termAt(first - 1) === badTerm) first--;
      return { term, success: false, conflictIndex: first };
    }

    let index = prevIndex;
    let changed = false;
    for (const entry of request.entries!) {
      index += 1;
      if (index <= snapshot.index) continue;
      if (index <= lastIndex()) {
        if (termAt(index) === entry.term) continue;
        // Entries this node got from an old orchestrator that never committed them. Drop them.
        log = log.slice(0, index - snapshot.index - 1);
      }
      log.push(entry);
      changed = true;
    }
    if (changed) persist();
    if (request.orchestratorCommit > commitIndex) {
      commitIndex = Math.min(request.orchestratorCommit, index);
      applyCommitted();
    }
    // Asked to take over: run now. The reply carries the new term, so the old orchestrator steps down.
    if (request.transferTo === id && index === lastIndex() && members().includes(id)) campaign(true);
    return { term, success: true };
  }

  // Appends a command and resolves with the state machine's answer once it is committed.
  function submit(command: Command): Promise<unknown> {
    if (role !== "orchestrator") return Promise.reject(new NotOrchestrator(orchestrator));
    if (now() < handingOverUntil) return Promise.reject(new NotOrchestrator(null));
    const index = append(command);
    const result = new Promise<unknown>((resolve, reject) => waiting.set(index, { term, resolve, reject }));
    replicateAll();
    return result;
  }

  // Adds or removes one node. One change at a time, and only once this orchestrator has
  // committed something in its own term, so two majorities can never disagree.
  function changeMembers(change: { add?: string; remove?: string }): Promise<unknown> {
    if (role !== "orchestrator") return Promise.reject(new NotOrchestrator(orchestrator));
    const pending = log.some((entry, offset) => entry.command.type === "config" && snapshot.index + offset + 1 > commitIndex);
    if (pending || termAt(commitIndex) !== term) return Promise.reject(new Error("Another membership change is in progress."));
    const current = members();
    const next = change.add ? [...new Set([...current, change.add])].sort() : current.filter((member) => member !== change.remove);
    if (next.length === current.length) return Promise.resolve(null);
    // With no members left nothing could ever commit, this change included.
    if (!next.length) return Promise.reject(new Error("The last node cannot be removed."));
    return submit({ type: "config", members: next, at: now() });
  }

  function status() {
    return {
      id,
      role,
      term,
      orchestrator,
      votedFor,
      votes: [...votes],
      members: members(),
      commitIndex,
      lastIndex: lastIndex(),
      snapshotIndex: snapshot.index,
      // How long until this node gives up waiting and asks for votes, and how long since it last heard from an orchestrator.
      electionIn: Math.max(0, Math.round(electionAt - now())),
      quietFor: Number.isFinite(heardFromOrchestratorAt) ? Math.round(now() - heardFromOrchestratorAt) : null,
    };
  }

  return { tick, handleVote, handleAppend, submit, changeMembers, status, isOrchestrator: () => role === "orchestrator" };
}

export type Raft = ReturnType<typeof createRaft>;
