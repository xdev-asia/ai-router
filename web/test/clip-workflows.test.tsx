import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAuth } from "../api";
import { resetLang, t } from "../i18n";
import { NotifyContext } from "../notify";
import { Clips, clipsRoute } from "../pages/Clips";
import { editorNodes, nodeDetail, scheduleText, type Run, type Workflow, type WorkflowSummary } from "../pages/ClipWorkflows";
import { template, type Graph } from "../pages/workflow-graph";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: { method: string; url: string; body: unknown }[];
let routes: Record<string, (body?: unknown) => Response>;

const ID = "11111111-2222-3333-4444-555555555555";
const GRAPH: Graph = template("review");
const SUMMARY: WorkflowSummary = {
  id: ID,
  name: "Mẹo AI mỗi sáng",
  enabled: true,
  schedule: { times: ["08:00"], days: [1, 3], tz: "Asia/Ho_Chi_Minh" },
  steps: GRAPH.nodes.length,
  issues: 0,
  next_run_at: Date.UTC(2026, 11, 2, 1, 0),
  last_run_at: null,
  last_error: null,
  last_run: { id: "r1", status: "done", topic: "Ngủ ngon", created_at: 1 },
};
const WF: Workflow = { id: ID, name: SUMMARY.name, enabled: true, schedule: SUMMARY.schedule, next_run_at: null, last_run_at: null, last_error: null, graph: GRAPH, issues: [] };
const RUN: Run = {
  id: "r1",
  status: "running",
  topic: "Ngủ ngon",
  error: null,
  created_at: 1,
  updated_at: 1,
  tasks: [
    { id: "k1", node_id: "trigger-1", node_type: "trigger", status: "done", port: "out", note: null, error: null, project_id: null, wait_until: null, created_at: 1 },
    { id: "k2", node_id: "render-1", node_type: "render", status: "done", port: "out", note: "Mẹo ngủ ngon", error: null, project_id: "p1", wait_until: null, created_at: 2 },
    { id: "k3", node_id: "review-1", node_type: "review", status: "waiting", port: null, note: "waiting for approval", error: null, project_id: "p1", wait_until: null, created_at: 3 },
  ],
};

beforeEach(() => {
  localStorage.setItem("ai-router.lang", "en");
  resetLang();
  calls = [];
  routes = {
    "GET /admin/studio/status": () => json({ configured: true, reachable: true, connected: true, can_store: true }),
    "GET /admin/studio/api/workflows": () => json({ workflows: [SUMMARY] }),
    [`GET /admin/studio/api/workflows/${ID}`]: () => json({ workflow: WF, runs: [RUN] }),
    [`POST /admin/studio/api/workflows/${ID}/run`]: () => json({ run: { ...RUN, id: "r2", tasks: [] } }, 201),
    [`PUT /admin/studio/api/workflows/${ID}`]: (b) => json({ workflow: { ...WF, ...(b as object) } }),
    "POST /admin/studio/api/workflows/check": () => json({ issues: [{ node: "script-1", message: "pick the chat model that writes the script" }] }),
    "GET /admin/studio/api/models": () => json({ models: ["openai/gpt-5-mini", "zhipu/cogview-3-flash"] }),
    "GET /admin/studio/api/channels": () => json({ channels: [{ id: "ch1", kind: "youtube", name: "YT" }] }),
    "POST /admin/studio/api/workflows": (b) => json({ workflow: { ...WF, ...(b as object), id: "99999999-2222-3333-4444-555555555555", issues: [] } }, 201),
    "POST /admin/studio/api/runs/r1/tasks/k3/approve": () => json({ run: { ...RUN, tasks: RUN.tasks.map((x) => (x.id === "k3" ? { ...x, status: "done" } : x)) } }),
  };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const url = String(input);
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${url.split("?")[0]}`];
    return route ? route(calls[calls.length - 1].body) : json({ error: "not found" }, 404);
  });
});

afterEach(() => {
  cleanup();
  act(() => setAuth(null));
  vi.unstubAllGlobals();
});

const show = (hash: string) =>
  render(
    <NotifyContext.Provider value={() => {}}>
      <Clips hash={hash} />
    </NotifyContext.Provider>,
  );
const canvasTitles = (root: HTMLElement) => [...root.querySelectorAll(".x-nodeeditor-title")].map((x) => x.textContent);

describe("clip workflows", () => {
  it("reads the routes and says what each step is set to", () => {
    expect(clipsRoute("#/clips/workflows")).toEqual({ tab: "workflows", project: null });
    expect(clipsRoute("#/clips/workflows/new")).toMatchObject({ tab: "workflows", workflow: "new" });
    expect(clipsRoute(`#/clips/workflows/${ID}`)).toMatchObject({ workflow: ID });
    expect(scheduleText(SUMMARY.schedule)).toBe("08:00 · Mon, Wed");
    expect(scheduleText({ times: [], days: [] })).toBe(t("wf.byHand"));
    const channels = [{ id: "ch1", kind: "youtube", name: "YT" }];
    expect(nodeDetail({ id: "p", type: "post", x: 0, y: 0, config: { channel_id: "ch1" } }, channels)).toBe("YT");
    expect(nodeDetail({ id: "d", type: "delay", x: 0, y: 0, config: { minutes: 30 } }, channels)).toBe(t("wf.detail.minutes", { n: "30" }));
    expect(nodeDetail({ id: "h", type: "http", x: 0, y: 0, config: { url: "https://hooks.example.com/x", method: "POST" } }, channels)).toBe("POST hooks.example.com");

    // Issues mark a step; a shown run puts each step's state on it instead.
    const issues = [{ node: "script-1", message: "pick a model" }];
    const edit = editorNodes(GRAPH, issues, channels, null);
    expect(edit.find((x) => x.id === "script-1")).toMatchObject({ invalid: true, detail: "pick a model", state: undefined });
    const watched = editorNodes(GRAPH, issues, channels, RUN);
    expect(watched.find((x) => x.id === "review-1")).toMatchObject({ state: "waiting", invalid: false, detail: `${t("wf.task.waiting")}: waiting for approval` });
    expect(watched.find((x) => x.id === "post-1")).toMatchObject({ state: "idle" });
    expect(editorNodes({ nodes: [{ id: "c", type: "condition", x: 0, y: 0, config: {} }], edges: [] }, [], [], null)[0]!.outputs).toEqual([
      { id: "yes", label: t("wf.port.yes") },
      { id: "no", label: t("wf.port.no") },
    ]);
  });

  it("lists workflows with their schedule and last run, runs one now and turns one off", async () => {
    show("#/clips/workflows");
    const row = (await screen.findByText(SUMMARY.name)).closest("tr")!;
    expect(within(row).getByText("08:00 · Mon, Wed")).toBeTruthy();
    expect(within(row).getByText(t("wf.stepsCount", { n: String(GRAPH.nodes.length) }))).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: t("wf.runNow", { name: SUMMARY.name }) }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith(`/workflows/${ID}/run`))).toBe(true));
    fireEvent.click(within(row).getByRole("switch", { name: t("wf.enabled", { name: SUMMARY.name }) }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({ enabled: false, name: SUMMARY.name, graph: { nodes: { length: GRAPH.nodes.length } } }));
  });

  it("makes a new workflow on the canvas: a template, the studio's issues, a step from the palette, its settings, save", async () => {
    const { container } = show("#/clips/workflows/new");
    await screen.findByLabelText(t("wf.name"));
    expect(canvasTitles(container)).toEqual(["Trigger", "Topic", "Script", "Scenes", "Voice", "Render", "Review", "Post"]);
    // The studio is asked what stops the graph from running.
    expect(await screen.findByText(t("wf.issuesTitle", { n: "1" }))).toBeTruthy();
    expect(calls.find((c) => c.url.endsWith("/workflows/check"))?.body).toMatchObject({ graph: { nodes: { length: 8 } } });

    const palette = screen.getByRole("navigation", { name: t("wf.palette") });
    fireEvent.click(within(palette).getByRole("button", { name: t("wf.node.ai") }));
    expect(canvasTitles(container)).toContain(t("wf.node.ai"));
    // The new step is selected: its settings are beside the canvas.
    const inspector = screen.getByRole("complementary", { name: t("wf.inspector") });
    fireEvent.change(within(inspector).getByLabelText(t("wf.var")), { target: { value: "hook_text" } });

    fireEvent.change(screen.getByLabelText(t("wf.name")), { target: { value: "Tin AI" } });
    fireEvent.click(screen.getByRole("button", { name: t("common.save") }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/admin/studio/api/workflows")).toBe(true));
    const body = calls.find((c) => c.method === "POST" && c.url === "/admin/studio/api/workflows")!.body as { name: string; graph: Graph };
    expect(body.name).toBe("Tin AI");
    expect(body.graph.nodes.find((n) => n.type === "ai")?.config).toMatchObject({ var: "hook_text" });
  });

  it("shows a run on the canvas and approves the clip that waits", async () => {
    show(`#/clips/workflows/${ID}`);
    fireEvent.click(await screen.findByRole("button", { name: t("wf.showRun") }));
    expect(await screen.findByText(t("wf.showing", { topic: "Ngủ ngon", status: t("wf.run.running") }))).toBeTruthy();
    // Watching: no palette, and the waiting review can be approved.
    expect(screen.queryByRole("navigation", { name: t("wf.palette") })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("wf.approve") }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/runs/r1/tasks/k3/approve"))).toBe(true));
  });
});
