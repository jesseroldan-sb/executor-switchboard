import type { SqlReader } from "apps";
import { requireAgent } from "./agents.js";
import { SwitchboardError } from "./errors.js";
import { isAgentHandle, normalizeHandle, OWNER } from "./mentions.js";
import type { Env } from "./requirements.js";
import type { Channel, Dm } from "./schema.js";
import { showStoredLimit, storeOverride } from "./settings.js";

export type ConversationRow = {
  id: string;
  kind: "channel" | "dm";
  name: string | null;
  topic: string;
  max_turns: number | null;
  archived_at: number | null;
};
type Listed = ConversationRow & { last_at: number | null };

const LAST_MESSAGE = "(SELECT m.created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1) AS last_at";

export const findConversation = (sql: SqlReader, reference: string): ConversationRow | undefined => {
  const value = reference.trim();
  return sql
    .exec<ConversationRow>(
      "SELECT * FROM conversations WHERE id = ? OR (kind = 'channel' AND name = ?) ORDER BY id = ? DESC LIMIT 1",
      value,
      value.replace(/^#/, "").toLowerCase(),
      value,
    )
    .toArray()[0];
};

export const requireConversation = (sql: SqlReader, reference: string): ConversationRow => {
  const found = findConversation(sql, reference);
  if (found === undefined)
    throw new SwitchboardError("not_found", `No channel or DM matches "${reference}". Call list_channels or list_dms.`);
  return found;
};

const requireChannel = (sql: SqlReader, reference: string): ConversationRow => {
  const found = requireConversation(sql, reference);
  if (found.kind !== "channel") throw new SwitchboardError("invalid", "That is a DM, not a channel.");
  return found;
};

export const membersOf = (sql: SqlReader, conversation: string): string[] =>
  sql
    .exec<{ handle: string }>("SELECT handle FROM members WHERE conversation_id = ? ORDER BY handle", conversation)
    .toArray()
    .map((row) => row.handle);

export const conversationName = (sql: SqlReader, conversation: Pick<ConversationRow, "id" | "kind" | "name">): string =>
  conversation.kind === "channel"
    ? (conversation.name ?? conversation.id)
    : membersOf(sql, conversation.id)
        .map((handle) => `@${handle}`)
        .join(", ");

const channelName = (input: string): string => {
  const name = input.trim().replace(/^#/, "").toLowerCase();
  if (!isAgentHandle(name) && !["all", "channel", "everyone", "here", OWNER].includes(name))
    throw new SwitchboardError("invalid", `"${name}" cannot be a channel name. Use lowercase letters, digits, - and _.`);
  return name;
};

const showChannel = (row: Listed): Channel => ({
  id: row.id,
  name: row.name ?? row.id,
  topic: row.topic,
  archived: row.archived_at !== null,
  ...(row.max_turns !== null && { max_autonomous_turns: showStoredLimit(row.max_turns) }),
  ...(row.last_at !== null && { last_message_at: new Date(row.last_at).toISOString() }),
});

const getChannel = (sql: SqlReader, id: string): Channel =>
  showChannel(sql.exec<Listed>(`SELECT c.*, ${LAST_MESSAGE} FROM conversations c WHERE c.id = ?`, id).one());

export const listChannels = (sql: SqlReader, includeArchived: boolean): Channel[] =>
  sql
    .exec<Listed>(
      `SELECT c.*, ${LAST_MESSAGE} FROM conversations c
       WHERE c.kind = 'channel'${includeArchived ? "" : " AND c.archived_at IS NULL"} ORDER BY c.name`,
    )
    .toArray()
    .map(showChannel);

export const createChannel = (
  env: Env,
  input: { readonly name: string; readonly topic?: string; readonly max_autonomous_turns?: number | null | "inherit" },
): Channel => {
  const name = channelName(input.name);
  const id = `ch_${crypto.randomUUID()}`;
  const created = env.sql.exec(
    `INSERT INTO conversations (id, kind, name, topic, max_turns, created_at) VALUES (?, 'channel', ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    id,
    name,
    input.topic?.trim() ?? "",
    storeOverride(input.max_autonomous_turns === undefined ? "inherit" : input.max_autonomous_turns),
    env.now(),
  );
  if (created.rowsWritten === 0)
    throw new SwitchboardError(
      "conflict",
      `#${name} already exists. It may be archived; archive_channel with archived: false restores it.`,
    );
  return getChannel(env.sql, id);
};

export const updateChannel = (
  env: Env,
  input: {
    readonly channel: string;
    readonly name?: string;
    readonly topic?: string;
    readonly max_autonomous_turns?: number | null | "inherit";
  },
): Channel => {
  const current = requireChannel(env.sql, input.channel);
  const name = input.name === undefined ? current.name : channelName(input.name);
  env.sql.transaction((tx) => {
    const taken = tx.exec("SELECT 1 FROM conversations WHERE kind = 'channel' AND name = ? AND id <> ?", name, current.id).toArray();
    if (taken.length > 0) throw new SwitchboardError("conflict", `#${name} already exists.`);
    tx.exec(
      "UPDATE conversations SET name = ?, topic = ?, max_turns = ? WHERE id = ?",
      name,
      input.topic?.trim() ?? current.topic,
      input.max_autonomous_turns === undefined ? current.max_turns : storeOverride(input.max_autonomous_turns),
      current.id,
    );
  });
  return getChannel(env.sql, current.id);
};

export const archiveChannel = (env: Env, reference: string, archived: boolean): Channel => {
  const channel = requireChannel(env.sql, reference);
  env.sql.transaction((tx) => {
    tx.exec("UPDATE conversations SET archived_at = ? WHERE id = ?", archived ? env.now() : null, channel.id);
    if (archived)
      tx.exec(
        `UPDATE deliveries SET status = 'superseded', held_reason = NULL, updated_at = ?
         WHERE (status = 'held' OR (status = 'pending' AND claimed_at IS NULL))
           AND thread_id IN (SELECT id FROM threads WHERE conversation_id = ?)`,
        env.now(),
        channel.id,
      );
  });
  return getChannel(env.sql, channel.id);
};

const showDm = (sql: SqlReader, row: { id: string; last_at: number | null }): Dm => ({
  id: row.id,
  thread_id: row.id,
  participants: membersOf(sql, row.id),
  ...(row.last_at !== null && { last_message_at: new Date(row.last_at).toISOString() }),
});

export const listDms = (sql: SqlReader, agent?: string): Dm[] => {
  const handle = agent === undefined ? null : normalizeHandle(agent);
  return sql
    .exec<Listed>(
      `SELECT c.*, ${LAST_MESSAGE} FROM conversations c
       WHERE c.kind = 'dm' AND (? IS NULL OR EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.handle = ?))
       ORDER BY COALESCE(last_at, c.created_at) DESC`,
      handle,
      handle,
    )
    .toArray()
    .map((row) => showDm(sql, row));
};

/** One DM exists per set of people, so asking again returns the same one. */
export const createDm = (env: Env, participants: readonly string[]): Dm => {
  const handles = [...new Set(participants.map(normalizeHandle))].sort();
  if (handles.length < 2) throw new SwitchboardError("invalid", 'A DM needs at least two participants. Use "owner" for the human.');
  for (const handle of handles) if (handle !== OWNER) requireAgent(env.sql, handle);
  const key = handles.join(" ");
  const id = env.sql.transaction((tx) => {
    const existing = tx.exec<{ id: string }>("SELECT id FROM conversations WHERE kind = 'dm' AND members_key = ?", key).toArray()[0];
    const dm = existing?.id ?? `dm_${crypto.randomUUID()}`;
    if (existing === undefined) {
      tx.exec("INSERT INTO conversations (id, kind, members_key, created_at) VALUES (?, 'dm', ?, ?)", dm, key, env.now());
      tx.exec("INSERT INTO guards (id) VALUES (?)", dm);
      tx.exec(
        "INSERT INTO threads (id, conversation_id, guard_id, limited_by, created_at) VALUES (?, ?, ?, json_array(?), ?)",
        dm,
        dm,
        dm,
        dm,
        env.now(),
      );
    }
    for (const handle of handles) tx.exec("INSERT OR IGNORE INTO members (conversation_id, handle) VALUES (?, ?)", dm, handle);
    return dm;
  });
  return listDms(env.sql).find((dm) => dm.id === id)!;
};
