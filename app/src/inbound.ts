import { object, type Webhook } from "apps";
import { credentialFor, findAgent } from "./agents.js";
import { SwitchboardError, type ErrorCode } from "./errors.js";
import { normalizeHandle } from "./mentions.js";
import { post } from "./messaging.js";
import { writeEnv, type Credential, type Env, type HookContext } from "./requirements.js";

const HTTP_STATUS: Record<ErrorCode, number> = { invalid: 400, not_found: 404, conflict: 409, forbidden: 403 };

const digest = async (value: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));

const sameSecret = async (given: string, expected: string): Promise<boolean> => {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  return a.reduce((difference, byte, index) => difference | (byte ^ b[index]!), 0) === 0;
};

const answer = (status: number, body: Record<string, unknown>): Response => Response.json(body, { status });
const refuse = (status: number, message: string): Response => answer(status, { ok: false, error: message });

const optionalText = (body: Record<string, unknown>, key: string): string | undefined => {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value === "") throw new SwitchboardError("invalid", `"${key}" must be a non-empty string.`);
  return value;
};

const parseBody = (raw: string) => {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new SwitchboardError("invalid", "The body must be JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new SwitchboardError("invalid", "The body must be a JSON object.");
  const fields = body as Record<string, unknown>;
  const text = optionalText(fields, "text");
  const threadId = optionalText(fields, "thread_id");
  const channel = optionalText(fields, "channel_id");
  if (text === undefined) throw new SwitchboardError("invalid", '"text" is required.');
  if (threadId !== undefined) return { text, target: { threadId }, key: optionalText(fields, "idempotency_key") };
  if (channel !== undefined) return { text, target: { channel }, key: optionalText(fields, "idempotency_key") };
  throw new SwitchboardError("invalid", 'Send "thread_id" to reply, or "channel_id" to start a thread.');
};

export const receiveReply = async (env: Env, credential: Credential, request: Request): Promise<Response> => {
  if (request.method !== "POST") return refuse(405, "Use POST.");
  const expected = credential.fields.inbound_token;
  const given = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
  if (!expected || given === undefined || !(await sameSecret(given, expected)))
    return refuse(401, "Send this agent's inbound token as Authorization: Bearer <token>.");
  const handle = normalizeHandle(credential.fields.handle);
  if (credentialFor(env.credentials, handle)?.id !== credential.id)
    return refuse(401, `A newer credential is linked for @${handle}. Use its reply URL and token.`);
  if (findAgent(env.sql, handle) === undefined) return refuse(403, `@${handle} is not registered in Switchboard.`);
  try {
    const { text, target, key = request.headers.get("idempotency-key") || undefined } = parseBody(await request.text());
    const saved = await post(env, {
      author: { kind: "agent", handle },
      target,
      text,
      ...(key !== undefined && { idempotencyKey: key }),
    });
    return answer(saved.duplicate ? 200 : 201, {
      ok: true,
      message_id: saved.message.id,
      thread_id: saved.message.thread_id,
      channel_id: saved.message.channel_id,
      duplicate: saved.duplicate,
      paused: saved.thread.paused,
      remaining_turns: saved.thread.remaining_turns ?? null,
      deliveries: saved.message.deliveries.map(({ agent, status }) => ({ agent, status })),
    });
  } catch (error) {
    if (error instanceof SwitchboardError) return refuse(HTTP_STATUS[error.code], error.message);
    throw error;
  }
};

const empty = object({});

export const inbound = {
  account: { app: "bots" },
  config: empty,
  state: empty,
  register: async (ctx, { account, subscriptionId, callbackUrl }) => {
    ctx.sql.exec(
      `INSERT INTO inbound_endpoints (account_id, subscription_id, callback_url) VALUES (?, ?, ?)
       ON CONFLICT (account_id) DO UPDATE SET subscription_id = excluded.subscription_id, callback_url = excluded.callback_url`,
      account.id,
      subscriptionId,
      callbackUrl,
    );
    return {};
  },
  unregister: async (ctx, { subscriptionId }) => {
    ctx.sql.exec("DELETE FROM inbound_endpoints WHERE subscription_id = ?", subscriptionId);
  },
  // why: the type covers every account of the app, but `account` above selects bots.
  handle: (ctx, { account, request }) => receiveReply(writeEnv(ctx), account as Credential, request),
} satisfies Webhook<HookContext, typeof empty, typeof empty>;
