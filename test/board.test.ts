import { expect, it } from "vitest";
import { getBoard } from "../app/src/board.js";
import { createDm } from "../app/src/conversations.js";
import { board } from "./harness.js";

it("returns what each page needs in one read", async () => {
  const b = board();
  b.webhookBot("builder");
  const { message } = await b.say("owner", "general", "@builder hi");
  const dm = createDm(b.env, ["owner", "builder"]);

  const channel = getBoard(b.env, { channel: { id: "ch_general" }, thread: { id: message.id } });
  expect(channel.feed).toMatchObject({ channel_id: "ch_general", messages: [{ id: message.id }] });
  expect(channel.thread?.thread.id).toBe(message.id);
  expect(channel).not.toHaveProperty("deliveries");

  expect(getBoard(b.env, { thread: { id: dm.id } }).thread?.thread.kind).toBe("dm");
  expect(getBoard(b.env, { deliveries: { status: "sent" } }).deliveries?.deliveries).toHaveLength(1);
});

it("still loads when a link points at something that is gone", () => {
  const { feed, thread, channels } = getBoard(board().env, { channel: { id: "ch_gone" }, thread: { id: "msg_gone" } });
  expect({ feed, thread }).toEqual({ feed: undefined, thread: undefined });
  expect(channels).toHaveLength(1);
});
