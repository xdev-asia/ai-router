import { afterEach, describe, expect, it } from "vitest";
import { AiRouter, type ChatMessage } from "../src/ai-router.ts";
import type { Config } from "../src/config.ts";
import { open } from "../src/crypto.ts";
import { Store } from "../src/db.ts";
import { fill, graphFrom, issuesOf, privateHost, test as check, urlProblem, type GEdge, type GNode, type Graph } from "../src/graph.ts";
import { createApp } from "../src/server.ts";
import { WorkflowRunner, Workflows, nextRun, workflowFrom } from "../src/workflows.ts";
import { fakeServer } from "./fake-server.ts";

const SECRET = "studio-secret-for-tests-only";
const KEY = Buffer.alloc(32, 1);
const auth = { authorization: `Bearer ${SECRET}`, "content-type": "application/json" };
const PLAN = JSON.stringify({ title: "Mẹo ngủ ngon", description: "Ngủ sâu hơn", hashtags: ["ngu", "suckhoe"], scenes: [{ narration: "Thở chậm.", visual: "a bed" }, { narration: "Tắt màn hình.", visual: "a phone" }] });

const n = (id: string, type: GNode["type"], config: Record<string, unknown> = {}, x = 0, y = 0): GNode => ({ id, type, x, y, config });
const chain = (...ids: string[]): GEdge[] => ids.slice(1).map((to, i) => ({ id: `e-${ids[i]}-${to}`, from: ids[i]!, fromPort: "out", to, toPort: "in" }));
const edge = (from: string, to: string, fromPort = "out"): GEdge => ({ id: `e-${from}-${to}`, from, fromPort, to, toPort: "in" });

/** trigger → topic → script → scenes → voice → render, the spine every clip needs. */
function spine(topics: string[] = ["Ngủ ngon"], script: Record<string, unknown> = {}): Graph {
  return {
    nodes: [
      n("trigger", "trigger", { times: [], days: [] }),
      n("topic", "topic", { topics, prompt: "", chat_model: "" }),
      n("script", "script", { chat_model: "openai/gpt-5-mini", language: "vi", duration: 20, mode: "image", instructions: "Giọng vui", ...script }),
      n("scenes", "scenes", { image_model: "zhipu/cogview-3-flash" }),
      n("voice", "voice", { tts_model: "fpt/v5", voice: "banmai" }),
      n("render", "render"),
    ],
    edges: chain("trigger", "topic", "script", "scenes", "voice", "render"),
  };
}

type Chat = (model: string, messages: ChatMessage[], temperature?: number) => Promise<string>;
const defaultChat: Chat = async (_m, messages) => {
  const sys = messages[0]?.content ?? "";
  if (sys.includes("pick topics")) return "Chủ đề AI";
  if (sys.includes("write short vertical videos")) return PLAN;
  if (sys.includes("translate")) return JSON.stringify({ title: "Sleep tips", description: "Sleep deeper", hashtags: ["sleep"], narration: ["Breathe slowly.", "Turn off screens."] });
  return "Caption hay";
};

function setup(o: { chat?: Chat; now?: () => number; http?: { fetch?: typeof fetch; allowPrivate?: boolean } } = {}) {
  const config: Config = { port: 0, dataDir: "/tmp", aiRouterUrl: "http://127.0.0.1:9", aiRouterToken: "t", channelsKey: KEY, secret: SECRET, publicBaseUrl: "https://studio.example", subtitleFont: "DejaVu Sans", fontsDir: null };
  const store = new Store(":memory:");
  const workflows = new Workflows(store);
  let kicks = 0;
  const chats: ChatMessage[][] = [];
  const runner = new WorkflowRunner({
    store,
    workflows,
    chat: async (m, msgs, t) => (chats.push(msgs), (o.chat ?? defaultChat)(m, msgs, t)),
    kick: () => kicks++,
    now: o.now ?? (() => Date.UTC(2026, 11, 1, 0, 0)),
    publicBaseUrl: () => config.publicBaseUrl,
    open: (s) => open<{ v: string }>(KEY, s).v,
    http: o.http,
  });
  const app = createApp({ store, ai: new AiRouter({ baseUrl: config.aiRouterUrl, token: "t" }), config, workflows, runner });
  const call = async (method: string, path: string, body?: unknown): Promise<Response> => app.request(path, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
  const create = async (graph: Graph, extra: Record<string, unknown> = {}) => {
    const r = await call("POST", "/api/workflows", { name: "W", graph, ...extra });
    if (r.status !== 201) throw new Error(await r.text());
    return ((await r.json()) as { workflow: { id: string; issues: unknown[] } }).workflow;
  };
  const tasks = (runId: string) => Object.fromEntries(workflows.tasks(runId).map((t) => [t.node_id, t]));
  store.insertChannel({ id: "ch-yt", kind: "youtube", name: "YT", secret: "x", config: {}, created_at: 1 });
  store.insertChannel({ id: "ch-tt", kind: "tiktok", name: "TT", secret: "x", config: {}, created_at: 2 });
  return { store, workflows, runner, call, create, tasks, chats, kicks: () => kicks };
}

describe("schedule", () => {
  it("finds the next time in the time zone, on the chosen days", () => {
    const s = { times: ["08:00", "20:30"], days: [], tz: "Asia/Ho_Chi_Minh" };
    expect(nextRun(s, Date.UTC(2026, 11, 1, 0, 0))).toBe(Date.UTC(2026, 11, 1, 1, 0));
    expect(nextRun(s, Date.UTC(2026, 11, 1, 13, 30))).toBe(Date.UTC(2026, 11, 2, 1, 0));
    expect(nextRun({ ...s, days: [6] }, Date.UTC(2026, 11, 1, 0, 0))).toBe(Date.UTC(2026, 11, 5, 1, 0));
    expect(nextRun({ times: [], days: [], tz: "UTC" }, 0)).toBeNull();
  });
});

describe("graph", () => {
  it("refuses a graph of the wrong shape", () => {
    const g = spine();
    expect(graphFrom(g)).toMatchObject({ nodes: { length: 6 } });
    expect(graphFrom({ nodes: [] })).toMatch(/^graph:/);
    expect(graphFrom({ ...g, nodes: [...g.nodes, n("topic", "topic")] })).toMatch(/two nodes are called topic/);
    expect(graphFrom({ ...g, nodes: [...g.nodes, n("t2", "trigger")] })).toMatch(/one trigger/);
    expect(graphFrom({ ...g, nodes: [...g.nodes, n("x", "nope" as GNode["type"])] })).toMatch(/type: one of/);
    expect(graphFrom({ ...g, edges: [...g.edges, { ...edge("topic", "render"), id: "dup" }] })).toMatch(/already has a step before it/);
    expect(graphFrom({ ...g, edges: [...g.edges, edge("render", "trigger")] })).toMatch(/fromPort|no input/);
    expect(graphFrom({ ...g, edges: [{ ...edge("render", "script"), toPort: "out" }] })).toMatch(/toPort/);
    expect(graphFrom({ nodes: [n("a", "ai"), n("b", "ai")], edges: [edge("a", "b"), edge("b", "a")] })).toMatch(/loop/);
    expect(graphFrom({ nodes: [n("a", "condition"), n("b", "ai")], edges: [edge("a", "b", "maybe")] })).toMatch(/outputs yes, no/);
  });

  it("lists what stops a graph from running, step by step", () => {
    const ok = graphFrom(spine()) as Graph;
    expect(issuesOf(ok, () => true)).toEqual([]);
    const g = graphFrom({
      nodes: [...spine().nodes, n("post", "post", { channel_id: "gone" }), n("lonely", "ai"), n("s2", "scenes"), n("h", "http", { url: "http://10.0.0.1/x" })],
      edges: [...spine().edges, edge("render", "post"), edge("trigger", "s2"), edge("render", "h")],
    }) as Graph;
    const issues = issuesOf(g, (id) => id === "ch-yt");
    expect(issues).toEqual(
      expect.arrayContaining([
        { node: "post", message: "the channel is gone: pick another" },
        { node: "lonely", message: "not joined to the trigger" },
        { node: "lonely", message: "pick a chat model" },
        { node: "s2", message: "pick an image model" },
        { node: "s2", message: "needs a Script step before it" },
        { node: "h", message: "the URL must start with https://" },
      ]),
    );
    expect(issuesOf({ nodes: [], edges: [] }, () => true)).toEqual([{ node: null, message: "add a trigger: where a run starts" }]);
  });

  it("checks a graph without saving it", async () => {
    const { call, workflows } = setup();
    const g = spine();
    g.nodes.push(n("post", "post", { channel_id: "ch-yt" }));
    expect(await (await call("POST", "/api/workflows/check", { graph: g })).json()).toEqual({ issues: [{ node: "post", message: "not joined to the trigger" }, { node: "post", message: "needs a Render step before it" }] });
    const bad = await call("POST", "/api/workflows/check", { graph: { nodes: [n("a", "ai"), n("a", "ai")], edges: [] } });
    expect(bad.status).toBe(400);
    expect(workflows.list()).toEqual([]);
  });

  it("keeps HTTP steps off this machine and private networks", () => {
    for (const h of ["localhost", "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "studio", "nas.local", "100.100.1.1"]) expect(privateHost(h), h).toBe(true);
    for (const h of ["hooks.slack.com", "8.8.8.8", "2606:4700::1111"]) expect(privateHost(h), h).toBe(false);
    expect(urlProblem("https://user:pw@hooks.example.com")).toMatch(/credentials/);
    expect(urlProblem("https://hooks.example.com/x")).toBeNull();
  });

  it("fills templates and answers conditions", () => {
    const ctx = { topic: "T", language: "vi" as const, plan: { title: "Tít", description: "D", hashtags: ["a", "b"], scenes: [] }, vars: { mood: "vui" } };
    expect(fill("{{title}} {{hashtags}} {{ var.mood }} {{mood}} {{nope}}|{{caption}}", ctx, () => "default")).toBe("Tít #a #b vui vui |default");
    const at = new Date(Date.UTC(2026, 11, 5, 2, 0)); // Saturday, 09:00 in Hanoi
    expect(check({ field: "weekday", op: "eq", value: "6" }, ctx, at, "Asia/Ho_Chi_Minh")).toBe(true);
    expect(check({ field: "hour", op: "lt", value: "10" }, ctx, at, "Asia/Ho_Chi_Minh")).toBe(true);
    expect(check({ field: "title", op: "contains", value: "TÍT" }, ctx, at, "UTC")).toBe(true);
    expect(check({ field: "var", var: "mood", op: "neq", value: "vui" }, ctx, at, "UTC")).toBe(false);
  });
});

describe("workflow runs", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it("goes down the graph: script, render, review, then an AI caption, a post, a delayed post and a webhook", async () => {
    let now = Date.UTC(2026, 11, 1, 0, 0);
    const hook = await fakeServer(() => ({ json: { ok: true } }));
    closers.push(hook.close);
    // The step calls an https URL; the test's fetch sends it to the local fake server.
    const viaFake: typeof fetch = (url, init) => fetch(hook.url + new URL(String(url)).pathname, init);
    const { store, workflows, runner, call, create, tasks, chats } = setup({ now: () => now, http: { allowPrivate: true, fetch: viaFake } });
    const g = spine();
    g.nodes.push(
      n("review", "review"),
      n("caption", "ai", { chat_model: "openai/gpt-5-mini", prompt: "Viết caption cho: {{title}}", var: "caption" }),
      n("yt", "post", { channel_id: "ch-yt", caption: "{{caption}} {{hashtags}}" }),
      n("wait", "delay", { minutes: 30 }),
      n("tt", "post", { channel_id: "ch-tt" }),
      n("hook", "http", { url: "https://hooks.example.com/done", auth: "s3cret-token-value", var: "reply" }),
    );
    g.edges.push(edge("render", "review"), edge("review", "caption"), edge("caption", "yt"), edge("review", "wait"), edge("wait", "tt"), edge("yt", "hook"));
    const w = await create(g);
    expect(w.issues).toEqual([]);

    // The auth is sealed and never shown again; kept when a save leaves it out.
    const shown = (await (await call("GET", `/api/workflows/${w.id}`)).json()) as { workflow: { graph: Graph } };
    expect(JSON.stringify(shown)).not.toContain("s3cret-token-value");
    expect(JSON.stringify(shown)).not.toContain("auth_sealed");
    expect(shown.workflow.graph.nodes.find((x) => x.id === "hook")!.config).toMatchObject({ auth_set: true });
    expect((await call("PUT", `/api/workflows/${w.id}`, { name: "W", graph: shown.workflow.graph })).status).toBe(200);
    expect(workflows.get(w.id)!.graph.nodes.find((x) => x.id === "hook")!.config.auth_sealed).toBeTypeOf("string");

    const started = await call("POST", `/api/workflows/${w.id}/run`, {});
    expect(started.status).toBe(201);
    const { run } = (await started.json()) as { run: { id: string } };
    await runner.tick();
    let t = tasks(run.id);
    expect(t.topic).toMatchObject({ status: "done", note: "Ngủ ngon" });
    expect(t.script).toMatchObject({ status: "done", note: "Mẹo ngủ ngon" });
    expect(t.render).toMatchObject({ status: "waiting" });
    // The topic list of the saved workflow lost the topic it gave.
    expect(workflows.get(w.id)!.graph.nodes.find((x) => x.id === "topic")!.config.topics).toEqual([]);
    // The writer got the step's instructions.
    expect(chats[0]![1]!.content).toContain("Also: Giọng vui");

    // The render is a project that starts at the voice, with the script written.
    const p = store.project(t.render!.project_id!)!;
    expect(p).toMatchObject({ step: "voice", status: "queued", tts_model: "fpt/v5", voice: "banmai", image_model: "zhipu/cogview-3-flash", workflow_id: w.id, instructions: "Giọng vui" });
    expect(p.plan!.scenes.map((s) => s.narration)).toEqual(["Thở chậm.", "Tắt màn hình."]);
    store.updateProject(p.id, { status: "done", step: "done" });
    await runner.tick();
    t = tasks(run.id);
    expect(t.render).toMatchObject({ status: "done", note: "Mẹo ngủ ngon" });
    expect(t.review).toMatchObject({ status: "waiting", project_id: p.id });
    expect(t.caption).toBeUndefined();

    // Approved: the caption is written, both posts wait (one for its delay), the webhook waits for the post.
    expect(await (await call("POST", `/api/projects/${p.id}/approve`)).json()).toEqual({ approved: 1 });
    await runner.tick();
    t = tasks(run.id);
    expect(t.caption).toMatchObject({ status: "done", note: "Caption hay" });
    expect(t.wait).toMatchObject({ status: "waiting", wait_until: now + 30 * 60_000 });
    const yt = store.publication(t.yt!.publication_id!)!;
    expect(yt).toMatchObject({ channel_id: "ch-yt", status: "pending", caption: "Caption hay #ngu #suckhoe" });
    store.updatePublication(yt.id, { status: "done", url: "https://youtu.be/abc" });
    now += 31 * 60_000;
    await runner.tick();
    t = tasks(run.id);
    expect(t.yt).toMatchObject({ status: "done", note: "https://youtu.be/abc" });
    expect(t.hook).toMatchObject({ status: "done", note: "HTTP 200" });
    const sent = hook.seen[0]!;
    expect(sent.path).toBe("/done");
    expect(sent.headers.authorization).toBe("Bearer s3cret-token-value");
    expect(JSON.parse(sent.text)).toMatchObject({ title: "Mẹo ngủ ngon", video_url: `https://studio.example/files/${p.id}.mp4`, post_urls: ["https://youtu.be/abc"], vars: { caption: "Caption hay" } });
    const tt = store.publication(t.tt!.publication_id!)!;
    // The AI caption was on the other branch: this post takes the plan's description and hashtags.
    expect(tt).toMatchObject({ channel_id: "ch-tt", caption: null });
    expect(workflows.run(run.id)!.status).toBe("running");
    store.updatePublication(tt.id, { status: "done", url: "https://tiktok.com/v/1" });
    await runner.tick();
    const end = (await (await call("GET", `/api/runs/${run.id}`)).json()) as { run: { status: string; tasks: { node_id: string; status: string }[] } };
    expect(end.run.status).toBe("done");
    expect(end.run.tasks.every((x) => x.status === "done")).toBe(true);
    expect(JSON.stringify(end)).not.toContain("s3cret");
  });

  it("branches into a translated clip and on a condition; a rejected review stops its branch", async () => {
    const { store, runner, call, create, tasks } = setup();
    const g = spine();
    g.nodes.push(
      n("en", "translate", { language: "en" }),
      n("scenes-en", "scenes", { image_model: "img/en" }),
      n("render-en", "render"),
      n("is-vi", "condition", { field: "language", op: "eq", value: "vi" }),
      n("review", "review"),
      n("post", "post", { channel_id: "ch-yt" }),
    );
    g.edges.push(edge("script", "en"), edge("en", "scenes-en"), edge("scenes-en", "render-en"), edge("render-en", "is-vi"), edge("is-vi", "review", "no"), edge("review", "post"));
    const w = await create(g);
    const { run } = (await (await call("POST", `/api/workflows/${w.id}/run`, { topic: "Giấc ngủ" })).json()) as { run: { id: string } };
    await runner.tick();
    let t = tasks(run.id);
    expect(t.topic).toMatchObject({ note: "Giấc ngủ" });
    expect(t.en).toMatchObject({ status: "done", note: "Sleep tips" });
    const vi = store.project(t.render!.project_id!)!;
    const en = store.project(t["render-en"]!.project_id!)!;
    expect(vi).toMatchObject({ language: "vi", image_model: "zhipu/cogview-3-flash", tts_model: "fpt/v5" });
    // No voice step on this branch: the clip has no voice, the scenes keep their pictures.
    expect(en).toMatchObject({ language: "en", image_model: "img/en", tts_model: "" });
    expect(en.plan!.scenes).toEqual([
      { narration: "Breathe slowly.", visual: "a bed", kind: "image" },
      { narration: "Turn off screens.", visual: "a phone", kind: "image" },
    ]);
    for (const id of [vi.id, en.id]) store.updateProject(id, { status: "done", step: "done" });
    await runner.tick();
    t = tasks(run.id);
    expect(t["is-vi"]).toMatchObject({ status: "done", port: "no" });
    expect(t.review).toMatchObject({ status: "waiting" });
    const rejected = await call("POST", `/api/runs/${run.id}/tasks/${t.review!.id}/reject`);
    expect(rejected.status).toBe(200);
    await runner.tick();
    t = tasks(run.id);
    expect(t.review).toMatchObject({ status: "stopped", note: "rejected" });
    expect(t.post).toBeUndefined();
    expect((await (await call("GET", `/api/runs/${run.id}`)).json()).run.status).toBe("done");
  });

  it("refuses to run with issues; a failed clip fails the run and says so on the workflow", async () => {
    const { store, runner, call, create, tasks } = setup();
    const broken = spine();
    broken.nodes[3]!.config.image_model = "";
    const b = await create(broken);
    expect(b.issues).toEqual([{ node: "scenes", message: "pick an image model" }]);
    const refused = await call("POST", `/api/workflows/${b.id}/run`, {});
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toMatch(/cannot run yet: pick an image model/);

    const w = await create(spine());
    const { run } = (await (await call("POST", `/api/workflows/${w.id}/run`, {})).json()) as { run: { id: string } };
    await runner.tick();
    store.updateProject(tasks(run.id).render!.project_id!, { status: "failed", error: "ffmpeg broke" });
    await runner.tick();
    expect(tasks(run.id).render).toMatchObject({ status: "failed", error: "the clip failed: ffmpeg broke" });
    const detail = (await (await call("GET", `/api/workflows/${w.id}`)).json()) as { workflow: { last_error: string }; runs: { status: string; error: string }[] };
    expect(detail.runs[0]).toMatchObject({ status: "failed", error: "render: the clip failed: ffmpeg broke" });
    expect(detail.workflow.last_error).toMatch(/ffmpeg broke/);
  });

  it("asks the chat model for a topic when the list is empty, not repeating what the workflow made", async () => {
    const { store, runner, call, create, tasks, chats } = setup();
    const g = spine([]);
    g.nodes[1]!.config = { topics: [], prompt: "mẹo dùng AI", chat_model: "openai/gpt-5-mini" };
    const w = await create(g);
    const first = (await (await call("POST", `/api/workflows/${w.id}/run`, {})).json()) as { run: { id: string } };
    await runner.tick();
    expect(tasks(first.run.id).topic).toMatchObject({ note: "Chủ đề AI" });
    expect(chats[0]![1]!.content).toContain("mẹo dùng AI");
    store.updateProject(tasks(first.run.id).render!.project_id!, { status: "done", step: "done" });
    await call("POST", `/api/workflows/${w.id}/run`, {});
    await runner.tick();
    expect(chats.filter((m) => m[0]!.content.includes("pick topics"))[1]![1]!.content).toContain("- Mẹo ngủ ngon");
  });

  it("starts the workflows whose time has come, then sets their next time", async () => {
    let now = Date.UTC(2026, 11, 1, 0, 0);
    const { store, workflows, runner } = setup({ now: () => now });
    const g = spine(["a", "b"]);
    g.nodes[0]!.config = { times: ["08:00"], days: [] };
    const w = workflowFrom({ name: "W", graph: g }, null, { channelExists: () => true, now });
    if (typeof w === "string") throw new Error(w);
    workflows.save(w);
    await runner.tick();
    expect(store.projects()).toHaveLength(0);
    now = Date.UTC(2026, 11, 1, 1, 0);
    await runner.tick();
    expect(store.projects().map((p) => p.topic)).toEqual(["a"]);
    expect(workflows.get(w.id)).toMatchObject({ last_run_at: now, next_run_at: Date.UTC(2026, 11, 2, 1, 0) });
    await runner.tick();
    expect(store.projects()).toHaveLength(1);
  });

  it("reads a workflow saved before graphs as the same chain of steps", async () => {
    const { workflows, call } = setup();
    const settings = { language: "vi", duration: 30, mode: "image", chat_model: "m/chat", image_model: "m/img", video_model: "", tts_model: "m/tts", voice: "banmai", image_size: "1024x1536", instructions: "" };
    workflows.db
      .prepare("INSERT INTO workflow (id, name, enabled, settings, topics, topic_prompt, schedule, review, channels, publish_delay_min, next_run_at, last_run_at, last_error, created_at, updated_at) VALUES (?, ?, 1, ?, ?, '', ?, 0, ?, 15, NULL, NULL, NULL, 1, 1)")
      .run("old", "Cũ", JSON.stringify(settings), JSON.stringify(["x"]), JSON.stringify({ times: ["08:00"], days: [], tz: "Asia/Ho_Chi_Minh" }), JSON.stringify(["ch-yt", "ch-tt"]));
    const { workflow } = (await (await call("GET", "/api/workflows/old")).json()) as { workflow: { graph: Graph; issues: unknown[] } };
    expect(workflow.graph.nodes.map((x) => x.type)).toEqual(["trigger", "topic", "script", "scenes", "voice", "render", "delay", "post", "post"]);
    expect(workflow.graph.edges.filter((e) => e.from === "delay-7").map((e) => e.to)).toEqual(["post-1", "post-2"]);
    expect(workflow.issues).toEqual([]);
  });

  it("an HTTP step's auth needs CHANNELS_KEY, and the step fails without leaking it", async () => {
    const { runner, call, create, tasks, store } = setup({ http: { allowPrivate: true, fetch: async () => new Response("bad token s3cret-token-value", { status: 401 }) } });
    const g = spine();
    g.nodes.push(n("hook", "http", { url: "https://hooks.example.com/x", auth: "s3cret-token-value" }));
    g.edges.push(edge("render", "hook"));
    const w = await create(g);
    const { run } = (await (await call("POST", `/api/workflows/${w.id}/run`, {})).json()) as { run: { id: string } };
    await runner.tick();
    store.updateProject(tasks(run.id).render!.project_id!, { status: "done", step: "done" });
    await runner.tick();
    expect(tasks(run.id).hook).toMatchObject({ status: "failed", error: "HTTP 401: bad token ***" });
    expect(workflowFrom({ name: "W", graph: g }, null, { channelExists: () => true, now: 0 })).toMatch(/needs CHANNELS_KEY/);
  });
});
