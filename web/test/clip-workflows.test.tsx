import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAuth } from "../api";
import { resetLang, t } from "../i18n";
import { NotifyContext } from "../notify";
import { Clips, clipsRoute } from "../pages/Clips";
import { emptyDraft, scheduleText, timesOf, validateWorkflow, workflowBody, type Workflow } from "../pages/ClipWorkflows";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
let calls: { method: string; url: string; body: unknown }[];
let routes: Record<string, (body?: unknown) => Response>;

const ID = "11111111-2222-3333-4444-555555555555";
const WF: Workflow = {
  id: ID,
  name: "Mẹo AI mỗi sáng",
  enabled: true,
  settings: { language: "vi", duration: 30, mode: "image", chat_model: "openai/gpt-5-mini", image_model: "zhipu/cogview-3-flash", video_model: "", tts_model: "fpt/v5", voice: "banmai", image_size: "1024x1536", instructions: "" },
  topics: ["a", "b"],
  topics_left: 2,
  topic_prompt: "",
  schedule: { times: ["08:00"], days: [1, 3], tz: "Asia/Ho_Chi_Minh" },
  review: false,
  channels: ["ch1"],
  publish_delay_min: 0,
  next_run_at: Date.UTC(2026, 11, 2, 1, 0),
  last_run_at: null,
  last_error: null,
};

beforeEach(() => {
  localStorage.setItem("ai-router.lang", "en");
  resetLang();
  calls = [];
  routes = {
    "GET /admin/studio/status": () => json({ configured: true, reachable: true, connected: true, can_store: true }),
    "GET /admin/studio/api/workflows": () => json({ workflows: [WF] }),
    [`POST /admin/studio/api/workflows/${ID}/run`]: () => json({ project: { id: "p1" } }, 201),
    [`PUT /admin/studio/api/workflows/${ID}`]: (b) => json({ workflow: { ...WF, ...(b as object) } }),
    "GET /admin/studio/api/models": () => json({ models: ["openai/gpt-5-mini", "zhipu/cogview-3-flash"] }),
    "GET /admin/studio/api/channels": () => json({ channels: [{ id: "ch1", kind: "youtube", name: "YT" }] }),
    "POST /admin/studio/api/workflows": () => json({ workflow: { ...WF, id: "99999999-2222-3333-4444-555555555555" } }, 201),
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

describe("clip workflows", () => {
  it("reads the routes and checks a draft", () => {
    expect(clipsRoute("#/clips/workflows")).toEqual({ tab: "workflows", project: null });
    expect(clipsRoute("#/clips/workflows/new")).toMatchObject({ tab: "workflows", workflow: "new" });
    expect(clipsRoute(`#/clips/workflows/${ID}`)).toMatchObject({ workflow: ID });
    expect(timesOf("8:00, 20:30")).toEqual(["08:00", "20:30"]);
    const d = emptyDraft();
    expect(validateWorkflow(d)).toMatchObject({ name: "wf.err.name", chat_model: "clips.err.model", image_model: "clips.err.model" });
    const ok = { ...d, name: "W", settings: { ...d.settings, chat_model: "m", image_model: "i" } };
    expect(validateWorkflow(ok)).toEqual({});
    expect(validateWorkflow({ ...ok, timesText: "8h" })).toMatchObject({ times: "wf.err.times" });
    expect(validateWorkflow({ ...ok, review: false })).toMatchObject({ channels: "wf.err.channels" });
    expect(workflowBody({ ...ok, topicsText: "a\n\n b ", timesText: "20:30, 8:00" })).toMatchObject({ topics: ["a", "b"], schedule: { times: ["20:30", "08:00"] } });
    expect(scheduleText(WF)).toBe("08:00 · Mon, Wed");
    expect(scheduleText({ schedule: { times: [], days: [], tz: "UTC" } })).toBe(t("wf.byHand"));
  });

  it("lists workflows with their schedule and posting, runs one now and turns one off", async () => {
    show("#/clips/workflows");
    const row = (await screen.findByText("Mẹo AI mỗi sáng")).closest("tr")!;
    expect(within(row).getByText("08:00 · Mon, Wed")).toBeTruthy();
    expect(within(row).getByText(t("wf.postAuto", { n: "1" }))).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: t("wf.runNow", { name: WF.name }) }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith(`/workflows/${ID}/run`))).toBe(true));
    fireEvent.click(within(row).getByRole("switch", { name: t("wf.enabled", { name: WF.name }) }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PUT")?.body).toMatchObject({ enabled: false, name: WF.name, topics: ["a", "b"], channels: ["ch1"] }));
  });

  it("makes a new workflow from the step by step editor", async () => {
    show("#/clips/workflows/new");
    fireEvent.change(await screen.findByLabelText(t("wf.name")), { target: { value: "Tin AI" } });
    fireEvent.click(screen.getByRole("button", { name: t("common.save") }));
    expect((await screen.findAllByText(t("clips.err.model"))).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.method === "POST" && c.url === "/admin/studio/api/workflows")).toBe(false);
  });
});
