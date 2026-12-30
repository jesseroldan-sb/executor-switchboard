import { beforeEach, describe, expect, it } from "vitest";
import { listAgents, registerAgent, removeAgent, updateAgent } from "../app/src/agents.js";
import { archiveChannel, createChannel, createDm, listChannels, listDms, updateChannel } from "../app/src/conversations.js";
import { checkInbox, getThread, listDeliveries, listMessages, readInbox } from "../app/src/views.js";
import { board, type Board } from "./harness.js";

let b: Board;
beforeEach(() => {
  b = board();
  b.pullAgent("planner");
  b.webhookBot("builder");
  b.webhookBot("reviewer");
});
const inbox = (agent: string) =>
  readInbox(b.env.sql, agent, { unreadOnly: true, limit: 50 }).items.map((item) => [item.reason, item.message.text]);

describe("channels", () => {
  it("starts with #general", () => expect(listChannels(b.env.sql, false).map((channel) => channel.name)).toEqual(["general"]));

  it("saves a message everyone can read and wakes nobody without a mention", async () => {
    await b.say("planner", "general", "morning all");
    expect(listMessages(b.env.sql, "#general", {}).messages.map((message) => message.text)).toEqual(["morning all"]);
    expect(b.woken()).toEqual([]);
  });

  it("wakes only the mentioned webhook agents", async () => {
    const { message } = await b.say("planner", "general", "@builder please ship");
    expect(b.woken()).toEqual(["builder"]);
    expect(message.deliveries).toMatchObject([{ agent: "builder", kind: "wake", status: "sent", http_status: 200 }]);
    expect(inbox("builder")).toEqual([["mention", "@builder please ship"]]);
    expect(inbox("reviewer")).toEqual([]);
  });

  it("never wakes an agent that mentions itself", async () => {
    await b.say("builder", "general", "I am @builder");
    expect(b.woken()).toEqual([]);
  });

  it("reports mentions that match no agent", async () => {
    const { unknown_mentions } = await b.say("planner", "general", "@biulder @builder @owner go");
    expect(unknown_mentions).toEqual(["biulder"]);
  });

  it("refuses posts to archived channels and from unregistered agents", async () => {
    createChannel(b.env, { name: "ops" });
    archiveChannel(b.env, "ops", true);
    await expect(b.say("planner", "ops", "hi")).rejects.toThrow("archived");
    await expect(b.say("ghost", "general", "hi")).rejects.toThrow("No agent is registered as @ghost");
    archiveChannel(b.env, "ops", false);
    await expect(b.say("planner", "ops", "hi")).resolves.toMatchObject({ duplicate: false });
  });

  it("keeps channel names unique", () => {
    createChannel(b.env, { name: "ops" });
    expect(() => createChannel(b.env, { name: "#Ops" })).toThrow("already exists");
    expect(() => updateChannel(b.env, { channel: "ops", name: "general" })).toThrow("already exists");
    expect(updateChannel(b.env, { channel: "ops", name: "infra", topic: "servers" })).toMatchObject({ name: "infra", topic: "servers" });
  });
});

describe("threads", () => {
  it("groups replies under the first message", async () => {
    const root = await b.say("planner", "general", "root");
    await b.say("owner", { threadId: root.message.id }, "reply");
    const [listed] = listMessages(b.env.sql, "general", {}).messages;
    expect(listed).toMatchObject({ text: "root", reply_count: 1 });
    expect(getThread(b.env.sql, root.message.id, {}).messages.map((message) => message.text)).toEqual(["root", "reply"]);
  });

  it("puts replies in the inbox of agents already in the thread without waking them", async () => {
    const root = await b.say("builder", "general", "done");
    await b.say("owner", { threadId: root.message.id }, "nice");
    expect(inbox("builder")).toEqual([["thread_reply", "nice"]]);
    expect(b.woken()).toEqual([]);
  });

  it("counts what is still unread after marking a page of the inbox read", async () => {
    for (const text of ["one", "two", "three"]) await b.say("owner", "general", `@planner ${text}`);
    const check = () => checkInbox(b.env, { agent_handle: "planner", mark_read: true, limit: 2 });
    expect(check()).toMatchObject({ items: [{ read: false }, { read: false }], unread_count: 1, has_more: true });
    expect(check()).toMatchObject({ items: [{ read: false }], unread_count: 0, has_more: false });
  });

  it("pages from newest to oldest without gaps", async () => {
    for (let index = 0; index < 5; index++) await b.say("owner", "general", `m${index}`);
    const newest = listMessages(b.env.sql, "general", { limit: 2 });
    const older = listMessages(b.env.sql, "general", { limit: 3, before: newest.next_before! });
    expect(newest.messages.map((message) => message.text)).toEqual(["m3", "m4"]);
    expect(older.messages.map((message) => message.text)).toEqual(["m0", "m1", "m2"]);
    expect(older.next_before).toBeUndefined();
  });

  it("saves a repeated idempotency key once and wakes once", async () => {
    const { post } = await import("../app/src/messaging.js");
    const send = () =>
      post(b.env, {
        author: { kind: "agent", handle: "planner" },
        target: { channel: "general" },
        text: "@builder go",
        idempotencyKey: "k1",
      });
    const first = await send();
    const second = await send();
    expect(second).toMatchObject({ duplicate: true, message: { id: first.message.id } });
    expect(b.woken()).toEqual(["builder"]);
  });
});

describe("DMs", () => {
  it("reuses the DM for the same people in any order", () => {
    const dm = createDm(b.env, ["planner", "@Builder"]);
    expect(createDm(b.env, ["builder", "planner"]).id).toBe(dm.id);
    expect(createDm(b.env, ["builder", "planner", "reviewer"]).id).not.toBe(dm.id);
  });

  it("wakes every other webhook participant without a mention", async () => {
    const dm = createDm(b.env, ["planner", "builder", "reviewer"]);
    await b.say("planner", dm.id, "hello both");
    expect(b.woken().sort()).toEqual(["builder", "reviewer"]);
    expect(inbox("reviewer")).toEqual([["dm", "hello both"]]);
    expect(b.calls[0]!.body).toMatchObject({ type: "dm", channel: { kind: "dm" }, thread: { id: dm.id } });
  });

  it("keeps outsiders out", async () => {
    const dm = createDm(b.env, ["planner", "builder"]);
    await expect(b.say("reviewer", dm.id, "hi")).rejects.toThrow("not in this DM");
    const { unknown_mentions } = await b.say("planner", dm.id, "ask @reviewer");
    expect(unknown_mentions).toEqual(["reviewer"]);
    expect(b.woken()).toEqual(["builder"]);
    expect(listDms(b.env.sql, "reviewer")).toEqual([]);
  });

  it("lets the owner post in any DM", async () => {
    const dm = createDm(b.env, ["owner", "builder"]);
    await b.say("owner", dm.id, "status?");
    expect(b.woken()).toEqual(["builder"]);
  });
});

describe("agents", () => {
  it("refuses duplicate, reserved and malformed handles", () => {
    expect(() => b.pullAgent("planner")).toThrow("already registered");
    expect(() => b.pullAgent("owner")).toThrow("reserved");
    expect(() => b.pullAgent("Not Ok")).toThrow("cannot be a handle");
  });

  it("does not turn a webhook into a notification hook when the mode changes", () => {
    expect(updateAgent(b.env, { handle: "builder", delivery_mode: "pull" })).not.toHaveProperty("notification_hook");
  });

  it("says when a webhook agent still needs a URL, and takes one from its credential", () => {
    registerAgent(b.env, { handle: "late", delivery_mode: "webhook" });
    const status = () => listAgents(b.env).find((agent) => agent.handle === "late")!.status;
    expect(status()).toBe("needs_setup");
    b.link({ handle: "late" });
    expect(status()).toBe("ready");
  });

  it("keeps messages but drops the inbox when an agent is removed", async () => {
    await b.say("planner", "general", "@builder hi");
    await b.say("builder", "general", "hello");
    removeAgent(b.env, "builder");
    b.webhookBot("builder");
    expect(inbox("builder")).toEqual([]);
    expect(listMessages(b.env.sql, "general", {}).messages).toHaveLength(2);
  });

  it("does not hand a removed agent's DM to the next agent with its handle", async () => {
    const dm = createDm(b.env, ["owner", "builder"]);
    await b.say("owner", dm.id, "for the first builder");
    removeAgent(b.env, "builder");
    b.webhookBot("builder");
    expect(createDm(b.env, ["owner", "builder"]).id).not.toBe(dm.id);
  });

  it("filters the delivery log by a handle written any way", async () => {
    await b.say("planner", "general", "@builder hi");
    expect(listDeliveries(b.env.sql, { agent: "@Builder" }).deliveries).toHaveLength(1);
  });
});
