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
import { decideWake } from "./turns.js";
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

/**
 * A new thread shares the guard of the thread that woke its author moments ago, and the channels that
 * limit it. Otherwise bots could dodge the turn limit, and a pause, by opening threads instead of replying.
 */
const openThread = (tx: SqlTransaction, id: string, conversationId: string, author: Author, now: number) => {
  const [origin] =
    author.kind === "owner"
      ? []
      : tx
          .exec<{ guard_id: string; limited_by: string }>(
            `SELECT t.guard_id, t.limited_by FROM deliveries d JOIN threads t ON t.id = d.thread_id
             WHERE d.agent = ? AND (d.attempts > 0 OR (d.status = 'pending' AND d.claimed_at IS NOT NULL)) AND d.updated_at >= ?
             ORDER BY d.updated_at DESC, d.seq DESC LIMIT 1`,
            author.handle,
            now - LINEAGE_MS,
          )
          .toArray();
  if (origin === undefined) tx.exec("INSERT INTO guards (id) VALUES (?)", id);
  const limitedBy = new Set([conversationId, ...(origin === undefined ? [] : (JSON.parse(origin.limited_by) as string[]))]);
  tx.exec(
    "INSERT INTO threads (id, conversation_id, guard_id, limited_by, created_at) VALUES (?, ?, ?, ?, ?)",
    id,
    conversationId,
    origin?.guard_id ?? id,
    JSON.stringify([...limitedBy]),
    now,
  );
};

const chargeTurn = (tx: SqlTransaction, guardId: string) => tx.exec("UPDATE guards SET turns_used = turns_used + 1 WHERE id = ?", guardId);

const locateThread = (tx: SqlTransaction, post: Post, messageId: string, now: number): GuardedThread => {
  if ("threadId" in post.target) return requireThread(tx, post.target.threadId);
  const conversation = requireConversation(tx, post.target.channel);
  if (conversation.kind === "dm") return requireThread(tx, conversation.id);
  openThread(tx, messageId, conversation.id, post.author, now);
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
    const thread = locateThread(tx, post, id, now);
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
        `UPDATE deliveries SET status = 'superseded', held_reason = NULL, updated_at = ?
         WHERE status = 'held' AND held_reason = 'turn_limit' AND thread_id IN (SELECT id FROM threads WHERE guard_id = ?)`,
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
    const decision = decideWake(requireThread(tx, thread.id).guard, post.author.kind);
    if (queued.length > 0 && decision.allow && post.author.kind === "agent") chargeTurn(tx, thread.guardId);
    for (const delivery of queued) {
      // why: every wake carries the thread's history, so an agent never needs an older one from the same thread.
      tx.exec(
        "UPDATE deliveries SET status = 'superseded', held_reason = NULL, updated_at = ? WHERE status = 'held' AND thread_id = ? AND agent = ?",
        now,
        thread.id,
        delivery.agent,
      );
      tx.exec(
        `INSERT INTO deliveries (id, message_id, thread_id, agent, kind, status, held_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        delivery.id,
        id,
        thread.id,
        delivery.agent,
        delivery.kind,
        decision.allow ? "pending" : "held",
        decision.allow ? null : decision.reason,
        now,
        now,
      );
    }
    return {
      message: tx.exec<MessageRow>("SELECT * FROM messages WHERE id = ?", id).one(),
      pending: decision.allow ? queued.map((delivery) => delivery.id) : [],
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

type Held = { id: string; message_id: string; thread_id: string; author_kind: Author["kind"] };

/** Goes message by message, oldest first, for as long as there are turns. */
const releaseHeld = (tx: SqlTransaction, guardId: string, now: number): string[] => {
  const held = tx
    .exec<Held>(
      `SELECT d.id, d.message_id, d.thread_id, m.author_kind FROM deliveries d
       JOIN messages m ON m.id = d.message_id JOIN threads t ON t.id = d.thread_id
       WHERE t.guard_id = ? AND d.status = 'held' ORDER BY d.seq`,
      guardId,
    )
    .toArray();
  const released: string[] = [];
  for (const group of Map.groupBy(held, (delivery) => delivery.message_id).values()) {
    const { thread_id, author_kind } = group[0]!;
    const decision = decideWake(requireThread(tx, thread_id).guard, author_kind);
    if (decision.allow && author_kind === "agent") chargeTurn(tx, guardId);
    for (const { id } of group) {
      tx.exec(
        "UPDATE deliveries SET status = ?, held_reason = ?, updated_at = ? WHERE id = ?",
        decision.allow ? "pending" : "held",
        decision.allow ? null : decision.reason,
        now,
        id,
      );
      if (decision.allow) released.push(id);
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
      `UPDATE deliveries SET status = 'superseded', updated_at = ?
       WHERE status = 'pending' AND claimed_at IS NULL AND thread_id IN (SELECT id FROM threads WHERE guard_id = ?)
         AND EXISTS (SELECT 1 FROM deliveries n WHERE n.thread_id = deliveries.thread_id AND n.agent = deliveries.agent AND n.seq > deliveries.seq)`,
      now,
      guardId,
    );
    tx.exec(
      `UPDATE deliveries SET status = 'held', held_reason = 'paused', updated_at = ?
       WHERE status = 'pending' AND claimed_at IS NULL AND thread_id IN (SELECT id FROM threads WHERE guard_id = ?)`,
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
