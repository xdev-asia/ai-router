import { serve } from "@hono/node-server";
import { join } from "node:path";
import { AiRouter } from "./ai-router.ts";
import { loadConfig } from "./config.ts";
import { open } from "./crypto.ts";
import { Store } from "./db.ts";
import { Queue } from "./queue.ts";
import { createApp, loadSettings } from "./server.ts";
import { WorkflowRunner, Workflows } from "./workflows.ts";

const config = loadConfig();
const store = new Store(join(config.dataDir, "clip-studio.db"));
const ai = new AiRouter({ baseUrl: config.aiRouterUrl, token: config.aiRouterToken });
loadSettings(store, config, ai);
const log = (m: string) => console.log(new Date().toISOString(), m);
const workflows = new Workflows(store);
let kick = () => {};
const runner = new WorkflowRunner({
  store,
  workflows,
  chat: (model, messages, temperature) => ai.chat(model, messages, temperature),
  kick: () => kick(),
  log,
  publicBaseUrl: () => config.publicBaseUrl,
  open: config.channelsKey ? (sealed) => open<{ v: string }>(config.channelsKey!, sealed).v : undefined,
});
const queue = new Queue({ store, ai, dataDir: config.dataDir, subtitleFont: config.subtitleFont, fontsDir: config.fontsDir, channelsKey: config.channelsKey, publicBaseUrl: config.publicBaseUrl, log, workflows: runner });
kick = () => void queue.tick();
const app = createApp({ store, ai, config, kick, applySettings: (s) => queue.setPublicBaseUrl(s.publicBaseUrl), workflows, runner });

queue.start();
serve({ fetch: app.fetch, port: config.port }, (i) => log(`clip-studio on http://localhost:${i.port}, ai-router ${config.aiRouterUrl}`));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (queue.stop(), process.exit(0)));
