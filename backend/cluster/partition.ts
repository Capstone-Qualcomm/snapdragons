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
