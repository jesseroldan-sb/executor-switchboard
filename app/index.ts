import { defineApp } from "apps";
import { inbound } from "./src/inbound.js";
import { requirements } from "./src/requirements.js";
import { tools } from "./src/tools.js";

export default defineApp(requirements, { tools, webhooks: { inbound } });
