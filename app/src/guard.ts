import type { SqlReader } from "apps";
import { conversationName } from "./conversations.js";
import { SwitchboardError } from "./errors.js";
import type { ThreadState } from "./schema.js";
import { showLimit } from "./settings.js";
import { remainingTurns, resolveLimit, stricter, type GuardState } from "./turns.js";

type Row = {
  id: string;
  conversation_id: string;
  guard_id: string;
  kind: "channel" | "dm";
  name: string | null;
  archived_at: number | null;
  turns_used: number;
  bonus_turns: number;
  paused_at: number | null;
  thread_max: number | null;
  channel_max: number | null;
  limiting_maxes: string;
  global_max: number;
  held: number;
};

export interface GuardedThread {
  readonly id: string;
  readonly conversation: { readonly id: string; readonly kind: "channel" | "dm"; readonly name: string | null };
  readonly archived: boolean;
  readonly guardId: string;
  readonly guard: GuardState;
  readonly held: number;
}

/** A thread obeys the limit of every channel its exchange came through, or a looser channel would be a way out. */
const limitOf = ({ thread_max: thread, channel_max, limiting_maxes, global_max: global }: Row) =>
  [channel_max, ...(JSON.parse(limiting_maxes) as (number | null)[])]
    .map((channel) => resolveLimit({ thread, channel, global }))
    .reduce(stricter);

const toThread = (row: Row): GuardedThread => ({
  id: row.id,
  conversation: { id: row.conversation_id, kind: row.kind, name: row.name },
  archived: row.archived_at !== null,
  guardId: row.guard_id,
  held: row.held,
  guard: {
    paused: row.paused_at !== null,
    turnsUsed: row.turns_used,
    bonusTurns: row.bonus_turns,
    ...limitOf(row),
  },
});

/** `held` leaves out a sibling's wakes that wait for turns, because a stricter channel can hold those when this thread has turns left. */
export const loadThreads = (sql: SqlReader, ids: readonly string[]): GuardedThread[] =>
  sql
    .exec<Row>(
      `SELECT t.id, t.conversation_id, t.guard_id, c.kind, c.name, c.archived_at,
         g.turns_used, g.bonus_turns, g.paused_at, g.max_turns AS thread_max,
         c.max_turns AS channel_max, s.default_max_turns AS global_max,
         (SELECT json_group_array(max_turns) FROM conversations WHERE id IN (SELECT value FROM json_each(t.limited_by))) AS limiting_maxes,
         (SELECT COUNT(*) FROM deliveries d JOIN threads s ON s.id = d.thread_id WHERE s.guard_id = t.guard_id AND d.status = 'held'
            AND (s.id = t.id OR d.held_reason = 'paused')) AS held
       FROM threads t
       JOIN conversations c ON c.id = t.conversation_id
       JOIN guards g ON g.id = t.guard_id
       JOIN settings s ON s.id = 1
       WHERE t.id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(ids),
    )
    .toArray()
    .map(toThread);

export const requireThread = (sql: SqlReader, id: string): GuardedThread => {
  const [thread] = loadThreads(sql, [id]);
  if (thread === undefined)
    throw new SwitchboardError(
      "not_found",
      `No thread has the id "${id}". A channel thread's id is its first message's id; a DM's thread id is the DM id.`,
    );
  return thread;
};

export const requireOpenThread = (sql: SqlReader, id: string): GuardedThread => {
  const thread = requireThread(sql, id);
  if (thread.archived) throw new SwitchboardError("forbidden", "This channel is archived. Restore it first.");
  return thread;
};

export const showThread = (sql: SqlReader, thread: GuardedThread): ThreadState => ({
  id: thread.id,
  channel_id: thread.conversation.id,
  channel_name: conversationName(sql, thread.conversation),
  kind: thread.conversation.kind,
  archived: thread.archived,
  paused: thread.guard.paused,
  turns_used: thread.guard.turnsUsed,
  bonus_turns: thread.guard.bonusTurns,
  limit: showLimit(thread.guard.limit),
  limit_source: thread.guard.source,
  ...(thread.guard.limit.kind === "limited" && { remaining_turns: remainingTurns(thread.guard) }),
  held_wakes: thread.held,
});
