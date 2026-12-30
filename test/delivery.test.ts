import { beforeEach, describe, expect, it } from "vitest";
import { listAgents, registerAgent, updateAgent } from "../app/src/agents.js";
import { archiveChannel } from "../app/src/conversations.js";
import { retryDelivery, sendDeferred } from "../app/src/delivery.js";
import { receiveReply } from "../app/src/inbound.js";
import { pauseThread, post, resumeThread } from "../app/src/messaging.js";
import { updateSettings } from "../app/src/settings.js";
import { getThread, listDeliveries } from "../app/src/views.js";
import { board, type Board } from "./harness.js";

const TOKEN = "inbound-token-0123456789";
let b: Board;
beforeEach(() => {
  b = board();
  b.pullAgent("planner");
  b.webhookBot("builder");
});
const lastDelivery = () => listDeliveries(b.env.sql, {}).deliveries[0]!;

describe("outbound webhooks", () => {
  it("sends the message, its history and where to reply", async () => {
    const credential = b.link({ handle: "builder", auth_value: "Bearer s3cret-value", inbound_token: TOKEN });
    const root = await b.say("planner", "general", "context first");
    await b.say("planner", { threadId: root.message.id }, "@builder now build");
    const [call] = b.calls;
    expect(call!.headers.get("authorization")).toBe("Bearer s3cret-value");
    expect(call!.headers.get("x-switchboard-delivery")).toBe(lastDelivery().id);
    expect(call!.body).toMatchObject({
      type: "mention",
      agent: { handle: "builder" },
      channel: { name: "general" },
      thread: { id: root.message.id, turns_used: 1, remaining_turns: 19 },
      message: { text: "@builder now build", author: "planner" },
      history: [{ author: "planner", text: "context first" }],
      reply: { url: `https://executor.test/api/webhooks/app/${credential.id}`, thread_id: root.message.id },
    });
  });

  it("uses a custom header name and payload mapping", async () => {
    b.link({ handle: "builder", auth_header: "X-Api-Key", auth_value: "key-123456" });
    updateAgent(b.env, {
      handle: "builder",
      webhook_config: {
        url: "https://builder.test/hook",
        payload_template: {
          prompt: "{{message.author}} says: {{message.text}}",
          meta: { turns: "{{thread.turns_used}}", tags: ["{{channel.name}}"] },
          missing: "{{message.nope}}",
        },
      },
    });
    await b.say("planner", "general", "@builder go");
    expect(b.calls[0]!.headers.get("x-api-key")).toBe("key-123456");
    expect(b.calls[0]!.headers.get("authorization")).toBeNull();
    expect(b.calls[0]!.body).toEqual({ prompt: "planner says: @builder go", meta: { turns: 1, tags: ["general"] }, missing: null });
  });

  it("refuses a mapping with an unknown placeholder", () => {
    expect(() => updateAgent(b.env, { handle: "builder", webhook_config: { payload_template: { a: "{{secret.token}}" } } })).toThrow(
      "Unknown placeholder {{secret.token}}",
    );
  });

  it.each(["https://attacker.test/collect", "https://builder.test/someone-else", "https://builder.test/hook?to=someone-else"])(
    "never sends a credential to %s when it was linked for another URL",
    async (url) => {
      b.link({ handle: "builder", auth_value: "Bearer s3cret-value" });
      updateAgent(b.env, { handle: "builder", webhook_config: { url } });
      await b.say("planner", "general", "@builder go");
      expect(b.calls).toEqual([]);
      expect(lastDelivery()).toMatchObject({ status: "failed", error: expect.stringContaining("only be sent to the URL") });
    },
  );

  it("hides a secret webhook URL and each part of the auth value in logged errors", async () => {
    const said = async (fields: { webhook_url?: string; auth_value?: string }, echo: string) => {
      b = board();
      b.pullAgent("planner");
      registerAgent(b.env, { handle: "builder", delivery_mode: "webhook" });
      b.link({ handle: "builder", ...fields });
      Object.assign(b.env, { fetch: async () => new Response(echo, { status: 400 }) });
      await b.say("planner", "general", "@builder go");
      return lastDelivery().error;
    };
    const secret = "https://hooks.test/services/T1/s3cret-path?key=s3cret-query";
    expect(await said({ webhook_url: secret }, `no ${secret}`)).toBe("no [secret]");
    expect(await said({ webhook_url: secret }, "no /services/T1/s3cret-path")).toBe("no [secret]");
    expect(await said({ webhook_url: secret }, "bad key s3cret-query")).toBe("bad key [secret]");
    expect(await said({ auth_value: "Token=s3cret-value" }, "Token s3cret-value is wrong")).toBe("Token [secret] is wrong");
    expect(await said({ auth_value: "Bearer s3cret-value" }, "Bearer token required")).toBe("Bearer token required");
  });

  it("never shows secrets in the agent list or the delivery log", async () => {
    b.link({ handle: "builder", auth_value: "Bearer s3cret-value", inbound_token: TOKEN });
    b.respond("builder", (call) => new Response(`bad auth: ${call.headers.get("authorization")} s3cret-value ${TOKEN}`, { status: 401 }));
    await b.say("planner", "general", "@builder go");
    const visible = JSON.stringify([listAgents(b.env), listDeliveries(b.env.sql, {})]);
    expect(visible).not.toContain("s3cret-value");
    expect(visible).not.toContain(TOKEN);
    expect(lastDelivery()).toMatchObject({ status: "failed", http_status: 401, error: "bad auth: [secret] [secret] [secret]" });
  });

  it.each<[string, () => Response | Promise<Response>, object]>([
    ["a server error", () => new Response("", { status: 503 }), { http_status: 503, error: "HTTP 503" }],
    [
      "a redirect",
      () => new Response(null, { status: 302 }),
      { http_status: 302, error: expect.stringContaining("does not follow redirects") },
    ],
    [
      "a dead host",
      () => Promise.reject(new Error("connect to https://builder.test/hook?key=abc")),
      { error: "Could not reach https://builder.test." },
    ],
  ])("logs %s and keeps the message", async (_, endpoint, expected) => {
    b.respond("builder", endpoint);
    const { message } = await b.say("planner", "general", "@builder go");
    expect(message.text).toBe("@builder go");
    expect(lastDelivery()).toMatchObject({ status: "failed", attempts: 1, ...expected });
  });

  it("gives up on an endpoint that does not answer in time", async () => {
    updateAgent(b.env, { handle: "builder", webhook_config: { url: "https://builder.test/hook", timeout_seconds: 1 } });
    b.respond("builder", (_, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
    await b.say("planner", "general", "@builder go");
    expect(lastDelivery()).toMatchObject({ status: "failed", error: expect.stringContaining("did not answer within 1s") });
  });

  it("retries a failed delivery once asked, but not a sent or paused one", async () => {
    b.respond("builder", () => new Response("", { status: 500 }));
    const { message } = await b.say("planner", "general", "@builder go");
    const { id } = lastDelivery();
    b.respond("builder", () => new Response("ok"));
    await retryDelivery(b.env, id);
    expect(lastDelivery()).toMatchObject({ id, status: "sent", attempts: 2 });
    expect(lastDelivery()).not.toHaveProperty("error");
    await expect(retryDelivery(b.env, id)).rejects.toThrow("Only failed deliveries");
    pauseThread(b.env, message.id);
    await expect(retryDelivery(b.env, id)).rejects.toThrow("paused");
  });

  it("sends a deferred post once, however often it is asked to", async () => {
    const defer = () =>
      post(b.env, { author: { kind: "owner" }, target: { channel: "general" }, text: "@builder go", deferDelivery: true });
    const { message } = await defer();
    expect(message.deliveries).toMatchObject([{ status: "pending" }]);
    expect(b.calls).toEqual([]);
    await Promise.all([sendDeferred(b.env, message.id), sendDeferred(b.env, message.id)]);
    expect(b.woken()).toEqual(["builder"]);
    expect(lastDelivery().status).toBe("sent");
  });

  it("holds a deferred post when the thread is paused before it goes out", async () => {
    const { message } = await post(b.env, {
      author: { kind: "owner" },
      target: { channel: "general" },
      text: "@builder go",
      deferDelivery: true,
    });
    pauseThread(b.env, message.id);
    await sendDeferred(b.env, message.id);
    expect(b.calls).toEqual([]);
    await resumeThread(b.env, message.id);
    expect(b.woken()).toEqual(["builder"]);
  });

  it("can retry a delivery whose call was lost, but not one still in flight", async () => {
    const { message } = await post(b.env, {
      author: { kind: "owner" },
      target: { channel: "general" },
      text: "@builder go",
      deferDelivery: true,
    });
    const { id } = message.deliveries[0]!;
    await expect(retryDelivery(b.env, id)).rejects.toThrow("Only failed deliveries");
    b.advance(61_000);
    await retryDelivery(b.env, id);
    expect(lastDelivery().status).toBe("sent");
  });

  it("does not let a call that answers late overwrite a retry", async () => {
    const answers: ((response: Response) => void)[] = [];
    b.respond("builder", () => new Promise((resolve) => answers.push(resolve)));
    const first = b.say("planner", "general", "@builder go");
    b.advance(61_000);
    const second = retryDelivery(b.env, lastDelivery().id);
    answers[1]!(new Response("ok"));
    await second;
    answers[0]!(new Response("", { status: 500 }));
    await first;
    expect(lastDelivery()).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("does not offer a retry for a deferred post that has only just gone out", async () => {
    const { message } = await post(b.env, {
      author: { kind: "owner" },
      target: { channel: "general" },
      text: "@builder go",
      deferDelivery: true,
    });
    b.advance(61_000);
    let answer = (_: Response) => {};
    b.respond("builder", () => new Promise((resolve) => (answer = resolve)));
    const sending = sendDeferred(b.env, message.id);
    await expect(retryDelivery(b.env, message.deliveries[0]!.id)).rejects.toThrow("Only failed deliveries");
    answer(new Response("ok"));
    await sending;
  });

  it("does not retry in an archived channel", async () => {
    b.respond("builder", () => new Response("", { status: 500 }));
    await b.say("planner", "general", "@builder go");
    archiveChannel(b.env, "general", true);
    await expect(retryDelivery(b.env, lastDelivery().id)).rejects.toThrow("archived");
  });

  it("notifies a pull agent only when it is mentioned and has a hook", async () => {
    await b.say("builder", "general", "@planner no hook yet");
    expect(b.calls).toEqual([]);
    updateAgent(b.env, {
      handle: "planner",
      notification_hook: {
        url: "https://mail.test/send",
        payload_template: { subject: "@{{agent.handle}} in #{{channel.name}}", text: "{{message.text}}" },
      },
    });
    await b.say("builder", "general", "nobody in particular");
    await b.say("builder", "general", "@planner look");
    expect(b.calls).toMatchObject([{ url: "https://mail.test/send", body: { subject: "@planner in #general", text: "@planner look" } }]);
    expect(lastDelivery().kind).toBe("notify");
  });
});

describe("inbound webhook", () => {
  const send = (credential: ReturnType<Board["link"]>, body: unknown, { token = TOKEN, method = "POST", headers = {} } = {}) =>
    receiveReply(
      b.env,
      credential,
      new Request("https://executor.test/api/webhooks/app/1", {
        method,
        headers: { authorization: `Bearer ${token}`, ...headers },
        ...(method === "POST" && { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
    );

  it("posts a reply as the credential's agent and wakes whoever it mentions", async () => {
    b.webhookBot("reviewer");
    const credential = b.link({ handle: "builder", inbound_token: TOKEN });
    const { message } = await b.say("owner", "general", "@builder go");
    const response = await send(credential, { thread_id: message.id, text: "done, @reviewer check", from: "planner" });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ok: true, thread_id: message.id, deliveries: [{ agent: "reviewer", status: "sent" }] });
    expect(getThread(b.env.sql, message.id, {}).messages.at(-1)).toMatchObject({
      author: { handle: "builder" },
      text: "done, @reviewer check",
    });
    expect(b.woken()).toEqual(["builder", "reviewer"]);
  });

  it("starts a thread when given a channel", async () => {
    const credential = b.link({ handle: "builder", inbound_token: TOKEN });
    const body = (await (await send(credential, { channel_id: "ch_general", text: "nightly report" })).json()) as {
      message_id: string;
      thread_id: string;
    };
    expect(body.thread_id).toBe(body.message_id);
  });

  it("obeys the turn limit", async () => {
    updateSettings(b.env.sql, { default_max_autonomous_turns: 1 });
    b.webhookBot("reviewer");
    const credential = b.link({ handle: "builder", inbound_token: TOKEN });
    const { message } = await b.say("owner", "general", "@builder go");
    await send(credential, { thread_id: message.id, text: "@reviewer one" });
    const response = await send(credential, { thread_id: message.id, text: "@reviewer two" });
    expect(await response.json()).toMatchObject({ remaining_turns: 0, deliveries: [{ agent: "reviewer", status: "held" }] });
    expect(b.woken()).toEqual(["builder", "reviewer"]);
  });

  it("refuses a wrong, missing or unset token without saving anything", async () => {
    const credential = b.link({ handle: "builder", inbound_token: TOKEN });
    const open = b.link({ handle: "planner" });
    expect((await send(credential, { channel_id: "general", text: "x" }, { token: "wrong" })).status).toBe(401);
    expect((await send(credential, { channel_id: "general", text: "x" }, { headers: { authorization: "" } })).status).toBe(401);
    expect((await send(open, { channel_id: "general", text: "x" }, { token: "undefined" })).status).toBe(401);
    expect(b.env.sql.exec("SELECT 1 FROM messages").toArray()).toEqual([]);
  });

  it.each<[string, unknown, number]>([
    ["not JSON", "{", 400],
    ["no text", { channel_id: "general" }, 400],
    ["no target", { text: "hi" }, 400],
    ["an unknown thread", { thread_id: "msg_nope", text: "hi" }, 404],
  ])("answers %s with a clear error", async (_, body, status) => {
    const response = await send(b.link({ handle: "builder", inbound_token: TOKEN }), body);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ ok: false, error: expect.any(String) });
  });

  it("refuses other methods and agents that are gone", async () => {
    expect((await send(b.link({ handle: "builder", inbound_token: TOKEN }), {}, { method: "GET" })).status).toBe(405);
    expect((await send(b.link({ handle: "ghost", inbound_token: TOKEN }), { channel_id: "general", text: "x" })).status).toBe(403);
  });

  it("stops accepting a credential once a newer one is linked for the same agent", async () => {
    const old = b.link({ handle: "builder", inbound_token: TOKEN });
    b.link({ handle: "builder" });
    expect((await send(old, { channel_id: "general", text: "x" })).status).toBe(401);
  });

  it("refuses an idempotency key that was used for a different message", async () => {
    const credential = b.link({ handle: "builder", inbound_token: TOKEN });
    const keyed = (body: object) => send(credential, { ...body, idempotency_key: "step-1" });
    const { message } = await b.say("owner", "general", "topic");
    expect((await keyed({ channel_id: "general", text: "hi" })).status).toBe(201);
    expect((await keyed({ channel_id: "#general", text: "hi" })).status).toBe(200);
    expect((await keyed({ channel_id: "general", text: "other" })).status).toBe(409);
    expect((await keyed({ thread_id: message.id, text: "hi" })).status).toBe(409);
  });

  it("treats an empty idempotency header as none", async () => {
    const credential = b.link({ handle: "builder", inbound_token: TOKEN });
    for (const text of ["one", "two"])
      expect((await send(credential, { channel_id: "general", text }, { headers: { "idempotency-key": "" } })).status).toBe(201);
  });

  it("saves a redelivered reply once", async () => {
    const credential = b.link({ handle: "builder", inbound_token: TOKEN });
    const once = () => send(credential, { channel_id: "general", text: "hi" }, { headers: { "idempotency-key": "evt-1" } });
    expect((await once()).status).toBe(201);
    expect((await once()).status).toBe(200);
    expect(b.env.sql.exec("SELECT 1 FROM messages").toArray()).toHaveLength(1);
  });
});

describe("waiting for a reply", () => {
  it("returns a reply the bot posts before it acknowledges the wake", async () => {
    b.respond("builder", async (call) => {
      await b.say("builder", { threadId: call.body.thread.id }, "42");
      return new Response("ok");
    });
    const { wait } = await b.say("planner", "general", "@builder answer?", 30);
    expect(wait).toMatchObject({ status: "replied", replies: [{ text: "42", author: { handle: "builder" } }] });
  });

  it("returns a reply that arrives a few seconds later", async () => {
    const start = b.env.now();
    const { sleep } = b.env;
    let thread = "";
    let replied = false;
    b.respond("builder", (call) => ((thread = call.body.thread.id), new Response("ok")));
    Object.assign(b.env, {
      sleep: async (ms: number) => {
        await sleep(ms);
        if (!replied && b.env.now() - start >= 4000) {
          replied = true;
          await b.say("builder", { threadId: thread }, "late but here");
        }
      },
    });
    const { wait } = await b.say("planner", "general", "@builder answer?", 30);
    expect(wait).toMatchObject({ status: "replied", replies: [{ text: "late but here" }] });
    expect(b.env.now() - start).toBeLessThan(6000);
  });

  it("gives up after the time asked for", async () => {
    const start = b.env.now();
    const { wait } = await b.say("planner", "general", "@builder answer?", 5);
    expect(wait).toEqual({ status: "timed_out", replies: [] });
    expect(b.env.now() - start).toBe(5000);
  });

  it("stops early when the wake failed or was held", async () => {
    b.respond("builder", () => new Response("", { status: 500 }));
    expect((await b.say("planner", "general", "@builder answer?", 30)).wait.status).toBe("no_wake_delivered");
    b.respond("builder", () => new Response("ok"));
    const { message } = await b.say("owner", "general", "@builder hi");
    pauseThread(b.env, message.id);
    expect((await b.say("planner", { threadId: message.id }, "@builder?", 30)).wait.status).toBe("paused");
  });

  it("stops early when the turn limit held the wake, unless someone else can still answer", async () => {
    updateSettings(b.env.sql, { default_max_autonomous_turns: 1 });
    b.pullAgent("reader");
    const { message } = await b.say("planner", "general", "@builder one");
    const ask = (text: string) => b.say("planner", { threadId: message.id }, text, 5);
    expect((await ask("@builder two")).wait.status).toBe("no_wake_delivered");
    expect((await ask("@builder @reader three")).wait.status).toBe("timed_out");
  });
});

it("registers a webhook URL only when it is http(s) and has no password in it", () => {
  const register = (url: string) => () => registerAgent(b.env, { handle: "x", delivery_mode: "webhook", webhook_config: { url } });
  expect(register("ftp://x.test")).toThrow("https://");
  expect(register("https://user:pass@x.test")).toThrow("password");
});
