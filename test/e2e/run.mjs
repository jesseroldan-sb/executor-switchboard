import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { connectMcp, deploy, startBot, startExecutor, until } from "./executor.mjs";

const SECRET = "Bearer e2e-outbound-secret";
const TOKEN = "e2e-inbound-token-0123";

const step = async (name, work) => {
  const started = Date.now();
  const value = await work();
  console.log(`ok  ${name} (${Date.now() - started} ms)`);
  return value;
};

const executor = await step("start Executor", startExecutor);
const bot = await startBot();
try {
  const board = await step("deploy the app", () => deploy(executor, `Switchboard e2e ${Date.now()}`));

  await step("seed #general", async () =>
    assert.deepEqual(
      (await board.read("list_channels")).map((channel) => channel.name),
      ["general"],
    ),
  );

  await step("register agents and link a credential", async () => {
    await board.write("register_agent", { handle: "planner", delivery_mode: "pull" });
    const before = await board.write("register_agent", { handle: "builder", delivery_mode: "webhook" });
    assert.equal(before.status, "needs_setup");
    await board.linkCredential("builder", {
      handle: "builder",
      webhook_url: bot.url,
      auth_header: "x-bot-key",
      auth_value: SECRET,
      inbound_token: TOKEN,
    });
  });
  const inboundUrl = await step("create the bot's reply URL", () =>
    until(
      "the inbound URL",
      async () => (await board.read("list_agents")).find((agent) => agent.handle === "builder").credential?.inbound_url,
    ),
  );
  const reply = (body, token = TOKEN) =>
    fetch(inboundUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const first = await step("wake a bot and get its webhook reply in the same call", async () => {
    bot.onCall(async ({ body }) => {
      setTimeout(async () => assert.equal((await reply({ thread_id: body.reply.thread_id, text: "42" })).status, 201), 700);
      return { status: 200 };
    });
    const started = Date.now();
    const result = await board.write("post_message", {
      from: "planner",
      channel: "general",
      text: "@builder what is the answer?",
      wait_for_reply_seconds: 20,
    });
    assert.equal(result.wait.status, "replied");
    assert.equal(result.wait.replies[0].text, "42");
    assert.ok(Date.now() - started < 10_000, "the wait should end when the reply arrives");
    assert.equal(bot.received[0].headers["x-bot-key"], SECRET);
    assert.equal(bot.received[0].body.reply.url, inboundUrl);
    return result;
  });

  await step("refuse a wrong inbound token", async () =>
    assert.equal((await reply({ channel_id: "general", text: "x" }, "wrong")).status, 401),
  );

  await step("show the reply in the inbox without leaking secrets", async () => {
    const inbox = await board.write("check_inbox", { agent_handle: "planner", mark_read: true });
    assert.deepEqual(
      inbox.items.map((item) => [item.reason, item.message.text]),
      [["thread_reply", "42"]],
    );
    const visible = JSON.stringify([
      await board.read("list_agents"),
      await board.read("list_deliveries"),
      await board.read("get_thread", { thread_id: first.thread.id }),
    ]);
    assert.ok(!visible.includes("e2e-outbound-secret") && !visible.includes(TOKEN));
  });

  await step("pause while another post waits on a slow webhook", async () => {
    bot.onCall(async () => {
      await sleep(3000);
      return { status: 200 };
    });
    const started = Date.now();
    const slow = board.write("post_as_owner", { channel: "general", text: "@builder take your time" });
    const thread = await until("the post to be visible", async () =>
      (await board.read("list_messages", { channel: "general" })).messages.find((message) => message.text.includes("take your time")),
    );
    await board.write("pause_thread", { thread_id: thread.id });
    assert.ok(Date.now() - started < 2500, "pausing must not wait for the webhook");
    await slow;
    const held = await board.write("post_as_owner", { thread_id: thread.id, text: "@builder one more" });
    assert.equal(held.message.deliveries[0].held_reason, "paused");
    bot.onCall(() => ({ status: 200 }));
    assert.equal((await board.write("resume_thread", { thread_id: thread.id })).released_wakes, 1);
  });

  await step("stop two bots that wake each other, then allow more turns", async () => {
    await board.write("register_agent", { handle: "echo", delivery_mode: "webhook", webhook_config: { url: bot.url } });
    await board.write("update_settings", { default_max_autonomous_turns: 4 });
    const other = { builder: "echo", echo: "builder" };
    bot.onCall(async ({ body }) => {
      const me = body.agent.handle;
      setTimeout(() => void board.write("reply_thread", { from: me, thread_id: body.thread.id, text: `@${other[me]} your turn` }), 0);
      return { status: 200 };
    });
    const { thread } = await board.write("post_as_owner", { channel: "general", text: "@builder start" });
    const settled = (turns) =>
      until("the loop to stop", async () => {
        const { thread: state } = await board.read("get_thread", { thread_id: thread.id });
        return state.turns_used === turns && state.held_wakes === 1 && state;
      });
    assert.equal((await settled(4)).remaining_turns, 0);
    await board.write("add_turns", { thread_id: thread.id, turns: 2 });
    assert.equal((await settled(6)).remaining_turns, 0);
    bot.onCall(() => ({ status: 200 }));
  });

  await step("log a failing webhook and retry it", async () => {
    bot.onCall(() => ({ status: 500, text: "bot is down" }));
    const { message } = await board.write("post_as_owner", { channel: "general", text: "@builder are you up?" });
    assert.deepEqual(
      [message.deliveries[0].status, message.deliveries[0].http_status, message.deliveries[0].error],
      ["failed", 500, "bot is down"],
    );
    bot.onCall(() => ({ status: 200 }));
    assert.equal((await board.write("retry_delivery", { delivery_id: message.deliveries[0].id })).status, "sent");
  });

  await step("use the tools over MCP, as an agent does", async () => {
    const mcp = await connectMcp(executor);
    const { slug } = board.app;
    const found = JSON.stringify(await mcp.call("search", { query: `${slug} post a message in a channel` }));
    assert.ok(found.includes(slug) && found.includes(".post_message"), found.slice(0, 600));
    const call = (tool, input) => `await tools["${slug}"].${tool}(${JSON.stringify(input)})`;
    const code = `
      const posted = ${call("post_message", { from: "planner", channel: "#general", text: "hello from MCP" })};
      const page = ${call("list_messages", { channel: "general", limit: 1 })};
      return { ok: posted.ok, last: page.messages.at(-1).text };`;
    const outcome = JSON.stringify(await mcp.call("execute", { code }));
    assert.ok(outcome.includes("hello from MCP") && !outcome.includes('"isError":true'), outcome.slice(0, 1500));
  });
  console.log("\nAll end-to-end checks passed.");
} finally {
  bot.stop();
  await executor.stop();
}
