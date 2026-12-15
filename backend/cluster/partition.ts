import { createHash, createHmac } from "node:crypto";

// Where each person's data lives in the cluster. A person and one of their sources
// map to one of PARTITIONS buckets, and each bucket is kept by REPLICAS boards, so
// any one board can die without losing anything. Every process works out the same
// placement from the same member list, which Raft already agrees on, so nobody
// has to hand out or remember who owns what.

export const PARTITIONS = 12;
export const REPLICAS = 2;

// A stable 32-bit number for a string, the same on every board.
function score(text: string): number {
  return createHash("sha256").update(text).digest().readUInt32BE(0);
}

// The name a person goes by in the cluster: a keyed hash of their sign-in, so a
// board can store their data without ever seeing, or being able to work back to, the sid.
export function userKey(sid: string, secret: string): string {
  return createHmac("sha256", secret).update(sid).digest("hex").slice(0, 32);
}

// The bucket for one person's list from one source.
export function partitionOf(user: string, source: string, partitions = PARTITIONS): number {
  return score(`${user}|${source}`) % partitions;
}

// The boards that keep a partition, primary first. Rendezvous hashing: every member
// scores the partition and the top REPLICAS win. When a board joins or leaves, only
// the partitions it scores into or out of the top move; the rest stay where they are.
export function ownersOf(partition: number, members: readonly string[], replicas = REPLICAS): string[] {
  return [...new Set(members)]
    .map((member) => ({ member, weight: score(`${partition}|${member}`) }))
    .sort((a, b) => b.weight - a.weight || (a.member < b.member ? -1 : 1))
    .slice(0, replicas)
    .map(({ member }) => member);
}

// Every partition a board keeps, given the members.
export function partitionsOf(member: string, members: readonly string[], partitions = PARTITIONS, replicas = REPLICAS): number[] {
  return Array.from({ length: partitions }, (_, partition) => partition).filter((partition) => ownersOf(partition, members, replicas).includes(member));
}

// What one board keeps of the partitions it owns: each person's latest list from each
// source. Only in memory, so nothing private reaches a disk, and each list is dropped
// KEEP_MS after it was fetched.
export const KEEP_MS = 10 * 60_000;
export const MAX_ENTRIES = 1000;
// How far ahead of this board's clock a list's time may be: boards' clocks drift a little,
// but a time further ahead would win every later write and outlive KEEP_MS.
export const MAX_AHEAD_MS = 60_000;

export type Entry = { partition: number; user: string; source: string; items: unknown[]; at: number };

export function createPartitionStore({ keepMs = KEEP_MS, maxEntries = MAX_ENTRIES, maxAheadMs = MAX_AHEAD_MS, now = Date.now } = {}) {
  const entries = new Map<string, Entry>();
  const keyOf = (partition: number, user: string, source: string) => `${partition}|${user}|${source}`;

  function prune(): void {
    const oldest = now() - keepMs;
    for (const [key, entry] of entries) if (entry.at < oldest) entries.delete(key);
  }

  return {
    // Drops what is older than keepMs. Every call runs it, and the node runs it on a timer too,
    // so a board that goes quiet still lets go of people's lists on time.
    prune,
    // Whether a list's time is one this store will take: not from further ahead than maxAheadMs, nor already
    // older than keepMs. A board whose clock is far off refuses a list rather than drop it and say it kept it.
    plausible: (at: number) => Number.isFinite(at) && at <= now() + maxAheadMs && at >= now() - keepMs,
    // Keeps the newer of two copies, so a late or replayed write cannot undo a fresher one.
    // False when the board is full and this would be a new entry. A time from the future is ignored.
    put(entry: Entry): boolean {
      prune();
      if (!(entry.at <= now() + maxAheadMs)) return true;
      const key = keyOf(entry.partition, entry.user, entry.source);
      const kept = entries.get(key);
      if (!kept && entries.size >= maxEntries) return false;
      if (entry.at >= now() - keepMs && (!kept || entry.at >= kept.at)) entries.set(key, structuredClone(entry));
      return true;
    },
    get(partition: number, user: string, source: string): Entry | undefined {
      prune();
      const entry = entries.get(keyOf(partition, user, source));
      return entry && structuredClone(entry);
    },
    // Everything held for one partition, for a board catching up on it.
    partition(partition: number): Entry[] {
      prune();
      return [...entries.values()].filter((entry) => entry.partition === partition).map((entry) => structuredClone(entry));
    },
  };
}
