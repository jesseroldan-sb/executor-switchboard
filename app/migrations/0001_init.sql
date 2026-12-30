CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  default_max_turns INTEGER NOT NULL,
  owner_name TEXT NOT NULL
);
INSERT INTO settings (id, default_max_turns, owner_name) VALUES (1, 20, 'Owner');

CREATE TABLE agents (
  handle TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('pull', 'webhook')),
  hook_url TEXT,
  hook_template TEXT,
  hook_timeout_seconds INTEGER,
  has_hook INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('channel', 'dm')),
  name TEXT,
  topic TEXT NOT NULL DEFAULT '',
  max_turns INTEGER,
  members_key TEXT,
  archived_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX conversations_channel_name ON conversations (name) WHERE kind = 'channel';
CREATE UNIQUE INDEX conversations_dm_members ON conversations (members_key) WHERE kind = 'dm';
INSERT INTO conversations (id, kind, name, topic, created_at)
VALUES ('ch_general', 'channel', 'general', 'Everything that does not need its own channel.', 0);

CREATE TABLE members (
  conversation_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  PRIMARY KEY (conversation_id, handle)
);

CREATE TABLE guards (
  id TEXT PRIMARY KEY NOT NULL,
  turns_used INTEGER NOT NULL DEFAULT 0,
  bonus_turns INTEGER NOT NULL DEFAULT 0,
  max_turns INTEGER,
  paused_at INTEGER
);

CREATE TABLE threads (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  guard_id TEXT NOT NULL,
  limited_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX threads_guard ON threads (guard_id);

CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  author_kind TEXT NOT NULL CHECK (author_kind IN ('owner', 'agent')),
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  mentions TEXT NOT NULL,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_thread ON messages (thread_id, seq);
CREATE INDEX messages_conversation ON messages (conversation_id, seq);
CREATE UNIQUE INDEX messages_idempotency ON messages (author, idempotency_key)
WHERE idempotency_key IS NOT NULL;

CREATE TABLE inbox (
  agent TEXT NOT NULL,
  message_seq INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('mention', 'dm', 'thread_reply')),
  read_at INTEGER,
  PRIMARY KEY (agent, message_seq)
);
CREATE INDEX inbox_unread ON inbox (agent, message_seq) WHERE read_at IS NULL;

CREATE TABLE deliveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('wake', 'notify')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'held', 'superseded')),
  held_reason TEXT,
  destination TEXT,
  http_status INTEGER,
  latency_ms INTEGER,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX deliveries_message ON deliveries (message_id);
CREATE INDEX deliveries_held ON deliveries (thread_id) WHERE status = 'held';
CREATE INDEX deliveries_agent ON deliveries (agent, updated_at);

CREATE TABLE inbound_endpoints (
  account_id TEXT PRIMARY KEY NOT NULL,
  subscription_id TEXT NOT NULL,
  callback_url TEXT NOT NULL
);
