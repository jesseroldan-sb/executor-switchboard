import { beforeEach, describe, expect, it } from "vitest";
import { removeAgent } from "../app/src/agents.js";
import { archiveChannel, createChannel, createDm, updateChannel } from "../app/src/conversations.js";
import { addTurns, pauseThread, post, resumeThread, setThreadLimit } from "../app/src/messaging.js";
import { updateSettings } from "../app/src/settings.js";
import { decideWake, resolveLimit, type GuardState } from "../app/src/turns.js";
import { getThread } from "../app/src/views.js";
import { board, type Board } from "./harness.js";

let b: Board;
beforeEach(() => {
  b = board();
  b.webhookBot("ping");
  b.webhookBot("pong");
});
const globalLimit = (limit: number | null) => updateSettings(b.env.sql, { default_max_autonomous_turns: limit });
const state = (id: string) => getThread(b.env.sql, id, {}).thread;
const statuses = (id: string) =>
  getThread(b.env.sql, id, {}).messages.flatMap((message) => message.deliveries.map((delivery) => delivery.held_reason ?? delivery.status));

const kickOff = async () => (await b.say("owner", "general", "@ping start")).message.id;
/** Two bots that answer each other for as long as something wakes them. */
const rally = async (threadId: string, rounds: number) => {
  let speaker = "ping";
  for (let round = 0; round < rounds; round++) {
    const other = speaker === "ping" ? "pong" : "ping";
    const before = b.calls.length;
    await b.say(speaker, { threadId }, `@${other} round ${round}`);
    if (b.calls.length === before) return round;
    speaker = other;
  }
  return rounds;
};

describe("limits", () => {
  it.each([
    [
      { thread: 3, channel: 5, global: 9 },
      { limit: { kind: "limited", max: 3 }, source: "thread" },
    ],
    [
      { thread: null, channel: 5, global: 9 },
      { limit: { kind: "limited", max: 5 }, source: "channel" },
    ],
    [
      { thread: null, channel: null, global: 9 },
      { limit: { kind: "limited", max: 9 }, source: "global" },
    ],
    [
      { thread: 0, channel: 5, global: 9 },
      { limit: { kind: "unlimited" }, source: "thread" },
    ],
    [
      { thread: null, channel: null, global: 0 },
      { limit: { kind: "unlimited" }, source: "global" },
    ],
  ])("%j resolves to %j", (stored, expected) => expect(resolveLimit(stored)).toEqual(expected));

  it("pauses even the owner, and otherwise never stops the owner", () => {
    const guard: GuardState = { paused: false, turnsUsed: 5, bonusTurns: 0, limit: { kind: "limited", max: 5 }, source: "global" };
    expect(decideWake(guard, "agent")).toEqual({ allow: false, reason: "turn_limit" });
    expect(decideWake(guard, "owner")).toEqual({ allow: true });
    expect(decideWake({ ...guard, paused: true }, "owner")).toEqual({ allow: false, reason: "paused" });
  });

  it("stops two bots at the global limit and still saves the last message", async () => {
    globalLimit(4);
    const thread = await kickOff();
    expect(await rally(thread, 50)).toBe(4);
    expect(state(thread)).toMatchObject({ turns_used: 4, remaining_turns: 0, held_wakes: 1 });
    expect(getThread(b.env.sql, thread, {}).messages.at(-1)!.text).toBe("@pong round 4");
  });

  it.each([0, null])("treats %s as unlimited", async (limit) => {
    globalLimit(limit);
    const thread = await kickOff();
    expect(await rally(thread, 60)).toBe(60);
    expect(state(thread)).toMatchObject({ limit: { unlimited: true } });
    expect(state(thread)).not.toHaveProperty("remaining_turns");
  });

  it("lets a channel override the default, and a thread override the channel", async () => {
    globalLimit(10);
    updateChannel(b.env, { channel: "general", max_autonomous_turns: 2 });
    expect(await rally(await kickOff(), 50)).toBe(2);
    const thread = await kickOff();
    await setThreadLimit(b.env, thread, 5);
    expect(await rally(thread, 50)).toBe(5);
    await setThreadLimit(b.env, thread, "inherit");
    expect(state(thread)).toMatchObject({ limit: { max: 2 }, limit_source: "channel" });
    updateChannel(b.env, { channel: "general", max_autonomous_turns: "inherit" });
    expect(state(thread)).toMatchObject({ limit: { max: 10 }, limit_source: "global" });
  });

  it("does not charge messages that wake nobody", async () => {
    const thread = await kickOff();
    await b.say("ping", { threadId: thread }, "thinking out loud");
    expect(state(thread).turns_used).toBe(0);
  });

  it("starts the count over when the owner posts", async () => {
    globalLimit(2);
    const thread = await kickOff();
    await rally(thread, 50);
    await b.say("owner", { threadId: thread }, "carry on, @ping");
    expect(state(thread)).toMatchObject({ turns_used: 0, bonus_turns: 0 });
    expect(await rally(thread, 50)).toBe(2);
  });

  it("covers DMs, where every message wakes the other bot", async () => {
    globalLimit(3);
    const dm = createDm(b.env, ["ping", "pong"]).id;
    for (let turn = 0; turn < 6; turn++) await b.say(turn % 2 ? "pong" : "ping", dm, "again");
    expect(b.calls).toHaveLength(3);
  });

  it("cannot be dodged by opening new threads instead of replying", async () => {
    globalLimit(3);
    await kickOff();
    for (let turn = 0; turn < 10; turn++) await b.say(turn % 2 ? "pong" : "ping", "general", `@${turn % 2 ? "ping" : "pong"} new thread`);
    expect(b.calls).toHaveLength(1 + 3);
  });

  it("cannot be dodged by carrying on in a channel with a looser limit", async () => {
    updateChannel(b.env, { channel: "general", max_autonomous_turns: 2 });
    createChannel(b.env, { name: "open", max_autonomous_turns: 0 });
    const thread = await kickOff();
    await rally(thread, 50);
    const before = b.calls.length;
    const { message } = await b.say("ping", "open", "@pong over here");
    expect(b.calls).toHaveLength(before);
    expect(state(message.id)).toMatchObject({ limit: { max: 2 }, remaining_turns: 0 });
  });

  it("applies a channel's own limit to an exchange that arrives from a looser one", async () => {
    globalLimit(0);
    createChannel(b.env, { name: "tight", max_autonomous_turns: 2 });
    await kickOff();
    const { message } = await b.say("ping", "tight", "@pong over here");
    expect(state(message.id)).toMatchObject({ limit: { max: 2 }, limit_source: "channel" });
  });

  it("keeps a strict channel's limit however many new threads the exchange moves through", async () => {
    globalLimit(0);
    createChannel(b.env, { name: "tight", max_autonomous_turns: 1 });
    createChannel(b.env, { name: "open", max_autonomous_turns: 0 });
    const thread = await kickOff();
    await b.say("ping", "tight", "@pong one");
    const before = b.calls.length;
    const { message } = await b.say("pong", "general", "@ping two");
    expect(b.calls).toHaveLength(before);
    expect(state(message.id)).toMatchObject({ limit: { max: 1 }, remaining_turns: 0 });
    expect(state(thread)).toMatchObject({ limit: { unlimited: true } });

    updateChannel(b.env, { channel: "tight", max_autonomous_turns: 3 });
    const third = (await b.say("pong", "open", "@ping three")).message.id;
    const fourth = (await b.say("ping", "general", "@pong four")).message.id;
    expect(b.calls).toHaveLength(before + 2);
    expect([state(third), state(fourth)]).toMatchObject([{ limit: { max: 3 } }, { limit: { max: 3 }, remaining_turns: 0 }]);
  });

  it("leaves DMs and existing threads to their own limit and pause", async () => {
    globalLimit(1);
    const old = await kickOff();
    const dm = createDm(b.env, ["ping", "pong"]).id;
    const thread = await kickOff();
    pauseThread(b.env, thread);
    const before = b.calls.length;
    await b.say("ping", dm, "carry on here");
    await b.say("ping", { threadId: old }, "@pong or here");
    expect(b.calls).toHaveLength(before + 2);
    expect(state(thread)).toMatchObject({ turns_used: 0, held_wakes: 0 });
    await b.say("pong", dm, "again");
    expect(b.calls).toHaveLength(before + 2);
    expect(state(dm)).toMatchObject({ turns_used: 1, held_wakes: 1 });
  });

  it("ties a new thread to the last wake that was sent, not to one still waiting", async () => {
    const thread = await kickOff();
    pauseThread(b.env, thread);
    b.advance(1000);
    await post(b.env, { author: { kind: "owner" }, target: { channel: "general" }, text: "@ping later", deferDelivery: true });
    const before = b.calls.length;
    const { message } = await b.say("ping", "general", "@pong new thread");
    expect(b.calls).toHaveLength(before);
    expect(state(message.id).paused).toBe(true);
  });

  it("does not wake a new agent with a deferred post meant for a removed one", async () => {
    const { message } = await post(b.env, {
      author: { kind: "owner" },
      target: { channel: "general" },
      text: "@ping later",
      deferDelivery: true,
    });
    removeAgent(b.env, "ping");
    pauseThread(b.env, message.id);
    b.webhookBot("ping");
    expect(await resumeThread(b.env, message.id)).toMatchObject({ released_wakes: 0 });
    expect(b.calls).toHaveLength(0);
  });

  it("drops wakes held for lack of turns once the owner steps in", async () => {
    globalLimit(1);
    const thread = await kickOff();
    await rally(thread, 50);
    await b.say("owner", { threadId: thread }, "new direction, @ping");
    expect(state(thread)).toMatchObject({ held_wakes: 0, remaining_turns: 1 });
    const before = b.calls.length;
    await addTurns(b.env, thread, 1);
    expect(b.calls).toHaveLength(before);
  });

  it("gives a thread its own count when its author was not just woken", async () => {
    globalLimit(1);
    b.pullAgent("planner");
    await b.say("planner", "general", "@ping one");
    await b.say("planner", "general", "@ping two");
    expect(b.calls).toHaveLength(2);
  });
});

describe("live controls", () => {
  it("adds turns, sends the held wake, and stops again after N", async () => {
    globalLimit(2);
    const thread = await kickOff();
    await rally(thread, 50);
    const before = b.calls.length;
    expect(await addTurns(b.env, thread, 3)).toMatchObject({
      released_wakes: 1,
      thread: { bonus_turns: 3, turns_used: 3, remaining_turns: 2 },
    });
    expect(b.calls.slice(before).map((call) => call.body.message.text)).toEqual(["@pong round 2"]);
    expect(await rally(thread, 50)).toBe(2);
  });

  it("pauses at once for everyone and resumes with only the newest wake per agent", async () => {
    const thread = await kickOff();
    pauseThread(b.env, thread);
    const before = b.calls.length;
    await b.say("ping", { threadId: thread }, "@pong first");
    await b.say("ping", { threadId: thread }, "@pong second");
    await b.say("owner", { threadId: thread }, "@ping hold on");
    expect(b.calls).toHaveLength(before);
    expect(state(thread)).toMatchObject({ paused: true, held_wakes: 2 });

    expect(await resumeThread(b.env, thread)).toMatchObject({ released_wakes: 2, thread: { paused: false, held_wakes: 0 } });
    expect(b.calls.slice(before).map((call) => call.body.message.text)).toEqual(["@pong second", "@ping hold on"]);
    expect(statuses(thread)).toEqual(["sent", "superseded", "sent", "sent"]);
  });

  it("keeps wakes held on resume when no turns are left", async () => {
    globalLimit(1);
    const thread = await kickOff();
    await rally(thread, 50);
    pauseThread(b.env, thread);
    expect(await resumeThread(b.env, thread)).toMatchObject({ released_wakes: 0, thread: { held_wakes: 1 } });
    expect(statuses(thread).at(-1)).toBe("turn_limit");
  });

  it("adding turns to a paused thread sends nothing until it is resumed", async () => {
    globalLimit(1);
    const thread = await kickOff();
    await rally(thread, 50);
    pauseThread(b.env, thread);
    const before = b.calls.length;
    await addTurns(b.env, thread, 5);
    expect(b.calls).toHaveLength(before);
    await resumeThread(b.env, thread);
    expect(b.calls).toHaveLength(before + 1);
  });

  it("a pause also stops threads the same exchange opened", async () => {
    const thread = await kickOff();
    pauseThread(b.env, thread);
    const before = b.calls.length;
    await b.say("ping", "general", "@pong over here instead");
    expect(b.calls).toHaveLength(before);
    expect(state(thread).held_wakes).toBe(1);
  });

  it("a pause holds a deferred post whose sender went away, and resuming sends it", async () => {
    const { message } = await post(b.env, {
      author: { kind: "owner" },
      target: { channel: "general" },
      text: "@ping go",
      deferDelivery: true,
    });
    pauseThread(b.env, message.id);
    expect(state(message.id).held_wakes).toBe(1);
    await resumeThread(b.env, message.id);
    expect(b.woken()).toEqual(["ping"]);
  });

  it("drops held wakes when a channel is archived, and keeps its threads quiet", async () => {
    createChannel(b.env, { name: "ops" });
    const { message } = await b.say("owner", "ops", "@ping start");
    pauseThread(b.env, message.id);
    await b.say("ping", { threadId: message.id }, "@pong next");
    const elsewhere = (await b.say("ping", "general", "@pong also here")).message.id;
    archiveChannel(b.env, "ops", true);
    await expect(resumeThread(b.env, message.id)).rejects.toThrow("archived");
    await expect(addTurns(b.env, message.id, 1)).rejects.toThrow("archived");
    const before = b.calls.length;
    expect(await resumeThread(b.env, elsewhere)).toMatchObject({ released_wakes: 1, thread: { held_wakes: 0 } });
    archiveChannel(b.env, "ops", false);
    expect(state(message.id)).toMatchObject({ paused: false, held_wakes: 0 });
    expect(b.calls.slice(before).map((call) => call.body.message.text)).toEqual(["@pong also here"]);
  });

  it("forgets a deferred post that a newer message overtook, or whose channel was archived", async () => {
    const defer = async (channel: string) =>
      (await post(b.env, { author: { kind: "owner" }, target: { channel }, text: "@ping later", deferDelivery: true })).message.id;
    const thread = await defer("general");
    await b.say("owner", { threadId: thread }, "@ping now");
    pauseThread(b.env, thread);
    expect(state(thread).held_wakes).toBe(0);
    createChannel(b.env, { name: "ops" });
    const archived = await defer("ops");
    archiveChannel(b.env, "ops", true);
    pauseThread(b.env, archived);
    expect(state(archived).held_wakes).toBe(0);
  });

  it("does not count wakes that a stricter sibling thread is holding", async () => {
    createChannel(b.env, { name: "tight", max_autonomous_turns: 1 });
    const thread = await kickOff();
    const sibling = (await b.say("ping", "tight", "@pong one")).message.id;
    await b.say("ping", { threadId: sibling }, "@pong two");
    expect(state(sibling)).toMatchObject({ remaining_turns: 0, held_wakes: 1 });
    expect(state(thread)).toMatchObject({ remaining_turns: 19, held_wakes: 0 });
  });

  it("does not send an old held wake after a newer message got through", async () => {
    globalLimit(1);
    const thread = await kickOff();
    await b.say("ping", { threadId: thread }, "@pong one");
    await b.say("ping", { threadId: thread }, "@pong held");
    globalLimit(5);
    await b.say("ping", { threadId: thread }, "@pong through");
    const before = b.calls.length;
    await addTurns(b.env, thread, 1);
    expect(b.calls).toHaveLength(before);
  });
});
