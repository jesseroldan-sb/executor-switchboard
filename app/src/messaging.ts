import type { SqlTransaction } from "apps";
import { findAgent, requireAgent, type AgentRow } from "./agents.js";
import { membersOf, requireConversation, type ConversationRow } from "./conversations.js";
import { dispatch } from "./delivery.js";
import { SwitchboardError } from "./errors.js";
import { requireOpenThread, requireThread, showThread, type GuardedThread } from "./guard.js";
import { OWNER, parseMentions } from "./mentions.js";
import type { Env } from "./requirements.js";
import type { Message, PostResult, ThreadState } from "./schema.js";
import { storeOverride } from "./settings.js";
import { decideWake, type HeldReason } from "./turns.js";
import { showMessages, type MessageRow } from "./views.js";

export type Author = { readonly kind: "owner" } | { readonly kind: "agent"; readonly handle: string };
export type Target = { readonly channel: string } | { readonly threadId: string };

interface Post {
  readonly author: Author;
  readonly target: Target;
  readonly text: string;
  readonly idempotencyKey?: string;
}
interface Saved {
  readonly message: MessageRow;
  readonly pending: readonly string[];
  /** Whether a reply can come even if no webhook accepts the message. */
  readonly answerable: boolean;
  readonly unknownMentions: readonly string[];
  readonly duplicate: boolean;
}

const MAX_TEXT = 40_000;
const LINEAGE_MS = 15 * 60_000;
const POLL_MS = 500;

type Woken = { thread_id: string; guard_id: string };

/**
 * Where the author was woken moments ago, newest first. Whatever it posts next is part of the same
 * exchange. Otherwise bots could dodge the turn limit, and a pause, by moving instead of replying.
 */
const recentWakes = (tx: SqlTransaction, author: Author, now: number): Woken[] =>
  author.kind === "owner"
    ? []
    : tx
        .exec<Woken>(
          `SELECT d.thread_id, t.guard_id FROM deliveries d JOIN threads t ON t.id = d.thread_id
           WHERE d.agent = ? AND d.attempts + (d.status = 'pending') > 0 AND d.updated_at >= ? ORDER BY d.updated_at DESC, d.seq DESC`,
          author.handle,
          now - LINEAGE_MS,
        )
        .toArray();

const guardForNewThread = (tx: SqlTransaction, id: string, [latest]: readonly Woken[]): string => {
  if (latest !== undefined) return latest.guard_id;
  tx.exec("INSERT INTO guards (id) VALUES (?)", id);
  return id;
};

/** An agent that moves to a thread it was not woken in must also be allowed to go on by the one that woke it. */
const guardsToPass = (tx: SqlTransaction, thread: GuardedThread, [latest, ...older]: readonly Woken[]): GuardedThread[] =>
  latest === undefined || [latest, ...older].some((woken) => woken.guard_id === thread.guardId)
    ? [thread]
    : [requireThread(tx, latest.thread_id), thread];

interface Hold {
  readonly by: string;
  readonly reason: HeldReason;
}

/** Spends a turn on the last guard when all of them let the message wake someone. */
const passGuards = (tx: SqlTransaction, guards: readonly GuardedThread[], author: Author["kind"]): Hold | undefined => {
  for (const { guardId, guard } of guards) {
    const decision = decideWake(guard, author);
    if (!decision.allow) return { by: guardId, reason: decision.reason };
  }
  if (author === "agent") tx.exec("UPDATE guards SET turns_used = turns_used + 1 WHERE id = ?", guards.at(-1)!.guardId);
  return undefined;
};

const locateThread = (tx: SqlTransaction, post: Post, messageId: string, woken: readonly Woken[], now: number): GuardedThread => {
  if ("threadId" in post.target) return requireThread(tx, post.target.threadId);
  const conversation = requireConversation(tx, post.target.channel);
  if (conversation.kind === "dm") return requireThread(tx, conversation.id);
  tx.exec(
    "INSERT INTO threads (id, conversation_id, guard_id, created_at) VALUES (?, ?, ?, ?)",
    messageId,
    conversation.id,
    guardForNewThread(tx, messageId, woken),
    now,
  );
  return requireThread(tx, messageId);
};

const threadAuthors = (tx: SqlTransaction, threadId: string): string[] =>
  tx
    .exec<{ author: string }>("SELECT DISTINCT author FROM messages WHERE thread_id = ? AND author_kind = 'agent'", threadId)
    .toArray()
    .map((row) => row.author);

const wakes = (agent: AgentRow, kind: ConversationRow["kind"], mentioned: boolean): "wake" | "notify" | undefined => {
  if (agent.delivery_mode === "webhook") return mentioned || kind === "dm" ? "wake" : undefined;
  return mentioned && agent.has_hook !== 0 ? "notify" : undefined;
};

const isSamePost = (tx: SqlTransaction, { target, text }: Post, earlier: MessageRow): boolean => {
  if (earlier.text !== text) return false;
  if ("threadId" in target) return earlier.thread_id === target.threadId;
  const { id, kind } = requireConversation(tx, target.channel);
  return earlier.conversation_id === id && (kind === "dm" || earlier.thread_id === earlier.id);
};

const save = (env: Env, post: Post): Saved =>
  env.sql.transaction((tx) => {
    const now = env.now();
    const author = post.author.kind === "owner" ? OWNER : post.author.handle;
    const [repeat] =
      post.idempotencyKey === undefined
        ? []
        : tx.exec<MessageRow>("SELECT * FROM messages WHERE author = ? AND idempotency_key = ?", author, post.idempotencyKey).toArray();
    if (repeat !== undefined) {
      if (!isSamePost(tx, post, repeat))
        throw new SwitchboardError(
          "conflict",
          "This idempotency key was already used for a different message. Use a new key for each message.",
        );
      return { message: repeat, pending: [], answerable: true, unknownMentions: [], duplicate: true };
    }

    const id = `msg_${crypto.randomUUID()}`;
    const woken = recentWakes(tx, post.author, now);
    const thread = locateThread(tx, post, id, woken, now);
    const { conversation } = thread;
    if (thread.archived) throw new SwitchboardError("forbidden", "This channel is archived. Restore it before posting.");
    const members = conversation.kind === "dm" ? membersOf(tx, conversation.id) : undefined;
    if (members !== undefined && post.author.kind === "agent" && !members.includes(author))
      throw new SwitchboardError("forbidden", `@${author} is not in this DM. Use create_dm to start one.`);

    const names = parseMentions(post.text).filter((handle) => handle !== OWNER);
    const reachable = (handle: string) => (members !== undefined && !members.includes(handle) ? undefined : findAgent(tx, handle));
    const mentions = names.filter((handle) => reachable(handle) !== undefined);
    const mentioned = new Set(mentions);

    const { seq } = tx
      .exec<{ seq: number }>(
        `INSERT INTO messages (id, conversation_id, thread_id, author_kind, author, text, mentions, idempotency_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq`,
        id,
        conversation.id,
        thread.id,
        post.author.kind,
        author,
        post.text,
        JSON.stringify(mentions),
        post.idempotencyKey ?? null,
        now,
      )
      .one();
    if (post.author.kind === "owner") {
      tx.exec("UPDATE guards SET turns_used = 0, bonus_turns = 0 WHERE id = ?", thread.guardId);
      tx.exec(
        "UPDATE deliveries SET status = 'superseded', held_reason = NULL, updated_at = ? WHERE held_by = ? AND status = 'held' AND held_reason = 'turn_limit'",
        now,
        thread.guardId,
      );
    }

    const audience = new Set([...mentions, ...(members ?? threadAuthors(tx, thread.id))]);
    audience.delete(author);
    const recipients = [...audience].flatMap((handle) => findAgent(tx, handle) ?? []);
    for (const agent of recipients)
      tx.exec(
        "INSERT INTO inbox (agent, message_seq, reason) VALUES (?, ?, ?)",
        agent.handle,
        seq,
        mentioned.has(agent.handle) ? "mention" : members !== undefined ? "dm" : "thread_reply",
      );

    const queued = recipients.flatMap((agent) => {
      const kind = wakes(agent, conversation.kind, mentioned.has(agent.handle));
      return kind === undefined ? [] : [{ id: `dlv_${crypto.randomUUID()}`, agent: agent.handle, kind }];
    });
    const hold = queued.length === 0 ? undefined : passGuards(tx, guardsToPass(tx, requireThread(tx, thread.id), woken), post.author.kind);
    for (const delivery of queued)
      tx.exec(
        `INSERT INTO deliveries (id, message_id, thread_id, agent, kind, status, held_reason, held_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        delivery.id,
        id,
        thread.id,
        delivery.agent,
        delivery.kind,
        hold === undefined ? "pending" : "held",
        hold?.reason ?? null,
        hold?.by ?? null,
        now,
        now,
      );
    return {
      message: tx.exec<MessageRow>("SELECT * FROM messages WHERE id = ?", id).one(),
      pending: hold === undefined ? queued.map((delivery) => delivery.id) : [],
      answerable: queued.length === 0 || recipients.some((agent) => agent.delivery_mode === "pull"),
      unknownMentions: names.filter((name) => !mentioned.has(name)),
      duplicate: false,
    };
  });

const checkText = (text: string): string => {
  if (text.trim() === "") throw new SwitchboardError("invalid", "The message is empty.");
  if (text.length > MAX_TEXT)
    throw new SwitchboardError("invalid", `Messages are at most ${MAX_TEXT} characters. This one has ${text.length}.`);
  return text;
};

const repliesAfter = (env: Env, message: MessageRow): Message[] =>
  showMessages(
    env.sql,
    env.sql
      .exec<MessageRow>(
        "SELECT * FROM messages WHERE thread_id = ? AND seq > ? AND author <> ? ORDER BY seq LIMIT 20",
        message.thread_id,
        message.seq,
        message.author,
      )
      .toArray(),
  );

const waitForReply = async (
  env: Env,
  { message, answerable }: Saved,
  seconds: number,
  accepted: Promise<number>,
): Promise<PostResult["wait"]> => {
  const deadline = env.now() + seconds * 1000;
  let undeliverable = false;
  void accepted.then((count) => {
    undeliverable = !answerable && count === 0;
  });
  for (;;) {
    const replies = repliesAfter(env, message);
    if (replies.length > 0) return { status: "replied", replies };
    if (requireThread(env.sql, message.thread_id).guard.paused) return { status: "paused", replies };
    if (undeliverable) return { status: "no_wake_delivered", replies };
    if (env.now() >= deadline || env.signal.aborted) return { status: "timed_out", replies };
    await env.sleep(Math.min(POLL_MS, Math.max(1, deadline - env.now())));
  }
};

export const post = async (
  env: Env,
  input: Post & { readonly waitSeconds?: number; readonly deferDelivery?: boolean },
): Promise<PostResult> => {
  checkText(input.text);
  const author: Author =
    input.author.kind === "owner" ? input.author : { kind: "agent", handle: requireAgent(env.sql, input.author.handle).handle };
  const saved = save(env, { ...input, author });
  const accepted = input.deferDelivery ? Promise.resolve(0) : dispatch(env, saved.pending);
  const wait = input.waitSeconds
    ? await waitForReply(env, saved, input.waitSeconds, accepted)
    : { status: "not_requested" as const, replies: [] };
  await accepted;
  return {
    message: showMessages(env.sql, [saved.message])[0]!,
    thread: showThread(env.sql, requireThread(env.sql, saved.message.thread_id)),
    unknown_mentions: [...saved.unknownMentions],
    duplicate: saved.duplicate,
    wait,
  };
};

type Held = { id: string; message_id: string; thread_id: string; agent: string; author_kind: "owner" | "agent" };

/** An agent gets only its newest held message from each thread, because every wake already carries the thread's history. */
const releaseHeld = (tx: SqlTransaction, guardId: string, now: number): string[] => {
  const held = tx
    .exec<Held>(
      `SELECT d.id, d.message_id, d.thread_id, d.agent, m.author_kind FROM deliveries d
       JOIN messages m ON m.id = d.message_id JOIN conversations c ON c.id = m.conversation_id
       WHERE d.held_by = ? AND d.status = 'held' AND c.archived_at IS NULL ORDER BY d.seq`,
      guardId,
    )
    .toArray();
  const newest = new Map(held.map((delivery) => [`${delivery.thread_id} ${delivery.agent}`, delivery]));
  const released: string[] = [];
  const mark = (id: string, status: string, hold?: Hold) =>
    tx.exec(
      "UPDATE deliveries SET status = ?, held_reason = ?, held_by = ?, updated_at = ? WHERE id = ?",
      status,
      hold?.reason ?? null,
      hold?.by ?? null,
      now,
      id,
    );
  const kept = new Set([...newest.values()].map((delivery) => delivery.id));
  for (const delivery of held) if (!kept.has(delivery.id)) mark(delivery.id, "superseded");
  const latest = held.filter((delivery) => kept.has(delivery.id));
  for (const group of Map.groupBy(latest, (delivery) => delivery.message_id).values()) {
    const thread = requireThread(tx, group[0]!.thread_id);
    const guards = thread.guardId === guardId ? [thread] : [requireThread(tx, guardId), thread];
    const hold = passGuards(tx, guards, group[0]!.author_kind);
    for (const delivery of group) {
      mark(delivery.id, hold === undefined ? "pending" : "held", hold);
      if (hold === undefined) released.push(delivery.id);
    }
  }
  return released;
};

const changeGuard = async (env: Env, threadId: string, change: (tx: SqlTransaction, guardId: string) => void) => {
  const released = env.sql.transaction((tx) => {
    const { guardId } = requireOpenThread(tx, threadId);
    change(tx, guardId);
    return releaseHeld(tx, guardId, env.now());
  });
  await dispatch(env, released);
  return { thread: showThread(env.sql, requireThread(env.sql, threadId)), released_wakes: released.length };
};

export const pauseThread = (env: Env, threadId: string): ThreadState => {
  env.sql.transaction((tx) => {
    const { guardId } = requireThread(tx, threadId);
    const now = env.now();
    tx.exec("UPDATE guards SET paused_at = COALESCE(paused_at, ?) WHERE id = ?", now, guardId);
    tx.exec(
      `UPDATE deliveries SET status = 'held', held_reason = 'paused', held_by = ?, updated_at = ?
       WHERE status = 'pending' AND claimed_at IS NULL AND thread_id IN (SELECT id FROM threads WHERE guard_id = ?)`,
      guardId,
      now,
      guardId,
    );
  });
  return showThread(env.sql, requireThread(env.sql, threadId));
};

export const resumeThread = (env: Env, threadId: string) =>
  changeGuard(env, threadId, (tx, guard) => tx.exec("UPDATE guards SET paused_at = NULL WHERE id = ?", guard));

export const addTurns = (env: Env, threadId: string, turns: number) =>
  changeGuard(env, threadId, (tx, guard) => tx.exec("UPDATE guards SET bonus_turns = bonus_turns + ? WHERE id = ?", turns, guard));

export const setThreadLimit = (env: Env, threadId: string, limit: number | null | "inherit") =>
  changeGuard(env, threadId, (tx, guard) => tx.exec("UPDATE guards SET max_turns = ? WHERE id = ?", storeOverride(limit), guard));
