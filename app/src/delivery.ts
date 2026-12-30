import type { JsonValue, SqlReader } from "apps";
import { credentialFor, findAgent, hookUrl, inboundUrl, timeoutMs, type AgentRow } from "./agents.js";
import { conversationName } from "./conversations.js";
import { SwitchboardError } from "./errors.js";
import { requireOpenThread, requireThread } from "./guard.js";
import { renderTemplate, type WakePayload } from "./payload.js";
import type { Credential, Env } from "./requirements.js";
import { remainingTurns } from "./turns.js";
import type { MessageRow } from "./views.js";

type Queued = { id: string; message_id: string; thread_id: string; agent: string; claimed_at: number };
type Outcome = {
  readonly status: "sent" | "failed";
  readonly destination?: string;
  readonly httpStatus?: number;
  readonly latencyMs?: number;
  readonly error?: string;
};

const HISTORY_LENGTH = 20;
const ERROR_BYTES = 2_000;
const ERROR_LENGTH = 300;
const STALE_PENDING_MS = 60_000;

const buildPayload = (sql: SqlReader, delivery: Queued, agent: AgentRow, credential: Credential | undefined): WakePayload => {
  const message = sql.exec<MessageRow>("SELECT * FROM messages WHERE id = ?", delivery.message_id).one();
  const thread = requireThread(sql, delivery.thread_id);
  const history = sql
    .exec<MessageRow>(
      "SELECT * FROM messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
      thread.id,
      message.seq,
      HISTORY_LENGTH,
    )
    .toArray()
    .reverse();
  const callback = credential?.fields.inbound_token ? inboundUrl(sql, credential) : undefined;
  const remaining = remainingTurns(thread.guard);
  return {
    type: thread.conversation.kind === "dm" ? "dm" : "mention",
    delivery_id: delivery.id,
    agent: { handle: agent.handle, display_name: agent.display_name, role: agent.role },
    channel: { id: thread.conversation.id, name: conversationName(sql, thread.conversation), kind: thread.conversation.kind },
    thread: { id: thread.id, turns_used: thread.guard.turnsUsed, remaining_turns: Number.isFinite(remaining) ? remaining : null },
    message: {
      id: message.id,
      text: message.text,
      author: message.author,
      author_kind: message.author_kind,
      created_at: new Date(message.created_at).toISOString(),
    },
    history: history.map((row) => ({ author: row.author, text: row.text, created_at: new Date(row.created_at).toISOString() })),
    reply: callback === undefined ? null : { url: callback, thread_id: thread.id },
  };
};

const SCHEME = /^(?:apikey|basic|bearer|digest|token)$/i;

const partsOfUrl = (value: string): string[] => {
  const url = URL.parse(value);
  return url === null ? [value] : [value, url.href, url.pathname + url.search, url.pathname, ...url.searchParams.values()];
};

/** A URL is only secret when it comes from the credential. One saved with the agent is shown to everyone. */
const redact = (text: string, agent: AgentRow, credential: Credential | undefined): string => {
  if (credential === undefined) return text;
  const { auth_value = "", inbound_token = "", webhook_url } = credential.fields;
  return [
    auth_value,
    ...auth_value.split(/[\s=:,"']+/).filter((part) => !SCHEME.test(part)),
    inbound_token,
    ...(agent.hook_url === null ? partsOfUrl(webhook_url) : []),
  ]
    .filter((secret) => secret.length >= 6)
    .sort((a, b) => b.length - a.length)
    .reduce((clean, secret) => clean.replaceAll(secret, "[secret]"), text);
};

const readStart = async (response: Response): Promise<string> => {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let text = "";
  while (text.length < ERROR_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => undefined);
  return text.slice(0, ERROR_BYTES);
};

const describeFailure = (error: unknown, timedOut: boolean, origin: string, seconds: number): string => {
  if (timedOut) return `${origin} did not answer within ${seconds}s. It may still have received the message.`;
  if (error instanceof Error && error.name === "NetworkRefused") return `Executor's network policy refused ${origin}.`;
  return `Could not reach ${origin}.`;
};

const attempt = async (env: Env, delivery: Queued): Promise<Outcome> => {
  const agent = findAgent(env.sql, delivery.agent);
  if (agent === undefined) return { status: "failed", error: `@${delivery.agent} is no longer registered.` };
  const credential = credentialFor(env.credentials, agent.handle);
  const target = URL.parse(hookUrl(agent, credential) ?? "");
  if (target === null) return { status: "failed", error: `@${agent.handle} has no webhook URL yet. Set one, or link its credential.` };
  const { origin } = target;
  const headers = new Headers({
    "content-type": "application/json",
    "user-agent": "executor-switchboard",
    "x-switchboard-delivery": delivery.id,
  });
  if (credential?.fields.auth_value) {
    if (URL.parse(credential.fields.webhook_url)?.href !== target.href)
      return {
        status: "failed",
        destination: origin,
        error:
          "The linked credential may only be sent to the URL it was linked with. Clear this agent's URL to use that one, or link a new credential.",
      };
    try {
      headers.set(credential.fields.auth_header?.trim() || "authorization", credential.fields.auth_value);
    } catch {
      return { status: "failed", destination: origin, error: "The linked credential's header name or value is not valid in HTTP." };
    }
  }
  const payload = buildPayload(env.sql, delivery, agent, credential);
  const body = agent.hook_template === null ? payload : renderTemplate(JSON.parse(agent.hook_template) as JsonValue, payload);
  const timeout = AbortSignal.timeout(timeoutMs(agent));
  const started = env.now();
  try {
    const response = await env.fetch(target.href, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.any([env.signal, timeout]),
    });
    const reached = { destination: origin, httpStatus: response.status, latencyMs: env.now() - started };
    if (response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { status: "sent", ...reached };
    }
    if (response.status >= 300 && response.status < 400)
      return { status: "failed", ...reached, error: "The endpoint redirected. Switchboard does not follow redirects; use the final URL." };
    const said = redact(await readStart(response).catch(() => ""), agent, credential)
      .trim()
      .slice(0, ERROR_LENGTH);
    return { status: "failed", ...reached, error: said === "" ? `HTTP ${response.status}` : said };
  } catch (error) {
    return {
      status: "failed",
      destination: origin,
      latencyMs: env.now() - started,
      error: describeFailure(error, timeout.aborted, origin, timeoutMs(agent) / 1000),
    };
  }
};

const send = async (env: Env, delivery: Queued): Promise<boolean> => {
  const outcome = await attempt(env, delivery);
  env.sql.exec(
    `UPDATE deliveries SET status = ?, destination = ?, http_status = ?, latency_ms = ?, error = ?,
     attempts = attempts + 1, updated_at = ? WHERE id = ? AND claimed_at = ?`,
    outcome.status,
    outcome.destination ?? null,
    outcome.httpStatus ?? null,
    outcome.latencyMs ?? null,
    outcome.error ?? null,
    env.now(),
    delivery.id,
    delivery.claimed_at,
  );
  return outcome.status === "sent";
};

/** Sends pending deliveries nobody else has started. Resolves to how many the endpoints accepted. */
export const dispatch = async (env: Env, ids: readonly string[]): Promise<number> => {
  if (ids.length === 0) return 0;
  const queued = env.sql
    .exec<Queued & { seq: number }>(
      `UPDATE deliveries SET claimed_at = ?, updated_at = ? WHERE status = 'pending' AND claimed_at IS NULL AND id IN (SELECT value FROM json_each(?))
       RETURNING seq, id, message_id, thread_id, agent, claimed_at`,
      env.now(),
      env.now(),
      JSON.stringify(ids),
    )
    .toArray()
    .sort((a, b) => a.seq - b.seq);
  const accepted = await Promise.all(queued.map((delivery) => send(env, delivery)));
  return accepted.filter(Boolean).length;
};

/** Sends what a post with defer_delivery left pending. */
export const sendDeferred = async (env: Env, messageId: string): Promise<void> => {
  if (env.sql.exec("SELECT 1 FROM messages WHERE id = ?", messageId).toArray().length === 0)
    throw new SwitchboardError("not_found", `No message has the id "${messageId}".`);
  const rows = env.sql.exec<{ id: string }>("SELECT id FROM deliveries WHERE message_id = ?", messageId).toArray();
  await dispatch(
    env,
    rows.map((row) => row.id),
  );
};

export const retryDelivery = async (env: Env, id: string): Promise<void> => {
  const [delivery] = env.sql.exec<{ thread_id: string }>("SELECT thread_id FROM deliveries WHERE id = ?", id).toArray();
  if (delivery === undefined) throw new SwitchboardError("not_found", `No delivery has the id "${id}".`);
  if (requireOpenThread(env.sql, delivery.thread_id).guard.paused)
    throw new SwitchboardError("forbidden", "This thread is paused. Resume it before retrying.");
  const claimed = env.sql.exec(
    "UPDATE deliveries SET status = 'pending', error = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND (status = 'failed' OR (status = 'pending' AND updated_at < ?))",
    env.now(),
    id,
    env.now() - STALE_PENDING_MS,
  );
  if (claimed.rowsWritten === 0) throw new SwitchboardError("conflict", "Only failed deliveries can be retried.");
  await dispatch(env, [id]);
};
