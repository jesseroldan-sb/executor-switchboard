import type { Infer, SqlReader } from "apps";
import { requireAgent } from "./agents.js";
import { conversationName, requireConversation } from "./conversations.js";
import { loadThreads, requireThread, showThread } from "./guard.js";
import { normalizeHandle } from "./mentions.js";
import type { Env } from "./requirements.js";
import type { Delivery, DeliveryStatus, DeliverySummary, Inbox, inputs, Message, ThreadState } from "./schema.js";
import { readSettings } from "./settings.js";

export type MessageRow = {
  seq: number;
  id: string;
  conversation_id: string;
  thread_id: string;
  author_kind: "owner" | "agent";
  author: string;
  text: string;
  mentions: string;
  created_at: number;
};
type DeliveryRow = {
  seq: number;
  id: string;
  message_id: string;
  thread_id: string;
  agent: string;
  kind: "wake" | "notify";
  status: DeliveryStatus;
  held_reason: "paused" | "turn_limit" | null;
  destination: string | null;
  http_status: number | null;
  latency_ms: number | null;
  error: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
};
interface PageInput {
  readonly limit?: number;
  readonly before?: number;
}

const iso = (time: number): string => new Date(time).toISOString();
const DEFAULT_PAGE = 50;

const showDelivery = (row: DeliveryRow): DeliverySummary => ({
  id: row.id,
  agent: row.agent,
  kind: row.kind,
  status: row.status,
  ...(row.held_reason !== null && { held_reason: row.held_reason }),
  ...(row.destination !== null && { destination: row.destination }),
  ...(row.http_status !== null && { http_status: row.http_status }),
  ...(row.latency_ms !== null && { latency_ms: row.latency_ms }),
  ...(row.error !== null && { error: row.error }),
  attempts: row.attempts,
  created_at: iso(row.created_at),
  updated_at: iso(row.updated_at),
});

export const showMessages = (sql: SqlReader, rows: readonly MessageRow[]): Message[] => {
  if (rows.length === 0) return [];
  const ids = JSON.stringify(rows.map((row) => row.id));
  const names = new Map(
    sql
      .exec<{ handle: string; display_name: string }>("SELECT handle, display_name FROM agents")
      .toArray()
      .map((row) => [row.handle, row.display_name]),
  );
  const owner = readSettings(sql).owner_name;
  const deliveries = Map.groupBy(
    sql.exec<DeliveryRow>("SELECT * FROM deliveries WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY seq", ids).toArray(),
    (row) => row.message_id,
  );
  const replies = new Map(
    sql
      .exec<{ thread_id: string; count: number; last_at: number }>(
        `SELECT thread_id, COUNT(*) AS count, MAX(created_at) AS last_at FROM messages
         WHERE thread_id IN (SELECT value FROM json_each(?)) AND id <> thread_id GROUP BY thread_id`,
        ids,
      )
      .toArray()
      .map((row) => [row.thread_id, row]),
  );
  return rows.map((row) => {
    const thread = replies.get(row.id);
    return {
      id: row.id,
      seq: row.seq,
      channel_id: row.conversation_id,
      thread_id: row.thread_id,
      author: {
        kind: row.author_kind,
        handle: row.author,
        display_name: row.author_kind === "owner" ? owner : (names.get(row.author) ?? row.author),
      },
      text: row.text,
      mentions: JSON.parse(row.mentions) as string[],
      created_at: iso(row.created_at),
      reply_count: thread?.count ?? 0,
      ...(thread !== undefined && { last_reply_at: iso(thread.last_at) }),
      deliveries: (deliveries.get(row.id) ?? []).map(showDelivery),
    };
  });
};

const page = (sql: SqlReader, where: string, key: string, { limit = DEFAULT_PAGE, before }: PageInput) => {
  const rows = sql
    .exec<MessageRow>(
      `SELECT * FROM messages WHERE ${where} AND seq < ? ORDER BY seq DESC LIMIT ?`,
      key,
      before ?? Number.MAX_SAFE_INTEGER,
      limit + 1,
    )
    .toArray();
  const shown = rows.slice(0, limit).reverse();
  return {
    messages: showMessages(sql, shown),
    ...(rows.length > limit && { next_before: shown[0]!.seq }),
  };
};

export const listMessages = (sql: SqlReader, reference: string, input: PageInput) => {
  const conversation = requireConversation(sql, reference);
  const result = page(
    sql,
    conversation.kind === "channel" ? "conversation_id = ? AND id = thread_id" : "conversation_id = ?",
    conversation.id,
    input,
  );
  const threads: ThreadState[] = loadThreads(sql, [...new Set(result.messages.map((message) => message.thread_id))]).map((thread) =>
    showThread(sql, thread),
  );
  return { ...result, threads };
};

export const getThread = (sql: SqlReader, id: string, input: PageInput) => {
  const thread = requireThread(sql, id);
  return { thread: showThread(sql, thread), ...page(sql, "thread_id = ?", id, input) };
};

export const readInbox = (
  sql: SqlReader,
  agent: string,
  { unreadOnly, limit }: { readonly unreadOnly: boolean; readonly limit: number },
): Inbox => {
  const rows = sql
    .exec<MessageRow & { reason: Inbox["items"][number]["reason"]; read_at: number | null }>(
      `SELECT m.*, i.reason, i.read_at FROM inbox i JOIN messages m ON m.seq = i.message_seq
       WHERE i.agent = ?${unreadOnly ? " AND i.read_at IS NULL" : ""}
       ORDER BY i.message_seq ${unreadOnly ? "ASC" : "DESC"} LIMIT ?`,
      agent,
      limit + 1,
    )
    .toArray();
  const shown = rows.slice(0, limit);
  const messages = showMessages(sql, shown);
  const { unread } = sql.exec<{ unread: number }>("SELECT COUNT(*) AS unread FROM inbox WHERE agent = ? AND read_at IS NULL", agent).one();
  return {
    items: shown.map((row, index) => ({
      reason: row.reason,
      read: row.read_at !== null,
      channel_name: conversationName(sql, requireConversation(sql, row.conversation_id)),
      message: messages[index]!,
    })),
    unread_count: unread,
    has_more: rows.length > limit,
  };
};

export const checkInbox = (env: Env, input: Infer<typeof inputs.checkInbox>): Inbox => {
  const { handle } = requireAgent(env.sql, input.agent_handle);
  const inbox = readInbox(env.sql, handle, { unreadOnly: input.unread_only ?? true, limit: input.limit ?? 25 });
  if (!input.mark_read) return inbox;
  env.sql.exec(
    "UPDATE inbox SET read_at = ? WHERE agent = ? AND read_at IS NULL AND message_seq IN (SELECT value FROM json_each(?))",
    env.now(),
    handle,
    JSON.stringify(inbox.items.map((item) => item.message.seq)),
  );
  return { ...inbox, unread_count: inbox.unread_count - inbox.items.filter((item) => !item.read).length };
};

export const listDeliveries = (
  sql: SqlReader,
  {
    id,
    agent,
    status,
    limit = DEFAULT_PAGE,
    before,
  }: PageInput & { readonly id?: string; readonly agent?: string; readonly status?: DeliveryStatus },
): { deliveries: Delivery[]; next_before?: number } => {
  const handle = agent === undefined ? null : normalizeHandle(agent);
  const rows = sql
    .exec<DeliveryRow & { text: string; author: string }>(
      `SELECT d.*, m.text, m.author FROM deliveries d JOIN messages m ON m.id = d.message_id
       WHERE d.seq < ? AND (? IS NULL OR d.id = ?) AND (? IS NULL OR d.agent = ?) AND (? IS NULL OR d.status = ?) ORDER BY d.seq DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      id ?? null,
      id ?? null,
      handle,
      handle,
      status ?? null,
      status ?? null,
      limit + 1,
    )
    .toArray();
  const shown = rows.slice(0, limit);
  return {
    deliveries: shown.map((row) => ({
      ...showDelivery(row),
      seq: row.seq,
      message_id: row.message_id,
      thread_id: row.thread_id,
      message_text: row.text,
      author: row.author,
    })),
    ...(rows.length > limit && { next_before: shown.at(-1)!.seq }),
  };
};
