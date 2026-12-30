export type TurnLimit = { readonly kind: "unlimited" } | { readonly kind: "limited"; readonly max: number };
export type LimitSource = "thread" | "channel" | "global";
export type HeldReason = "paused" | "turn_limit";

export interface GuardState {
  readonly paused: boolean;
  readonly turnsUsed: number;
  readonly bonusTurns: number;
  readonly limit: TurnLimit;
  readonly source: LimitSource;
}

export type WakeDecision = { readonly allow: true } | { readonly allow: false; readonly reason: HeldReason };

const fromStored = (stored: number): TurnLimit => (stored === 0 ? { kind: "unlimited" } : { kind: "limited", max: stored });

/** A stored limit of 0 is unlimited; null defers to the next scope out. */
export const resolveLimit = (stored: {
  readonly thread: number | null;
  readonly channel: number | null;
  readonly global: number;
}): { readonly limit: TurnLimit; readonly source: LimitSource } => {
  if (stored.thread !== null) return { limit: fromStored(stored.thread), source: "thread" };
  if (stored.channel !== null) return { limit: fromStored(stored.channel), source: "channel" };
  return { limit: fromStored(stored.global), source: "global" };
};

/** The lower of two limits, keeping the first when they are equal. */
export const stricter = <T extends { readonly limit: TurnLimit }>(a: T, b: T): T => {
  const max = ({ limit }: T) => (limit.kind === "unlimited" ? Number.POSITIVE_INFINITY : limit.max);
  return max(b) < max(a) ? b : a;
};

export const allowance = (guard: GuardState): number =>
  guard.limit.kind === "unlimited" ? Number.POSITIVE_INFINITY : guard.limit.max + guard.bonusTurns;

export const remainingTurns = (guard: GuardState): number => Math.max(0, allowance(guard) - guard.turnsUsed);

export const decideWake = (guard: GuardState, author: "owner" | "agent"): WakeDecision => {
  if (guard.paused) return { allow: false, reason: "paused" };
  return author === "owner" || remainingTurns(guard) > 0 ? { allow: true } : { allow: false, reason: "turn_limit" };
};
