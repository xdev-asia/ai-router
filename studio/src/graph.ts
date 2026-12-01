import type { Mode, Plan } from "./db.ts";

/**
 * A workflow is a graph of steps the owner draws in the console: a trigger, then steps joined by edges. Each step
 * has at most one way in, so a run is a tree: a step runs once, after the step before it, and hands what it knows
 * (the context) to every step joined to its output. A condition has two outputs, "yes" and "no".
 */

export type NodeType = "trigger" | "topic" | "script" | "translate" | "scenes" | "voice" | "render" | "ai" | "http" | "condition" | "delay" | "review" | "post";

export interface GNode {
  id: string;
  type: NodeType;
  x: number;
  y: number;
  config: Record<string, unknown>;
}

export interface GEdge {
  id: string;
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
}

export interface Graph {
  nodes: GNode[];
  edges: GEdge[];
}

/** The ports of each kind of step. */
export const NODE_PORTS: Record<NodeType, { inputs: string[]; outputs: string[] }> = {
  trigger: { inputs: [], outputs: ["out"] },
  topic: { inputs: ["in"], outputs: ["out"] },
  script: { inputs: ["in"], outputs: ["out"] },
  translate: { inputs: ["in"], outputs: ["out"] },
  scenes: { inputs: ["in"], outputs: ["out"] },
  voice: { inputs: ["in"], outputs: ["out"] },
  render: { inputs: ["in"], outputs: ["out"] },
  ai: { inputs: ["in"], outputs: ["out"] },
  http: { inputs: ["in"], outputs: ["out"] },
  condition: { inputs: ["in"], outputs: ["yes", "no"] },
  delay: { inputs: ["in"], outputs: ["out"] },
  review: { inputs: ["in"], outputs: ["out"] },
  post: { inputs: ["in"], outputs: ["out"] },
};
export const NODE_TYPES = Object.keys(NODE_PORTS) as NodeType[];

/** What a run knows as it goes down the graph. */
export interface Ctx {
  topic?: string;
  language?: "vi" | "en";
  duration?: number;
  mode?: Mode;
  chat_model?: string;
  instructions?: string;
  plan?: Plan;
  image_model?: string;
  image_size?: string;
  video_model?: string;
  tts_model?: string;
  voice?: string;
  project_id?: string;
  video_url?: string;
  cover_url?: string;
  post_urls?: string[];
  /** Words the AI and HTTP steps keep, by name, for later steps' templates ({{caption}}, {{var.x}}). */
  vars: Record<string, string>;
}

export const LIMITS = { nodes: 80, edges: 160 } as const;
const NODE_ID = /^[A-Za-z0-9_-]{1,40}$/;
export const VAR_NAME = /^[a-z][a-z0-9_]{0,30}$/;
export const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MODES: Mode[] = ["image", "video", "mixed"];
export const CONDITION_FIELDS = ["language", "weekday", "hour", "topic", "title", "var"] as const;
export const CONDITION_OPS = ["eq", "neq", "contains", "not_contains", "gt", "lt"] as const;

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : dflt;
};
const lang = (v: unknown): "vi" | "en" => (v === "en" ? "en" : "vi");

/**
 * A step's settings from the console's body, cleaned and clamped: unknown keys dropped, strings cut. Secrets are
 * not here: the HTTP step's `auth` is sealed by `workflowFrom` and kept as `auth_sealed`.
 */
export function configOf(type: NodeType, raw: Record<string, unknown>): Record<string, unknown> {
  switch (type) {
    case "trigger": {
      const times = (Array.isArray(raw.times) ? raw.times : []).filter((t): t is string => typeof t === "string" && HHMM.test(t));
      const days = [...new Set((Array.isArray(raw.days) ? raw.days : []).filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
      return { times: [...new Set(times)].sort(), days, tz: str(raw.tz, 64) || "Asia/Ho_Chi_Minh" };
    }
    case "topic":
      return {
        topics: (Array.isArray(raw.topics) ? raw.topics : []).flatMap((t) => (typeof t === "string" && t.trim() ? [t.trim().slice(0, 2000)] : [])).slice(0, 500),
        prompt: str(raw.prompt, 2000),
        chat_model: str(raw.chat_model),
      };
    case "script": {
      const mode = MODES.includes(raw.mode as Mode) ? (raw.mode as Mode) : "image";
      return { chat_model: str(raw.chat_model), language: lang(raw.language), duration: num(raw.duration, 10, 180, 30), mode, instructions: str(raw.instructions, 2000) };
    }
    case "translate":
      return { language: lang(raw.language), chat_model: str(raw.chat_model) };
    case "scenes":
      return { image_model: str(raw.image_model), image_size: /^\d{2,4}x\d{2,4}$/.test(str(raw.image_size)) ? str(raw.image_size) : "1024x1536", video_model: str(raw.video_model) };
    case "voice":
      return { tts_model: str(raw.tts_model), voice: str(raw.voice) || "alloy" };
    case "ai":
      return { chat_model: str(raw.chat_model), prompt: str(raw.prompt, 4000), var: VAR_NAME.test(str(raw.var, 31)) ? str(raw.var, 31) : "caption" };
    case "http":
      return {
        url: str(raw.url, 500),
        method: raw.method === "GET" ? "GET" : "POST",
        body: str(raw.body, 4000),
        var: VAR_NAME.test(str(raw.var, 31)) ? str(raw.var, 31) : "",
      };
    case "condition": {
      const field = (CONDITION_FIELDS as readonly string[]).includes(raw.field as string) ? (raw.field as string) : "language";
      const op = (CONDITION_OPS as readonly string[]).includes(raw.op as string) ? (raw.op as string) : "eq";
      return { field, var: field === "var" && VAR_NAME.test(str(raw.var, 31)) ? str(raw.var, 31) : "", op, value: str(raw.value, 200) };
    }
    case "delay":
      return { minutes: num(raw.minutes, 1, 7 * 24 * 60, 30) };
    case "post":
      return { channel_id: str(raw.channel_id, 64), caption: str(raw.caption, 2200) };
    case "render":
    case "review":
      return {};
  }
}

/** The graph in a body, or what is wrong with its shape. Settings that are missing are not wrong here: see `issuesOf`. */
export function graphFrom(raw: unknown): Graph | string {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!o || !Array.isArray(o.nodes) || !Array.isArray(o.edges)) return "graph: { nodes: [], edges: [] }";
  if (o.nodes.length > LIMITS.nodes) return `graph.nodes: at most ${LIMITS.nodes}`;
  if (o.edges.length > LIMITS.edges) return `graph.edges: at most ${LIMITS.edges}`;
  const nodes: GNode[] = [];
  const byId = new Map<string, GNode>();
  for (const n of o.nodes as unknown[]) {
    const r = n && typeof n === "object" ? (n as Record<string, unknown>) : {};
    const id = str(r.id, 41);
    if (!NODE_ID.test(id)) return "graph.nodes[].id: 1 to 40 letters, digits, - or _";
    if (byId.has(id)) return `graph.nodes: two nodes are called ${id}`;
    if (!NODE_TYPES.includes(r.type as NodeType)) return `graph.nodes[${id}].type: one of ${NODE_TYPES.join(", ")}`;
    const type = r.type as NodeType;
    const config = configOf(type, r.config && typeof r.config === "object" ? (r.config as Record<string, unknown>) : {});
    const node: GNode = { id, type, x: num(r.x, -100_000, 100_000, 0), y: num(r.y, -100_000, 100_000, 0), config };
    nodes.push(node);
    byId.set(id, node);
  }
  if (nodes.filter((n) => n.type === "trigger").length > 1) return "graph: one trigger at most";
  const edges: GEdge[] = [];
  const seen = new Set<string>();
  const taken = new Set<string>();
  for (const e of o.edges as unknown[]) {
    const r = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
    const edge: GEdge = { id: str(r.id, 41), from: str(r.from, 41), fromPort: str(r.fromPort, 20), to: str(r.to, 41), toPort: str(r.toPort, 20) };
    if (!NODE_ID.test(edge.id) || seen.has(edge.id)) return "graph.edges[].id: unique, 1 to 40 letters, digits, - or _";
    const a = byId.get(edge.from);
    const b = byId.get(edge.to);
    if (!a || !b) return `graph.edges[${edge.id}]: joins a node that is not in the graph`;
    if (a === b) return `graph.edges[${edge.id}]: a node cannot feed itself`;
    if (!NODE_PORTS[a.type].outputs.includes(edge.fromPort)) return `graph.edges[${edge.id}].fromPort: ${a.type} has outputs ${NODE_PORTS[a.type].outputs.join(", ")}`;
    if (!NODE_PORTS[b.type].inputs.includes(edge.toPort)) return `graph.edges[${edge.id}].toPort: ${b.type} has ${NODE_PORTS[b.type].inputs.length ? `input ${NODE_PORTS[b.type].inputs.join(", ")}` : "no input"}`;
    const into = `${edge.to}:${edge.toPort}`;
    if (taken.has(into)) return `graph.edges[${edge.id}]: ${edge.to} already has a step before it`;
    seen.add(edge.id);
    taken.add(into);
    edges.push(edge);
  }
  if (hasCycle(edges)) return "graph: the edges go round in a loop";
  return { nodes, edges };
}

function hasCycle(edges: GEdge[]): boolean {
  const next = new Map<string, string[]>();
  for (const e of edges) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const state = new Map<string, 1 | 2>();
  const visit = (n: string): boolean => {
    if (state.get(n) === 1) return true;
    if (state.get(n) === 2) return false;
    state.set(n, 1);
    for (const m of next.get(n) ?? []) if (visit(m)) return true;
    state.set(n, 2);
    return false;
  };
  return [...next.keys()].some(visit);
}

/** The steps before `id`, nearest first (each step has one way in, so this is a path). */
export function ancestors(g: Graph, id: string): GNode[] {
  const parent = new Map(g.edges.map((e) => [e.to, e.from]));
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const out: GNode[] = [];
  for (let p = parent.get(id); p && out.length <= g.nodes.length; p = parent.get(p)) {
    const n = byId.get(p);
    if (n) out.push(n);
  }
  return out;
}

export interface Issue {
  node: string | null;
  message: string;
}

/** What stops the graph from running, step by step. An empty list: it can run. */
export function issuesOf(g: Graph, channelExists: (id: string) => boolean): Issue[] {
  const out: Issue[] = [];
  const trigger = g.nodes.find((n) => n.type === "trigger");
  if (!trigger) out.push({ node: null, message: "add a trigger: where a run starts" });
  for (const n of g.nodes) {
    const c = n.config;
    const up = ancestors(g, n.id);
    const has = (t: NodeType) => up.some((a) => a.type === t);
    const say = (message: string) => out.push({ node: n.id, message });
    if (n.type !== "trigger" && up.at(-1)?.type !== "trigger") say("not joined to the trigger");
    const script = up.find((a) => a.type === "script");
    switch (n.type) {
      case "topic":
        if (!(c.topics as string[]).length && !(c.prompt && c.chat_model)) say("add topics, or a prompt and a chat model to find them");
        break;
      case "script":
        if (!c.chat_model) say("pick the chat model that writes the script");
        if (!has("topic")) say("needs a Topic step before it");
        break;
      case "translate":
        if (!script) say("needs a Script step before it");
        break;
      case "scenes":
        if (!c.image_model) say("pick an image model");
        if (!script) say("needs a Script step before it");
        else if (script.config.mode !== "image" && !c.video_model) say("the script makes video scenes: pick a video model");
        break;
      case "voice":
        if (!c.tts_model) say("pick a voice model");
        if (!script) say("needs a Script step before it");
        break;
      case "render":
        if (!script) say("needs a Script step before it");
        if (!has("scenes")) say("needs a Scenes step before it");
        break;
      case "ai":
        if (!c.chat_model) say("pick a chat model");
        if (!c.prompt) say("write the prompt");
        break;
      case "http": {
        const why = urlProblem(String(c.url));
        if (why) say(why);
        break;
      }
      case "condition":
        if (c.field === "var" && !c.var) say("name the value to compare");
        if ((c.op === "gt" || c.op === "lt") && !Number.isFinite(Number(c.value))) say("compare with a number");
        break;
      case "review":
        if (!has("render")) say("needs a Render step before it");
        break;
      case "post":
        if (!c.channel_id) say("pick a channel");
        else if (!channelExists(String(c.channel_id))) say("the channel is gone: pick another");
        if (!has("render")) say("needs a Render step before it");
        break;
    }
  }
  return out;
}

/** Why an HTTP step's URL is refused, or null. Only https, and not to this machine or its network by name. */
export function urlProblem(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "the URL is not valid";
  }
  if (u.protocol !== "https:") return "the URL must start with https://";
  if (u.username || u.password) return "put credentials in the auth field, not the URL";
  if (privateHost(u.hostname)) return "the URL points at this machine or a private network";
  return null;
}

/** A host name or address on this machine or a private network. */
export function privateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".") && !h.includes(":")) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (h.includes(":")) {
    if (h === "::" || h === "::1") return true;
    if (/^f[cd]/.test(h) || /^fe[89ab]/.test(h)) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return privateHost(mapped[1]!);
  }
  return false;
}

// ---- templates

/** `{{name}}` in a template: topic, title, description, hashtags, caption, language, video_url, cover_url, post_url, date, or a value an earlier step kept ({{name}} or {{var.name}}). Unknown names are empty. */
export function fill(tpl: string, ctx: Ctx, defaultCaption: (plan: Plan) => string): string {
  const p = ctx.plan;
  const values: Record<string, string> = {
    topic: ctx.topic ?? "",
    title: p?.title ?? "",
    description: p?.description ?? "",
    hashtags: (p?.hashtags ?? []).map((h) => `#${h}`).join(" "),
    caption: ctx.vars.caption ?? (p ? defaultCaption(p) : ""),
    language: ctx.language ?? "",
    video_url: ctx.video_url ?? "",
    cover_url: ctx.cover_url ?? "",
    post_url: ctx.post_urls?.at(-1) ?? "",
    date: new Date().toISOString().slice(0, 10),
    script: (p?.scenes ?? []).map((s) => s.narration).join("\n"),
  };
  return tpl.replace(/\{\{\s*(var\.)?([a-z][a-z0-9_]*)\s*\}\}/g, (_m, isVar: string | undefined, name: string) => (isVar ? ctx.vars[name] : (ctx.vars[name] ?? values[name])) ?? "");
}

/** A condition step's answer. Text compares without case; `gt` and `lt` compare numbers. */
export function test(c: Record<string, unknown>, ctx: Ctx, now: Date, tz: string): boolean {
  const local = (opt: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { timeZone: tz, ...opt }).format(now);
  const field = String(c.field);
  const actual =
    field === "language"
      ? (ctx.language ?? "")
      : field === "weekday"
        ? String(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(local({ weekday: "short" })))
        : field === "hour"
          ? String(Number(local({ hour: "2-digit", hourCycle: "h23" })))
          : field === "topic"
            ? (ctx.topic ?? "")
            : field === "title"
              ? (ctx.plan?.title ?? "")
              : (ctx.vars[String(c.var)] ?? "");
  const a = actual.toLowerCase().trim();
  const b = String(c.value ?? "").toLowerCase().trim();
  switch (c.op) {
    case "neq":
      return a !== b;
    case "contains":
      return a.includes(b);
    case "not_contains":
      return !a.includes(b);
    case "gt":
      return Number(actual) > Number(c.value);
    case "lt":
      return Number(actual) < Number(c.value);
    default:
      return a === b;
  }
}
