import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { ChatMessage } from "./ai-router.ts";
import type { Mode, Plan, Project, Store } from "./db.ts";
import { fill, graphFrom, issuesOf, privateHost, test, urlProblem, type Ctx, type GEdge, type GNode, type Graph, type Issue, type NodeType } from "./graph.ts";
import { caption, parsePlan, parseTranslation, planPrompt, translatePrompt } from "./planner.ts";

/**
 * Workflows: a graph of steps the owner draws (graph.ts), run by hand or when its trigger's time comes. A run is a
 * row in `wf_run` with a copy of the graph it started with; each step it reaches is a row in `wf_task`. Steps that
 * wait (a render, a delay, a review, a post) stay `waiting` and are looked at again on each tick, so a restart
 * goes on where it stopped.
 */

export interface Schedule {
  /** "HH:MM", local to `tz`. Empty: run by hand only. */
  times: string[];
  /** 0 (Sunday) to 6; empty: every day. */
  days: number[];
  tz: string;
}

export interface Workflow {
  id: string;
  name: string;
  enabled: boolean;
  graph: Graph;
  /** The trigger step's schedule, kept beside the graph to find what is due. */
  schedule: Schedule;
  next_run_at: number | null;
  last_run_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export type RunStatus = "running" | "done" | "failed";
export type TaskStatus = "ready" | "running" | "waiting" | "done" | "failed" | "stopped";

export interface Run {
  id: string;
  workflow_id: string;
  status: RunStatus;
  topic: string | null;
  error: string | null;
  graph: Graph;
  created_at: number;
  updated_at: number;
}

export interface Task {
  id: string;
  run_id: string;
  node_id: string;
  node_type: NodeType;
  status: TaskStatus;
  ctx: Ctx;
  wait_until: number | null;
  project_id: string | null;
  publication_id: string | null;
  /** The output a finished step went out of ("out", or "yes"/"no" for a condition). */
  port: string | null;
  /** A short line on what the step did ("HTTP 200", the title). */
  note: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export const DEFAULT_TZ = "Asia/Ho_Chi_Minh";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflow (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, settings TEXT NOT NULL, topics TEXT NOT NULL,
  topic_prompt TEXT NOT NULL, schedule TEXT NOT NULL, review INTEGER NOT NULL, channels TEXT NOT NULL,
  publish_delay_min INTEGER NOT NULL, next_run_at INTEGER, last_run_at INTEGER, last_error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_due ON workflow (enabled, next_run_at);
CREATE TABLE IF NOT EXISTS wf_run (
  id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, status TEXT NOT NULL, topic TEXT, error TEXT, graph TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wf_run_workflow ON wf_run (workflow_id, created_at);
CREATE TABLE IF NOT EXISTS wf_task (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES wf_run(id) ON DELETE CASCADE, node_id TEXT NOT NULL,
  node_type TEXT NOT NULL, status TEXT NOT NULL, ctx TEXT NOT NULL, wait_until INTEGER, project_id TEXT,
  publication_id TEXT, port TEXT, note TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS wf_task_status ON wf_task (status, created_at);
CREATE INDEX IF NOT EXISTS wf_task_run ON wf_task (run_id);
`;

type Row = Record<string, unknown>;
const json = <T>(v: unknown, fallback: T): T => {
  try {
    return typeof v === "string" ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown) => (v === null || v === undefined ? null : String(v));

const workflowOf = (r: Row): Workflow => ({
  id: String(r.id),
  name: String(r.name),
  enabled: r.enabled === 1,
  graph: r.graph ? json<Graph>(r.graph, { nodes: [], edges: [] }) : graphFromLegacy(r),
  schedule: json<Schedule>(r.schedule, { times: [], days: [], tz: DEFAULT_TZ }),
  next_run_at: numOrNull(r.next_run_at),
  last_run_at: numOrNull(r.last_run_at),
  last_error: strOrNull(r.last_error),
  created_at: Number(r.created_at),
  updated_at: Number(r.updated_at),
});

const runOf = (r: Row): Run => ({
  id: String(r.id),
  workflow_id: String(r.workflow_id),
  status: r.status as RunStatus,
  topic: strOrNull(r.topic),
  error: strOrNull(r.error),
  graph: json<Graph>(r.graph, { nodes: [], edges: [] }),
  created_at: Number(r.created_at),
  updated_at: Number(r.updated_at),
});

const taskOf = (r: Row): Task => ({
  id: String(r.id),
  run_id: String(r.run_id),
  node_id: String(r.node_id),
  node_type: r.node_type as NodeType,
  status: r.status as TaskStatus,
  ctx: json<Ctx>(r.ctx, { vars: {} }),
  wait_until: numOrNull(r.wait_until),
  project_id: strOrNull(r.project_id),
  publication_id: strOrNull(r.publication_id),
  port: strOrNull(r.port),
  note: strOrNull(r.note),
  error: strOrNull(r.error),
  created_at: Number(r.created_at),
  updated_at: Number(r.updated_at),
});

/**
 * A workflow saved before graphs (a fixed chain of settings) as the same chain of steps: trigger, topic, script,
 * scenes, voice, render, then review or a delay, then one post per channel.
 */
export function graphFromLegacy(r: Row): Graph {
  const s = json<Record<string, unknown>>(r.settings, {});
  const topics = json<string[]>(r.topics, []);
  const channels = json<string[]>(r.channels, []);
  const schedule = json<Schedule>(r.schedule, { times: [], days: [], tz: DEFAULT_TZ });
  const delay = Number(r.publish_delay_min ?? 0);
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const add = (type: NodeType, config: Record<string, unknown>, after: string | null, y = 0): string => {
    const id = `${type}-${nodes.length + 1}`;
    nodes.push({ id, type, x: nodes.filter((n) => n.y === 0).length * 288, y, config });
    if (after) edges.push({ id: `e-${edges.length + 1}`, from: after, fromPort: "out", to: id, toPort: "in" });
    return id;
  };
  let at = add("trigger", { ...schedule }, null);
  at = add("topic", { topics, prompt: String(r.topic_prompt ?? ""), chat_model: String(s.chat_model ?? "") }, at);
  at = add("script", { chat_model: s.chat_model, language: s.language, duration: s.duration, mode: s.mode, instructions: s.instructions ?? "" }, at);
  at = add("scenes", { image_model: s.image_model, image_size: s.image_size, video_model: s.video_model ?? "" }, at);
  if (s.tts_model) at = add("voice", { tts_model: s.tts_model, voice: s.voice }, at);
  at = add("render", {}, at);
  if (r.review === 1) at = add("review", {}, at);
  else if (delay > 0) at = add("delay", { minutes: delay }, at);
  const x = nodes.length * 288;
  channels.forEach((c, i) => {
    const id = `post-${i + 1}`;
    nodes.push({ id, type: "post", x, y: i * 120, config: { channel_id: c, caption: "" } });
    edges.push({ id: `e-${edges.length + 1}`, from: at, fromPort: "out", to: id, toPort: "in" });
  });
  return { nodes, edges };
}

/** The workflow tables, and the two project columns a workflow needs, on the studio's database. */
export class Workflows {
  constructor(private store: Store) {
    store.db.exec(SCHEMA);
    const cols = (t: string) => new Set((store.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
    const p = cols("project");
    if (!p.has("workflow_id")) store.db.exec("ALTER TABLE project ADD COLUMN workflow_id TEXT");
    if (!p.has("instructions")) store.db.exec("ALTER TABLE project ADD COLUMN instructions TEXT");
    if (!cols("workflow").has("graph")) store.db.exec("ALTER TABLE workflow ADD COLUMN graph TEXT");
  }
  get db() {
    return this.store.db;
  }
  list(): Workflow[] {
    return (this.db.prepare("SELECT * FROM workflow ORDER BY created_at").all() as Row[]).map(workflowOf);
  }
  get(id: string): Workflow | null {
    const r = this.db.prepare("SELECT * FROM workflow WHERE id = ?").get(id) as Row | undefined;
    return r ? workflowOf(r) : null;
  }
  save(w: Workflow): void {
    // The columns of the old fixed chain stay, empty: the graph holds it all now.
    this.db
      .prepare(
        `INSERT INTO workflow (id, name, enabled, settings, topics, topic_prompt, schedule, review, channels, publish_delay_min, next_run_at, last_run_at, last_error, created_at, updated_at, graph)
         VALUES (?, ?, ?, '{}', '[]', '', ?, 0, '[]', 0, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, settings = '{}', topics = '[]', topic_prompt = '',
           schedule = excluded.schedule, review = 0, channels = '[]', publish_delay_min = 0, next_run_at = excluded.next_run_at,
           last_run_at = excluded.last_run_at, last_error = excluded.last_error, updated_at = excluded.updated_at, graph = excluded.graph`,
      )
      .run(w.id, w.name, w.enabled ? 1 : 0, JSON.stringify(w.schedule), w.next_run_at, w.last_run_at, w.last_error, w.created_at, w.updated_at, JSON.stringify(w.graph));
  }
  delete(id: string): void {
    this.db.prepare("UPDATE project SET workflow_id = NULL WHERE workflow_id = ?").run(id);
    this.db.prepare("DELETE FROM wf_run WHERE workflow_id = ?").run(id);
    this.db.prepare("DELETE FROM workflow WHERE id = ?").run(id);
  }
  due(now: number): Workflow[] {
    return (this.db.prepare("SELECT * FROM workflow WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at").all(now) as Row[]).map(workflowOf);
  }
  /** Titles (or topics) of the clips a workflow made, newest first: what a Topic step should not repeat. */
  recentTitles(id: string, limit = 30): string[] {
    const rows = this.db.prepare("SELECT topic, plan FROM project WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?").all(id, limit) as { topic: string; plan: string | null }[];
    return rows.map((r) => json<Plan | null>(r.plan, null)?.title ?? r.topic);
  }
  tag(projectId: string, workflowId: string | null, instructions: string): void {
    this.db.prepare("UPDATE project SET workflow_id = ?, instructions = ? WHERE id = ?").run(workflowId, instructions || null, projectId);
  }

  // runs and tasks
  insertRun(r: Run): void {
    this.db.prepare("INSERT INTO wf_run (id, workflow_id, status, topic, error, graph, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(r.id, r.workflow_id, r.status, r.topic, r.error, JSON.stringify(r.graph), r.created_at, r.updated_at);
  }
  run(id: string): Run | null {
    const r = this.db.prepare("SELECT * FROM wf_run WHERE id = ?").get(id) as Row | undefined;
    return r ? runOf(r) : null;
  }
  runs(workflowId: string, limit = 20): Run[] {
    return (this.db.prepare("SELECT * FROM wf_run WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?").all(workflowId, limit) as Row[]).map(runOf);
  }
  updateRun(id: string, f: Partial<Pick<Run, "status" | "topic" | "error">>, now: number): void {
    const keys = Object.keys(f);
    this.db.prepare(`UPDATE wf_run SET ${[...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ")} WHERE id = ?`).run(...(Object.values(f) as (string | null)[]), now, id);
  }
  insertTask(t: Task): void {
    this.db
      .prepare("INSERT INTO wf_task (id, run_id, node_id, node_type, status, ctx, wait_until, project_id, publication_id, port, note, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(t.id, t.run_id, t.node_id, t.node_type, t.status, JSON.stringify(t.ctx), t.wait_until, t.project_id, t.publication_id, t.port, t.note, t.error, t.created_at, t.updated_at);
  }
  task(id: string): Task | null {
    const r = this.db.prepare("SELECT * FROM wf_task WHERE id = ?").get(id) as Row | undefined;
    return r ? taskOf(r) : null;
  }
  tasks(runId: string): Task[] {
    return (this.db.prepare("SELECT * FROM wf_task WHERE run_id = ? ORDER BY created_at, rowid").all(runId) as Row[]).map(taskOf);
  }
  tasksWith(status: TaskStatus): Task[] {
    return (this.db.prepare("SELECT * FROM wf_task WHERE status = ? ORDER BY created_at, rowid").all(status) as Row[]).map(taskOf);
  }
  reviewsOfProject(projectId: string): Task[] {
    return (this.db.prepare("SELECT * FROM wf_task WHERE project_id = ? AND node_type = 'review' AND status = 'waiting'").all(projectId) as Row[]).map(taskOf);
  }
  updateTask(id: string, f: Partial<Omit<Task, "id" | "run_id" | "node_id" | "node_type" | "created_at">>, now: number): void {
    const keys = Object.keys(f);
    const vals = Object.entries(f).map(([k, v]) => (k === "ctx" ? JSON.stringify(v) : (v as string | number | null)));
    this.db.prepare(`UPDATE wf_task SET ${[...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ")} WHERE id = ?`).run(...vals, now, id);
  }
  /** After a restart: a step that was running starts again. */
  recover(now: number): void {
    this.db.prepare("UPDATE wf_task SET status = 'ready', updated_at = ? WHERE status = 'running'").run(now);
  }
}

// ---- schedule

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** The offset of `tz` from UTC at `at`, in ms (positive east of Greenwich). */
function tzOffset(at: number, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at);
  const v = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(v("year"), v("month") - 1, v("day"), v("hour"), v("minute"), v("second")) - Math.floor(at / 1000) * 1000;
}

/** The next time after `after` (ms) the schedule says, or null when it has no time. */
export function nextRun(s: Schedule, after: number): number | null {
  const times = s.times.filter((x) => HHMM.test(x));
  if (!times.length) return null;
  const tz = validTz(s.tz) ? s.tz : DEFAULT_TZ;
  const days = s.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  const off = tzOffset(after, tz);
  const local = new Date(after + off);
  let best: number | null = null;
  for (let i = 0; i <= 7; i++) {
    const y = local.getUTCFullYear();
    const m = local.getUTCMonth();
    const d = local.getUTCDate() + i;
    const weekday = new Date(Date.UTC(y, m, d)).getUTCDay();
    if (days.length && !days.includes(weekday)) continue;
    for (const t of times) {
      const [, hh, mm] = HHMM.exec(t)!;
      const wall = Date.UTC(y, m, d, Number(hh), Number(mm));
      const at = wall - tzOffset(wall - off, tz);
      if (at > after && (best === null || at < best)) best = at;
    }
    if (best !== null) return best;
  }
  return best;
}

export function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---- input and output

export interface SaveOptions {
  channelExists: (id: string) => boolean;
  /** Seals an HTTP step's auth header value (CHANNELS_KEY); absent, a new one is refused. */
  seal?: (value: string) => string;
  now: number;
}

/** A workflow from the console's body, or what is wrong with it. `old` keeps its run state and the HTTP steps' sealed auth. */
export function workflowFrom(b: unknown, old: Workflow | null, o: SaveOptions): Workflow | string {
  const body = b && typeof b === "object" ? (b as Record<string, unknown>) : {};
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!name) return "name: what to call the workflow";
  const graph = graphFrom(body.graph);
  if (typeof graph === "string") return graph;
  // An HTTP step's auth: a new value is sealed; "" clears it; absent keeps the one saved on the same step.
  const rawNodes = ((body.graph as { nodes: unknown[] }).nodes ?? []) as { id?: unknown; config?: Record<string, unknown> }[];
  for (const n of graph.nodes) {
    if (n.type !== "http") continue;
    const auth = rawNodes.find((r) => r?.id === n.id)?.config?.auth;
    if (typeof auth === "string" && auth.trim()) {
      if (!o.seal) return "graph: an HTTP step's auth needs CHANNELS_KEY on the studio to be kept";
      if (auth.length > 2000) return `graph.nodes[${n.id}].config.auth: at most 2000 characters`;
      n.config.auth_sealed = o.seal(auth.trim());
    } else if (auth === undefined) {
      const was = old?.graph.nodes.find((x) => x.id === n.id && x.type === "http")?.config.auth_sealed;
      if (typeof was === "string") n.config.auth_sealed = was;
    }
  }
  const trigger = graph.nodes.find((n) => n.type === "trigger");
  const tz = String(trigger?.config.tz ?? DEFAULT_TZ);
  if (!validTz(tz)) return "trigger.tz: an IANA time zone, such as Asia/Ho_Chi_Minh";
  const schedule: Schedule = trigger ? { times: trigger.config.times as string[], days: trigger.config.days as number[], tz } : { times: [], days: [], tz: DEFAULT_TZ };
  const enabled = body.enabled !== false;
  return {
    id: old?.id ?? randomUUID(),
    name,
    enabled,
    graph,
    schedule,
    next_run_at: enabled ? nextRun(schedule, o.now) : null,
    last_run_at: old?.last_run_at ?? null,
    last_error: old?.last_error ?? null,
    created_at: old?.created_at ?? o.now,
    updated_at: o.now,
  };
}

/** A graph as the console sees it: an HTTP step says whether it has auth, never what. */
export function graphView(g: Graph): Graph {
  return {
    nodes: g.nodes.map((n) => {
      if (n.type !== "http") return n;
      const { auth_sealed, ...config } = n.config;
      return { ...n, config: { ...config, auth_set: typeof auth_sealed === "string" } };
    }),
    edges: g.edges,
  };
}

export function workflowView(w: Workflow, channelExists: (id: string) => boolean): Workflow & { issues: Issue[] } {
  return { ...w, graph: graphView(w.graph), issues: issuesOf(w.graph, channelExists) };
}

/** A task as the console sees it: what it did, not the whole context. */
export const taskView = (t: Task) => ({
  id: t.id,
  node_id: t.node_id,
  node_type: t.node_type,
  status: t.status,
  port: t.port,
  note: t.note,
  error: t.error,
  project_id: t.project_id,
  publication_id: t.publication_id,
  wait_until: t.wait_until,
  created_at: t.created_at,
  updated_at: t.updated_at,
});
export const runView = (r: Run, tasks: Task[]) => ({ id: r.id, workflow_id: r.workflow_id, status: r.status, topic: r.topic, error: r.error, created_at: r.created_at, updated_at: r.updated_at, tasks: tasks.map(taskView) });

// ---- the engine

export interface RunnerDeps {
  store: Store;
  workflows: Workflows;
  /** Asks a chat model (ai-router.ts `chat`). */
  chat: (model: string, messages: ChatMessage[], temperature?: number) => Promise<string>;
  /** Wakes the queue after a project or a publication is added. */
  kick?: () => void;
  log?: (m: string) => void;
  now?: () => number;
  /** Where the internet reaches /files (the clip's link for templates). */
  publicBaseUrl?: () => string | null;
  /** Opens an HTTP step's sealed auth. */
  open?: (sealed: string) => string;
  /** How an HTTP step calls out. `allowPrivate` lets tests call a local fake server. */
  http?: { fetch?: typeof fetch; allowPrivate?: boolean; timeoutMs?: number };
}

type Outcome =
  | { status: "done"; ctx: Ctx; port?: string; note?: string | null }
  | { status: "waiting"; ctx: Ctx; wait_until?: number | null; project_id?: string | null; publication_id?: string | null; note?: string | null };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 500);
const clone = (c: Ctx): Ctx => JSON.parse(JSON.stringify(c)) as Ctx;
const short = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Starts runs (by hand, or when a trigger's time comes) and moves their steps along, one at a time. */
export class WorkflowRunner {
  private busy = false;
  constructor(private d: RunnerDeps) {
    d.workflows.recover(this.now());
  }
  private now = () => (this.d.now ?? Date.now)();
  private get w() {
    return this.d.workflows;
  }

  /** A new run of workflow `id`; `topic` skips the Topic step's choice. Refused while the graph has issues. */
  start(id: string, topic?: string): Run {
    const w = this.w.get(id);
    if (!w) throw new Error(`no workflow ${id}`);
    const issues = issuesOf(w.graph, (c) => !!this.d.store.channel(c));
    if (issues.length) throw new Error(`the workflow cannot run yet: ${issues[0]!.message}${issues.length > 1 ? ` (and ${issues.length - 1} more)` : ""}`);
    const trigger = w.graph.nodes.find((n) => n.type === "trigger")!;
    const now = this.now();
    const run: Run = { id: randomUUID(), workflow_id: w.id, status: "running", topic: topic?.trim() || null, error: null, graph: w.graph, created_at: now, updated_at: now };
    this.w.insertRun(run);
    this.addTask(run, trigger, { vars: {}, ...(run.topic ? { topic: run.topic } : {}) }, now);
    this.w.save({ ...w, last_run_at: now, last_error: null, next_run_at: w.enabled ? nextRun(w.schedule, now) : null, updated_at: now });
    this.d.kick?.();
    return run;
  }

  /** Starts what is due, then moves every run along until nothing more can happen now. Tests await it. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const w of this.w.due(this.now())) {
        try {
          this.start(w.id);
        } catch (e) {
          const now = this.now();
          this.w.save({ ...w, last_error: message(e), next_run_at: nextRun(w.schedule, now), updated_at: now });
          this.d.log?.(`workflow ${w.id} did not start: ${message(e)}`);
        }
      }
      for (let i = 0; i < 500; i++) {
        const moved = this.poll();
        const next = this.w.tasksWith("ready")[0];
        if (next) await this.exec(next);
        else if (!moved) break;
      }
    } finally {
      this.busy = false;
    }
  }

  /** The owner let a clip that waits for review go on. */
  approve(taskId: string): void {
    const t = this.w.task(taskId);
    if (!t || t.node_type !== "review" || t.status !== "waiting") throw new Error("no review waits here");
    this.finish(t, { status: "done", ctx: t.ctx, note: "approved" });
    this.d.kick?.();
  }

  /** The owner stopped a clip at review: the steps after it do not run. */
  reject(taskId: string): void {
    const t = this.w.task(taskId);
    if (!t || t.node_type !== "review" || t.status !== "waiting") throw new Error("no review waits here");
    this.w.updateTask(t.id, { status: "stopped", note: "rejected" }, this.now());
    this.settle(t.run_id);
  }

  /** Approves every review that waits on project `projectId`; how many. */
  approveProject(projectId: string): number {
    const waiting = this.w.reviewsOfProject(projectId);
    for (const t of waiting) this.approve(t.id);
    return waiting.length;
  }

  private addTask(run: Run, node: GNode, ctx: Ctx, now: number): void {
    this.w.insertTask({ id: randomUUID(), run_id: run.id, node_id: node.id, node_type: node.type, status: "ready", ctx, wait_until: null, project_id: null, publication_id: null, port: null, note: null, error: null, created_at: now, updated_at: now });
  }

  /** A step ended: kept, then each step joined to the output it went out of gets a copy of the context. */
  private finish(t: Task, o: Outcome): void {
    const now = this.now();
    if (o.status === "waiting") {
      this.w.updateTask(t.id, { status: "waiting", ctx: o.ctx, wait_until: o.wait_until ?? null, project_id: o.project_id ?? t.project_id, publication_id: o.publication_id ?? t.publication_id, note: o.note ?? null, error: null }, now);
      return;
    }
    const port = o.port ?? "out";
    this.w.updateTask(t.id, { status: "done", ctx: o.ctx, port, note: o.note ?? null, error: null, wait_until: null }, now);
    const run = this.w.run(t.run_id);
    if (run) {
      const byId = new Map(run.graph.nodes.map((n) => [n.id, n]));
      for (const e of run.graph.edges) {
        const to = byId.get(e.to);
        if (e.from === t.node_id && e.fromPort === port && to) this.addTask(run, to, clone(o.ctx), now);
      }
    }
    this.settle(t.run_id);
  }

  private fail(t: Task, e: unknown): void {
    this.w.updateTask(t.id, { status: "failed", error: message(e) }, this.now());
    this.d.log?.(`workflow run ${t.run_id}, step ${t.node_id}: ${message(e)}`);
    this.settle(t.run_id);
  }

  /** A run ends when none of its steps is ready, running or waiting: failed if one failed. */
  private settle(runId: string): void {
    const tasks = this.w.tasks(runId);
    if (tasks.some((t) => t.status === "ready" || t.status === "running" || t.status === "waiting")) return;
    const failed = tasks.find((t) => t.status === "failed");
    const now = this.now();
    const run = this.w.run(runId);
    this.w.updateRun(runId, { status: failed ? "failed" : "done", error: failed ? `${failed.node_id}: ${failed.error}` : null }, now);
    const wf = run ? this.w.get(run.workflow_id) : null;
    if (wf && failed) this.w.save({ ...wf, last_error: `${failed.node_id}: ${failed.error ?? ""}`.slice(0, 300), updated_at: now });
  }

  /** Looks at the steps that wait: a render, a delay or a post that has ended. True when one moved. */
  private poll(): boolean {
    let moved = false;
    const now = this.now();
    for (const t of this.w.tasksWith("waiting")) {
      try {
        if (t.node_type === "delay" && t.wait_until !== null && t.wait_until <= now) {
          this.finish(t, { status: "done", ctx: t.ctx, note: null });
          moved = true;
        } else if (t.node_type === "render" && t.project_id) {
          const p = this.d.store.project(t.project_id);
          if (!p) throw new Error("the clip was deleted");
          if (p.status === "failed") throw new Error(`the clip failed: ${p.error ?? "no reason given"}`);
          if (p.status !== "done") continue;
          const base = this.d.publicBaseUrl?.() ?? null;
          const ctx: Ctx = { ...t.ctx, plan: p.plan ?? t.ctx.plan, project_id: p.id, ...(base ? { video_url: `${base}/files/${p.id}.mp4`, cover_url: `${base}/files/${p.id}.jpg` } : {}) };
          this.finish(t, { status: "done", ctx, note: p.plan?.title ?? null });
          moved = true;
        } else if (t.node_type === "post" && t.publication_id) {
          const pub = this.d.store.publication(t.publication_id);
          if (!pub) throw new Error("the post was deleted");
          if (pub.status === "failed") throw new Error(`the post failed: ${pub.error ?? "no reason given"}`);
          if (pub.status !== "done") continue;
          const ctx: Ctx = { ...t.ctx, post_urls: [...(t.ctx.post_urls ?? []), ...(pub.url ? [pub.url] : [])] };
          this.finish(t, { status: "done", ctx, note: pub.url ?? "posted" });
          moved = true;
        }
      } catch (e) {
        this.fail(t, e);
        moved = true;
      }
    }
    return moved;
  }

  private async exec(t: Task): Promise<void> {
    const run = this.w.run(t.run_id);
    const node = run?.graph.nodes.find((n) => n.id === t.node_id);
    if (!run || !node) return this.fail(t, new Error("the step is not in the run's graph"));
    this.w.updateTask(t.id, { status: "running" }, this.now());
    try {
      this.finish(t, await this.step(run, node, clone(t.ctx)));
    } catch (e) {
      this.fail(t, e);
    }
  }

  private async step(run: Run, n: GNode, ctx: Ctx): Promise<Outcome> {
    const c = n.config;
    const now = this.now();
    switch (n.type) {
      case "trigger":
        return { status: "done", ctx };
      case "topic": {
        if (ctx.topic) return { status: "done", ctx, note: short(ctx.topic) };
        const topic = this.takeTopic(run, n) ?? (await this.askTopic(run, n));
        this.w.updateRun(run.id, { topic }, now);
        return { status: "done", ctx: { ...ctx, topic }, note: short(topic) };
      }
      case "script": {
        const language = c.language as "vi" | "en";
        const plan = parsePlan(await this.d.chat(String(c.chat_model), planPrompt(ctx.topic ?? "", language, Number(c.duration), c.mode as Mode, String(c.instructions ?? ""))), c.mode as Mode);
        const next: Ctx = { ...ctx, plan, language, duration: Number(c.duration), mode: c.mode as Mode, chat_model: String(c.chat_model), instructions: String(c.instructions ?? "") };
        return { status: "done", ctx: next, note: short(plan.title) };
      }
      case "translate": {
        if (!ctx.plan) throw new Error("no script to translate");
        const language = c.language as "vi" | "en";
        if (ctx.language === language) return { status: "done", ctx, note: "already in this language" };
        const plan = parseTranslation(await this.d.chat(String(c.chat_model || ctx.chat_model), translatePrompt(ctx.plan, language), 0.3), ctx.plan);
        return { status: "done", ctx: { ...ctx, plan, language }, note: short(plan.title) };
      }
      case "scenes":
        return { status: "done", ctx: { ...ctx, image_model: String(c.image_model), image_size: String(c.image_size), video_model: ctx.mode === "image" ? "" : String(c.video_model) } };
      case "voice":
        return { status: "done", ctx: { ...ctx, tts_model: String(c.tts_model), voice: String(c.voice) } };
      case "render": {
        if (!ctx.plan) throw new Error("no script to render");
        const p: Project = {
          id: randomUUID(),
          topic: (ctx.topic ?? ctx.plan.title).slice(0, 2000),
          language: ctx.language ?? "vi",
          duration: ctx.duration ?? 30,
          mode: ctx.mode ?? "image",
          chat_model: ctx.chat_model ?? "",
          image_model: ctx.image_model ?? "",
          video_model: ctx.video_model ?? "",
          tts_model: ctx.tts_model ?? "",
          voice: ctx.voice ?? "alloy",
          image_size: ctx.image_size ?? "1024x1536",
          // The script is written: the project starts at the voice.
          step: "voice",
          status: "queued",
          error: null,
          plan: { ...ctx.plan, scenes: ctx.plan.scenes.map((s) => ({ narration: s.narration, visual: s.visual, kind: s.kind })) },
          created_at: now,
          updated_at: now,
        };
        this.d.store.insertProject(p);
        this.w.tag(p.id, run.workflow_id, ctx.instructions ?? "");
        this.d.kick?.();
        return { status: "waiting", ctx: { ...ctx, project_id: p.id }, project_id: p.id, note: "rendering" };
      }
      case "ai": {
        const answer = (await this.d.chat(String(c.chat_model), [{ role: "user", content: fill(String(c.prompt), ctx, caption) }], 0.7)).trim().slice(0, 4000);
        if (!answer) throw new Error("the chat model answered nothing");
        return { status: "done", ctx: { ...ctx, vars: { ...ctx.vars, [String(c.var)]: answer } }, note: short(answer) };
      }
      case "http":
        return this.http(run, n, ctx);
      case "condition": {
        const trigger = run.graph.nodes.find((x) => x.type === "trigger");
        const yes = test(c, ctx, new Date(now), validTz(String(trigger?.config.tz)) ? String(trigger?.config.tz) : DEFAULT_TZ);
        return { status: "done", ctx, port: yes ? "yes" : "no", note: yes ? "yes" : "no" };
      }
      case "delay":
        return { status: "waiting", ctx, wait_until: now + Number(c.minutes) * 60_000, note: null };
      case "review":
        if (!ctx.project_id) throw new Error("no clip to review");
        return { status: "waiting", ctx, project_id: ctx.project_id, note: "waiting for approval" };
      case "post": {
        if (!ctx.project_id) throw new Error("no clip to post");
        const channel = this.d.store.channel(String(c.channel_id));
        if (!channel) throw new Error("the channel is gone");
        const words = c.caption ? fill(String(c.caption), ctx, caption) : (ctx.vars.caption ?? "");
        const id = randomUUID();
        this.d.store.insertPublication({ id, project_id: ctx.project_id, channel_id: channel.id, status: "pending", scheduled_at: now, external_id: null, url: null, error: null, updated_at: now, caption: words.slice(0, 2200) || null });
        this.d.kick?.();
        return { status: "waiting", ctx, publication_id: id, note: `posting to ${channel.name}` };
      }
    }
  }

  /** The first topic of the live workflow's Topic step, taken off its list. */
  private takeTopic(run: Run, n: GNode): string | null {
    const w = this.w.get(run.workflow_id);
    const live = w?.graph.nodes.find((x) => x.id === n.id && x.type === "topic");
    const list = (live?.config.topics as string[] | undefined) ?? [];
    if (!w || !live || !list.length) return null;
    const [first, ...rest] = list as [string, ...string[]];
    live.config.topics = rest;
    this.w.save({ ...w, updated_at: this.now() });
    return first;
  }

  private async askTopic(run: Run, n: GNode): Promise<string> {
    const c = n.config;
    if (!c.prompt || !c.chat_model) throw new Error("no topic: the list is empty and there is no prompt");
    const titles = this.w.recentTitles(run.workflow_id);
    const messages: ChatMessage[] = [
      { role: "system", content: "You pick topics for short vertical videos. Answer with the topic alone: one line, no quotes, no numbering, in the language of the request." },
      { role: "user", content: [`Find one new topic about: ${String(c.prompt)}`, titles.length ? `Not one of these, already made:\n${titles.map((t) => `- ${t}`).join("\n")}` : ""].filter(Boolean).join("\n") },
    ];
    const answer = await this.d.chat(String(c.chat_model), messages, 0.9);
    const topic = answer.split("\n").map((l) => l.trim()).find(Boolean)?.replace(/^["'\-*\d.\s]+|["']$/g, "") ?? "";
    if (!topic) throw new Error("the chat model answered no topic");
    return topic.slice(0, 2000);
  }

  /** An HTTP step: the URL checked (https, not this machine or its network, by name and by address), then called. */
  private async http(run: Run, n: GNode, ctx: Ctx): Promise<Outcome> {
    const c = n.config;
    const url = String(c.url);
    const why = urlProblem(url);
    if (why && !this.d.http?.allowPrivate) throw new Error(why);
    if (!this.d.http?.allowPrivate) {
      const addrs = await lookup(new URL(url).hostname, { all: true }).catch(() => []);
      if (!addrs.length) throw new Error("the URL's host does not resolve");
      if (addrs.some((a) => privateHost(a.address))) throw new Error("the URL points at this machine or a private network");
    }
    const headers: Record<string, string> = { "user-agent": "xdev-clip-studio" };
    let auth: string | null = null;
    if (typeof c.auth_sealed === "string") {
      if (!this.d.open) throw new Error("the step's auth cannot be opened: CHANNELS_KEY is not set");
      auth = this.d.open(c.auth_sealed);
      headers.authorization = /\s/.test(auth) ? auth : `Bearer ${auth}`;
    }
    let body: string | undefined;
    if (c.method !== "GET") {
      body = c.body
        ? fill(String(c.body), ctx, caption)
        : JSON.stringify({
            workflow_id: run.workflow_id,
            run_id: run.id,
            topic: ctx.topic ?? null,
            title: ctx.plan?.title ?? null,
            description: ctx.plan?.description ?? null,
            hashtags: ctx.plan?.hashtags ?? [],
            language: ctx.language ?? null,
            video_url: ctx.video_url ?? null,
            cover_url: ctx.cover_url ?? null,
            post_urls: ctx.post_urls ?? [],
            vars: ctx.vars,
          });
      headers["content-type"] = /^\s*[[{]/.test(body) ? "application/json" : "text/plain; charset=utf-8";
    }
    let res: Response;
    try {
      res = await (this.d.http?.fetch ?? fetch)(url, { method: String(c.method), headers, body, redirect: "manual", signal: AbortSignal.timeout(this.d.http?.timeoutMs ?? 20_000) });
    } catch (e) {
      throw new Error(`could not reach ${new URL(url).host}: ${scrubText(message(e), auth)}`);
    }
    const text = scrubText((await res.text().catch(() => "")).slice(0, 4000), auth);
    if (!res.ok) throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
    const next: Ctx = c.var ? { ...ctx, vars: { ...ctx.vars, [String(c.var)]: text } } : ctx;
    return { status: "done", ctx: next, note: `HTTP ${res.status}` };
  }
}

/** A secret never shows in a note or an error kept in the database. */
function scrubText(text: string, secret: string | null): string {
  return secret && secret.length >= 6 ? text.split(secret).join("***") : text;
}
