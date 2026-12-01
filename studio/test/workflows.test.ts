import { describe, expect, it } from "vitest";
import { AiRouter } from "../src/ai-router.ts";
import type { Config } from "../src/config.ts";
import { Store } from "../src/db.ts";
import { planPrompt } from "../src/planner.ts";
import { createApp } from "../src/server.ts";
import { WorkflowRunner, Workflows, nextRun, workflowFrom } from "../src/workflows.ts";

const SECRET = "studio-secret-for-tests-only";
const auth = { authorization: `Bearer ${SECRET}`, "content-type": "application/json" };
const SETTINGS = { language: "vi", duration: 30, mode: "image", chat_model: "openai/gpt-5-mini", image_model: "zhipu/cogview-3-flash", tts_model: "fpt/v5", voice: "banmai", instructions: "Giọng vui, cho người đi làm 25-35 tuổi" };

function setup(chat: (model: string, messages: { role: string; content: string }[]) => Promise<string> = async () => "Chủ đề AI", now = () => Date.UTC(2026, 11, 1, 0, 0)) {
  const config: Config = { port: 0, dataDir: "/tmp", aiRouterUrl: "http://127.0.0.1:9", aiRouterToken: "t", channelsKey: Buffer.alloc(32, 1), secret: SECRET, publicBaseUrl: null, subtitleFont: "DejaVu Sans", fontsDir: null };
  const store = new Store(":memory:");
  const workflows = new Workflows(store);
  let kicks = 0;
  const runner = new WorkflowRunner({ store, workflows, chat, kick: () => kicks++, now });
  const app = createApp({ store, ai: new AiRouter({ baseUrl: config.aiRouterUrl, token: "t" }), config, workflows, runner });
  const call = async (method: string, path: string, body?: unknown): Promise<Response> => app.request(path, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
  store.insertChannel({ id: "ch-yt", kind: "youtube", name: "YT", secret: "x", config: {}, created_at: 1 });
  store.insertChannel({ id: "ch-tt", kind: "tiktok", name: "TT", secret: "x", config: {}, created_at: 2 });
  return { store, workflows, runner, call, kicks: () => kicks };
}

describe("schedule", () => {
  it("finds the next time in the time zone, on the chosen days", () => {
    const s = { times: ["08:00", "20:30"], days: [], tz: "Asia/Ho_Chi_Minh" };
    // 2026-12-01 00:00 UTC is 07:00 in Hanoi: next is 08:00 local, 01:00 UTC.
    expect(nextRun(s, Date.UTC(2026, 11, 1, 0, 0))).toBe(Date.UTC(2026, 11, 1, 1, 0));
    // After 20:30 local (13:30 UTC): tomorrow 08:00 local.
    expect(nextRun(s, Date.UTC(2026, 11, 1, 13, 30))).toBe(Date.UTC(2026, 11, 2, 1, 0));
    // Only Saturdays (6): 2026-12-01 is a Tuesday, so Saturday the 5th.
    expect(nextRun({ ...s, days: [6] }, Date.UTC(2026, 11, 1, 0, 0))).toBe(Date.UTC(2026, 11, 5, 1, 0));
    expect(nextRun({ times: [], days: [], tz: "UTC" }, 0)).toBeNull();
  });

  it("checks a workflow's fields", () => {
    const ok = (b: Record<string, unknown>) => workflowFrom({ name: "W", settings: SETTINGS, ...b }, null, (id) => id === "ch-yt", 0);
    expect(ok({})).toMatchObject({ review: true, enabled: true, next_run_at: null });
    expect(ok({ name: "" })).toMatch(/^name/);
    expect(workflowFrom({ name: "W", settings: { ...SETTINGS, chat_model: "" } }, null, () => true, 0)).toMatch(/^settings.chat_model/);
    expect(ok({ schedule: { times: ["25:00"] } })).toMatch(/^schedule.times/);
    expect(ok({ schedule: { times: ["08:00"], tz: "Mars/Base" } })).toMatch(/^schedule.tz/);
    expect(ok({ channels: ["nope"] })).toMatch(/^channels: no channel/);
    expect(ok({ review: false })).toMatch(/needs at least one channel/);
  });
});

describe("workflows", () => {
  it("runs from its list of topics, with its settings and instructions, then posts the rendered clip to its channels", async () => {
    const { store, call, runner, kicks } = setup();
    const made = await call("POST", "/api/workflows", { name: "Mẹo AI mỗi sáng", settings: SETTINGS, topics: ["ChatGPT cho Excel", "Gemini viết email"], review: false, channels: ["ch-yt", "ch-tt"], publish_delay_min: 30, schedule: { times: ["08:00"] } });
    expect(made.status, await made.clone().text()).toBe(201);
    const { workflow } = (await made.json()) as { workflow: { id: string; next_run_at: number; topics_left: number } };
    // Saved with the wall clock: the next 08:00 in Hanoi from now.
    expect(workflow.next_run_at).toBe(nextRun({ times: ["08:00"], days: [], tz: "Asia/Ho_Chi_Minh" }, Date.now()));
    expect(workflow.topics_left).toBe(2);

    const run = await call("POST", `/api/workflows/${workflow.id}/run`, {});
    expect(run.status).toBe(201);
    const { project } = (await run.json()) as { project: { id: string; topic: string } };
    expect(project.topic).toBe("ChatGPT cho Excel");
    const p = store.project(project.id)!;
    expect(p).toMatchObject({ chat_model: "openai/gpt-5-mini", image_model: "zhipu/cogview-3-flash", tts_model: "fpt/v5", voice: "banmai", status: "queued", workflow_id: workflow.id, instructions: SETTINGS.instructions });
    expect(kicks()).toBe(1);
    // The writer gets the workflow's words.
    expect(planPrompt(p.topic, p.language, p.duration, p.mode, p.instructions ?? "")[1]!.content).toContain(`Also: ${SETTINGS.instructions}`);

    const detail = (await (await call("GET", `/api/workflows/${workflow.id}`)).json()) as { workflow: { topics: string[] }; runs: { id: string }[] };
    expect(detail.workflow.topics).toEqual(["Gemini viết email"]);
    expect(detail.runs.map((r) => r.id)).toEqual([project.id]);

    // Rendered: posted to both channels, 30 minutes on.
    store.updateProject(project.id, { status: "done", step: "done" });
    expect(runner.rendered(project.id)).toBe(2);
    expect(store.publications(project.id).map((x) => [x.channel_id, x.scheduled_at]).sort()).toEqual([
      ["ch-tt", Date.UTC(2026, 11, 1, 0, 30)],
      ["ch-yt", Date.UTC(2026, 11, 1, 0, 30)],
    ]);
    // Not twice.
    expect(runner.rendered(project.id)).toBe(0);
  });

  it("asks the chat model for a topic when the list is empty, not repeating what it made", async () => {
    const seen: string[] = [];
    const { store, call } = setup(async (model, messages) => {
      seen.push(model, messages[1]!.content);
      return '"Prompt engineering cơ bản"\n';
    });
    const { workflow } = (await (await call("POST", "/api/workflows", { name: "W", settings: SETTINGS, topic_prompt: "mẹo dùng AI cho dân văn phòng" })).json()) as { workflow: { id: string } };
    const first = (await (await call("POST", `/api/workflows/${workflow.id}/run`, {})).json()) as { project: { id: string; topic: string } };
    expect(first.project.topic).toBe("Prompt engineering cơ bản");
    expect(seen[0]).toBe("openai/gpt-5-mini");
    expect(seen[1]).toContain("mẹo dùng AI cho dân văn phòng");
    store.updateProject(first.project.id, { plan: { title: "Prompt cơ bản", description: "", hashtags: [], scenes: [] } });
    await call("POST", `/api/workflows/${workflow.id}/run`, {});
    expect(seen[3]).toContain("- Prompt cơ bản");
  });

  it("a review workflow waits for approval; a run with no topic fails and says so on the workflow", async () => {
    const { store, call, runner } = setup();
    const { workflow } = (await (await call("POST", "/api/workflows", { name: "W", settings: SETTINGS, channels: ["ch-yt"] })).json()) as { workflow: { id: string } };
    expect((await call("POST", `/api/workflows/${workflow.id}/run`, {})).status).toBe(409);
    expect(((await (await call("GET", `/api/workflows/${workflow.id}`)).json()) as { workflow: { last_error: string } }).workflow.last_error).toMatch(/no topic/);

    const { project } = (await (await call("POST", `/api/workflows/${workflow.id}/run`, { topic: "Một chủ đề" })).json()) as { project: { id: string } };
    store.updateProject(project.id, { status: "done", step: "done" });
    expect(runner.rendered(project.id)).toBe(0);
    expect(store.publications(project.id)).toEqual([]);
    expect(await (await call("POST", `/api/projects/${project.id}/approve`)).json()).toEqual({ publications: 1 });
    expect(store.publications(project.id).map((x) => x.channel_id)).toEqual(["ch-yt"]);
  });

  it("starts the workflows whose time has come, then sets their next time", async () => {
    let now = Date.UTC(2026, 11, 1, 0, 0);
    const { store, workflows, runner } = setup(undefined, () => now);
    const w = workflowFrom({ name: "W", settings: SETTINGS, topics: ["a", "b"], schedule: { times: ["08:00"] } }, null, () => true, now);
    if (typeof w === "string") throw new Error(w);
    workflows.save(w);
    await runner.tick();
    expect(store.projects()).toHaveLength(0);
    now = Date.UTC(2026, 11, 1, 1, 0);
    await runner.tick();
    expect(store.projects().map((p) => p.topic)).toEqual(["a"]);
    expect(workflows.get(w.id)).toMatchObject({ last_run_at: now, next_run_at: Date.UTC(2026, 11, 2, 1, 0), topics: ["b"] });
    await runner.tick();
    expect(store.projects()).toHaveLength(1);
  });

  it("edits, turns off and deletes a workflow; its clips stay", async () => {
    const { store, call } = setup();
    const { workflow } = (await (await call("POST", "/api/workflows", { name: "W", settings: SETTINGS, topics: ["a"], schedule: { times: ["08:00"] } })).json()) as { workflow: { id: string } };
    const { project } = (await (await call("POST", `/api/workflows/${workflow.id}/run`, {})).json()) as { project: { id: string } };
    const off = (await (await call("PUT", `/api/workflows/${workflow.id}`, { name: "W2", enabled: false, settings: SETTINGS, schedule: { times: ["08:00"] } })).json()) as { workflow: { name: string; next_run_at: null; last_run_at: number } };
    expect(off.workflow).toMatchObject({ name: "W2", next_run_at: null });
    expect(off.workflow.last_run_at).toBeTypeOf("number");
    expect((await call("DELETE", `/api/workflows/${workflow.id}`)).status).toBe(204);
    expect((await call("GET", `/api/workflows/${workflow.id}`)).status).toBe(404);
    expect(store.project(project.id)).toMatchObject({ workflow_id: null });
  });
});
