import { defineApp, router } from "apps";
import { agentTools } from "./src/agent-tools.js";
import { inbound } from "./src/inbound.js";
import { requirements } from "./src/requirements.js";
import { about, tools } from "./src/tools.js";

export default defineApp(requirements, async ({ app }) => ({
  tools: router({ ...tools, agents: agentTools(app.accounts.identities) }, about),
  webhooks: { inbound },
}));
