import { randomUUID } from "node:crypto";
import type { ChatMessage } from "./ai-router.ts";
import type { Mode, Project, Store } from "./db.ts";

/**
 * Workflows: a named recipe that makes clips and posts them, run by hand or on a schedule. Each run takes the next
 * topic of its list (or asks the chat model for one), makes a project with the workflow's settings, and when the
 * clip is rendered posts it to the workflow's channels, or waits for the owner to approve it (`review`).
 */

export interface ClipSettings {
  language: "vi" | "en";
  duration: number;
  mode: Mode;
  chat_model: string;
  image_model: string;
  video_model: string;
  tts_model: string;
  voice: string;
  image_size: string;
  /** Extra words for the script writer: tone, audience, format. */
  instructions: string;
}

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
  settings: ClipSettings;
  /** Topics waiting their turn; a run takes the first. */
  topics: string[];
  /** When the list is empty: what the chat model is asked to find a topic about. Empty: the run fails. */
  topic_prompt: string;
  schedule: Schedule;
  /** True: a rendered clip waits for approval; false: it is posted at once (after `publish_delay_min`). */
  review: boolean;
  channels: string[];
  publish_delay_min: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workflow (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL, settings TEXT NOT NULL, topics TEXT NOT NULL,
  topic_prompt TEXT NOT NULL, schedule TEXT NOT NULL, review INTEGER NOT NULL, channels TEXT NOT NULL,
  publish_delay_min INTEGER NOT NULL, next_run_at INTEGER, last_run_at INTEGER, last_error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_due ON workflow (enabled, next_run_at);
`;

type Row = Record<string, unknown>;
const json = <T>(v: unknown, fallback: T): T => {
  try {
    return typeof v === "string" ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const workflowOf = (r: Row): Workflow => ({
  id: String(r.id),
  name: String(r.name),
  enabled: r.enabled === 1,
  settings: json<ClipSettings>(r.settings, {} as ClipSettings),
  topics: json<string[]>(r.topics, []),
  topic_prompt: String(r.topic_prompt ?? ""),
  schedule: json<Schedule>(r.schedule, { times: [], days: [], tz: DEFAULT_TZ }),
  review: r.review === 1,
  channels: json<string[]>(r.channels, []),
  publish_delay_min: Number(r.publish_delay_min ?? 0),
  next_run_at: r.next_run_at === null ? null : Number(r.next_run_at),
  last_run_at: r.last_run_at === null ? null : Number(r.last_run_at),
  last_error: r.last_error === null ? null : String(r.last_error),
  created_at: Number(r.created_at),
  updated_at: Number(r.updated_at),
});

export const DEFAULT_TZ = "Asia/Ho_Chi_Minh";

/** The workflow table, and the two project columns a workflow needs, on the studio's database. */
export class Workflows {
  constructor(private store: Store) {
    store.db.exec(SCHEMA);
    const cols = new Set((store.db.prepare("PRAGMA table_info(project)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("workflow_id")) store.db.exec("ALTER TABLE project ADD COLUMN workflow_id TEXT");
    if (!cols.has("instructions")) store.db.exec("ALTER TABLE project ADD COLUMN instructions TEXT");
  }
  list(): Workflow[] {
    return (this.store.db.prepare("SELECT * FROM workflow ORDER BY created_at").all() as Row[]).map(workflowOf);
  }
  get(id: string): Workflow | null {
    const r = this.store.db.prepare("SELECT * FROM workflow WHERE id = ?").get(id) as Row | undefined;
    return r ? workflowOf(r) : null;
  }
  save(w: Workflow): void {
    this.store.db
      .prepare(
        `INSERT INTO workflow (id, name, enabled, settings, topics, topic_prompt, schedule, review, channels, publish_delay_min, next_run_at, last_run_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, settings = excluded.settings, topics = excluded.topics,
           topic_prompt = excluded.topic_prompt, schedule = excluded.schedule, review = excluded.review, channels = excluded.channels,
           publish_delay_min = excluded.publish_delay_min, next_run_at = excluded.next_run_at, last_run_at = excluded.last_run_at,
           last_error = excluded.last_error, updated_at = excluded.updated_at`,
      )
      .run(
        w.id,
        w.name,
        w.enabled ? 1 : 0,
        JSON.stringify(w.settings),
        JSON.stringify(w.topics),
        w.topic_prompt,
        JSON.stringify(w.schedule),
        w.review ? 1 : 0,
        JSON.stringify(w.channels),
        w.publish_delay_min,
        w.next_run_at,
        w.last_run_at,
        w.last_error,
        w.created_at,
        w.updated_at,
      );
  }
  delete(id: string): void {
    this.store.db.prepare("UPDATE project SET workflow_id = NULL WHERE workflow_id = ?").run(id);
    this.store.db.prepare("DELETE FROM workflow WHERE id = ?").run(id);
  }
  due(now: number): Workflow[] {
    return (this.store.db.prepare("SELECT * FROM workflow WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at").all(now) as Row[]).map(workflowOf);
  }
  /** The projects a workflow made, newest first. */
  projectIds(id: string, limit = 20): string[] {
    return (this.store.db.prepare("SELECT id FROM project WHERE workflow_id = ? ORDER BY created_at DESC LIMIT ?").all(id, limit) as { id: string }[]).map((r) => r.id);
  }
  workflowOfProject(projectId: string): string | null {
    const r = this.store.db.prepare("SELECT workflow_id FROM project WHERE id = ?").get(projectId) as { workflow_id: string | null } | undefined;
    return r?.workflow_id ?? null;
  }
  instructionsOf(projectId: string): string {
    const r = this.store.db.prepare("SELECT instructions FROM project WHERE id = ?").get(projectId) as { instructions: string | null } | undefined;
    return r?.instructions ?? "";
  }
  tag(projectId: string, workflowId: string | null, instructions: string): void {
    this.store.db.prepare("UPDATE project SET workflow_id = ?, instructions = ? WHERE id = ?").run(workflowId, instructions || null, projectId);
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

// ---- input

const MODES: Mode[] = ["image", "video", "mixed"];

/** A workflow from the console's body, or what is wrong with it. `old` keeps the run state of an existing one. */
export function workflowFrom(b: unknown, old: Workflow | null, channelExists: (id: string) => boolean, now: number): Workflow | string {
  const o = b && typeof b === "object" ? (b as Record<string, unknown>) : {};
  const s = o.settings && typeof o.settings === "object" ? (o.settings as Record<string, unknown>) : {};
  const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const name = str(o.name, 80);
  if (!name) return "name: what to call the workflow";
  const mode = MODES.includes(s.mode as Mode) ? (s.mode as Mode) : "image";
  const settings: ClipSettings = {
    language: s.language === "en" ? "en" : "vi",
    duration: Math.max(10, Math.min(180, Number(s.duration) || 30)),
    mode,
    chat_model: str(s.chat_model),
    image_model: str(s.image_model),
    video_model: mode === "image" ? "" : str(s.video_model),
    tts_model: str(s.tts_model),
    voice: str(s.voice) || "alloy",
    image_size: /^\d+x\d+$/.test(str(s.image_size)) ? str(s.image_size) : "1024x1536",
    instructions: str(s.instructions, 2000),
  };
  if (!settings.chat_model) return "settings.chat_model: the model that writes the script";
  if (!settings.image_model) return "settings.image_model: the model that draws the scenes (also the fallback of video scenes)";
  if (mode !== "image" && !settings.video_model) return "settings.video_model: needed for video or mixed clips";
  const topics = (Array.isArray(o.topics) ? o.topics : []).flatMap((t) => (typeof t === "string" && t.trim() ? [t.trim().slice(0, 2000)] : [])).slice(0, 500);
  const sc = o.schedule && typeof o.schedule === "object" ? (o.schedule as Record<string, unknown>) : {};
  const times = (Array.isArray(sc.times) ? sc.times : []).filter((t): t is string => typeof t === "string" && HHMM.test(t));
  if (Array.isArray(sc.times) && times.length !== sc.times.length) return "schedule.times: HH:MM, 00:00 to 23:59";
  const days = [...new Set((Array.isArray(sc.days) ? sc.days : []).filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  const tz = str(sc.tz, 64) || DEFAULT_TZ;
  if (!validTz(tz)) return "schedule.tz: an IANA time zone, such as Asia/Ho_Chi_Minh";
  const channels = [...new Set((Array.isArray(o.channels) ? o.channels : []).filter((c): c is string => typeof c === "string"))];
  const missing = channels.find((c) => !channelExists(c));
  if (missing) return `channels: no channel ${missing}`;
  const review = o.review !== false;
  if (!review && !channels.length) return "channels: posting without review needs at least one channel";
  const schedule: Schedule = { times: [...new Set(times)].sort(), days, tz };
  const enabled = o.enabled !== false;
  return {
    id: old?.id ?? randomUUID(),
    name,
    enabled,
    settings,
    topics,
    topic_prompt: str(o.topic_prompt, 2000),
    schedule,
    review,
    channels,
    publish_delay_min: Math.max(0, Math.min(7 * 24 * 60, Math.round(Number(o.publish_delay_min) || 0))),
    next_run_at: enabled ? nextRun(schedule, now) : null,
    last_run_at: old?.last_run_at ?? null,
    last_error: old?.last_error ?? null,
    created_at: old?.created_at ?? now,
    updated_at: now,
  };
}

// ---- a run

/** The question that finds a new topic: the workflow's prompt, and the titles it already made so as not to repeat. */
export function topicPrompt(w: Workflow, recentTitles: string[]): ChatMessage[] {
  const lang = w.settings.language === "vi" ? "Vietnamese" : "English";
  return [
    { role: "system", content: "You pick topics for short vertical videos. Answer with the topic alone: one line, no quotes, no numbering." },
    {
      role: "user",
      content: [
        `Find one new topic for a ${w.settings.duration}-second clip, written in ${lang}, about: ${w.topic_prompt}`,
        recentTitles.length ? `Not one of these, already made:\n${recentTitles.slice(0, 30).map((t) => `- ${t}`).join("\n")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    },
  ];
}

/** A project for one run of `w` about `topic`: the workflow's settings, queued. */
export function projectFor(w: Workflow, topic: string, now: number): Project {
  const s = w.settings;
  return {
    id: randomUUID(),
    topic: topic.slice(0, 2000),
    language: s.language,
    duration: s.duration,
    mode: s.mode,
    chat_model: s.chat_model,
    image_model: s.image_model,
    video_model: s.video_model,
    tts_model: s.tts_model,
    voice: s.voice,
    image_size: s.image_size,
    step: "script",
    status: "queued",
    error: null,
    plan: null,
    created_at: now,
    updated_at: now,
  };
}

export interface RunnerDeps {
  store: Store;
  workflows: Workflows;
  /** Asks the chat model (ai-router.ts `chat`). */
  chat: (model: string, messages: ChatMessage[]) => Promise<string>;
  /** Wakes the queue after a project or a publication is added. */
  kick?: () => void;
  log?: (m: string) => void;
  now?: () => number;
}

/** Runs workflows: by hand, when their time comes, and their posting once a clip is rendered. */
export class WorkflowRunner {
  private busy = new Set<string>();
  constructor(private d: RunnerDeps) {}
  private now = () => (this.d.now ?? Date.now)();

  /** One run: a topic (given, the next of the list, or asked of the model), then a queued project. */
  async run(id: string, topic?: string): Promise<Project> {
    const w = this.d.workflows.get(id);
    if (!w) throw new Error(`no workflow ${id}`);
    if (this.busy.has(id)) throw new Error("this workflow is already starting a run");
    this.busy.add(id);
    const now = this.now();
    try {
      let next = topic?.trim() ?? "";
      let topics = w.topics;
      if (!next && topics.length) [next, ...topics] = topics as [string, ...string[]];
      if (!next && w.topic_prompt) {
        const titles = this.d.workflows.projectIds(id, 30).flatMap((pid) => {
          const p = this.d.store.project(pid);
          return p?.plan?.title ? [p.plan.title] : p ? [p.topic] : [];
        });
        next = (await this.d.chat(w.settings.chat_model, topicPrompt(w, titles))).split("\n").map((l) => l.trim()).find(Boolean)?.replace(/^["'\-*\d.\s]+|["']$/g, "") ?? "";
        if (!next) throw new Error("the chat model answered no topic");
      }
      if (!next) throw new Error("no topic: the list is empty and there is no topic prompt");
      const p = projectFor(w, next, now);
      this.d.store.insertProject(p);
      this.d.workflows.tag(p.id, w.id, w.settings.instructions);
      this.d.workflows.save({ ...w, topics, last_run_at: now, last_error: null, next_run_at: w.enabled ? nextRun(w.schedule, now) : null, updated_at: now });
      this.d.kick?.();
      return { ...p, workflow_id: w.id, instructions: w.settings.instructions || null };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.d.workflows.save({ ...w, last_run_at: now, last_error: message.slice(0, 300), next_run_at: w.enabled ? nextRun(w.schedule, now) : null, updated_at: now });
      throw e;
    } finally {
      this.busy.delete(id);
    }
  }

  /** The workflows whose time has come; each starts one run. A failure is noted on it, and its next time set. */
  async tick(): Promise<void> {
    for (const w of this.d.workflows.due(this.now())) {
      try {
        await this.run(w.id);
      } catch (e) {
        this.d.log?.(`workflow ${w.id} failed to start: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  /** A rendered clip of a workflow that does not wait for review: posted to its channels (after its delay). */
  rendered(projectId: string): number {
    const wid = this.d.workflows.workflowOfProject(projectId);
    const w = wid ? this.d.workflows.get(wid) : null;
    if (!w || w.review) return 0;
    return this.publish(projectId, w, this.now() + w.publish_delay_min * 60_000);
  }

  /** The owner approved a clip that waited: posted to its workflow's channels now. */
  approve(projectId: string): number {
    const wid = this.d.workflows.workflowOfProject(projectId);
    const w = wid ? this.d.workflows.get(wid) : null;
    if (!w) throw new Error("this clip was not made by a workflow");
    const p = this.d.store.project(projectId);
    if (p?.status !== "done") throw new Error("the clip is not rendered yet");
    return this.publish(projectId, w, this.now());
  }

  private publish(projectId: string, w: Workflow, at: number): number {
    const already = new Set(this.d.store.publications(projectId).map((x) => x.channel_id));
    let n = 0;
    for (const channel of w.channels) {
      if (already.has(channel) || !this.d.store.channel(channel)) continue;
      this.d.store.insertPublication({ id: randomUUID(), project_id: projectId, channel_id: channel, status: "pending", scheduled_at: at, external_id: null, url: null, error: null, updated_at: this.now() });
      n++;
    }
    if (n) this.d.kick?.();
    return n;
  }
}
