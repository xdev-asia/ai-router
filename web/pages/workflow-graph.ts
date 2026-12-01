import type { IconName } from "@xdev-asia/ui";
import type { StringKey } from "../i18n";

/**
 * The console's side of a workflow graph (studio/src/graph.ts): the kinds of step, their ports and first settings,
 * the starting templates, and the pure edits the canvas makes. The studio checks the graph again on save.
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
export interface Issue {
  node: string | null;
  message: string;
}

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

/** The palette, in the order a clip is made. */
export const PALETTE: { group: StringKey; types: NodeType[] }[] = [
  { group: "wf.group.start", types: ["trigger", "topic"] },
  { group: "wf.group.make", types: ["script", "translate", "scenes", "voice", "render"] },
  { group: "wf.group.logic", types: ["ai", "condition", "delay", "http"] },
  { group: "wf.group.publish", types: ["review", "post"] },
];

export const NODE_ICON: Record<NodeType, IconName> = {
  trigger: "zap",
  topic: "list",
  script: "file-text",
  translate: "globe",
  scenes: "image",
  voice: "mic",
  render: "file-media",
  ai: "sparkle",
  http: "link",
  condition: "branch",
  delay: "clock",
  review: "eye",
  post: "send",
};

export const DEFAULT_TZ = "Asia/Ho_Chi_Minh";

export function defaultConfig(type: NodeType): Record<string, unknown> {
  switch (type) {
    case "trigger":
      return { times: [], days: [], tz: DEFAULT_TZ };
    case "topic":
      return { topics: [], prompt: "", chat_model: "" };
    case "script":
      return { chat_model: "", language: "vi", duration: 30, mode: "image", instructions: "" };
    case "translate":
      return { language: "en", chat_model: "" };
    case "scenes":
      return { image_model: "", image_size: "1024x1536", video_model: "" };
    case "voice":
      return { tts_model: "", voice: "alloy" };
    case "ai":
      return { chat_model: "", prompt: 'Write a short, catchy caption for a vertical video titled "{{title}}". End with {{hashtags}}.', var: "caption" };
    case "http":
      return { url: "", method: "POST", body: "", var: "" };
    case "condition":
      return { field: "language", var: "", op: "eq", value: "vi" };
    case "delay":
      return { minutes: 30 };
    case "post":
      return { channel_id: "", caption: "" };
    case "render":
    case "review":
      return {};
  }
}

/** Grid step of the canvas; templates lay steps out on it. */
const COL = 288;
const ROW = 168;

/** A free id for a new step of `type`: `script-2` when `script-1` is taken. */
export function newNodeId(g: Graph, type: NodeType): string {
  const taken = new Set(g.nodes.map((n) => n.id));
  for (let i = 1; ; i++) if (!taken.has(`${type}-${i}`)) return `${type}-${i}`;
}

export function addNode(g: Graph, type: NodeType, at: { x: number; y: number }): { graph: Graph; id: string } {
  const id = newNodeId(g, type);
  return { graph: { ...g, nodes: [...g.nodes, { id, type, x: Math.round(at.x), y: Math.round(at.y), config: defaultConfig(type) }] }, id };
}

/** A step and the edges that touch it. */
export function removeNode(g: Graph, id: string): Graph {
  return { nodes: g.nodes.filter((n) => n.id !== id), edges: g.edges.filter((e) => e.from !== id && e.to !== id) };
}

export function removeEdge(g: Graph, id: string): Graph {
  return { ...g, edges: g.edges.filter((e) => e.id !== id) };
}

export function moveNode(g: Graph, id: string, x: number, y: number): Graph {
  return { ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, x, y } : n)) };
}

export function setConfig(g: Graph, id: string, patch: Record<string, unknown>): Graph {
  return { ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, config: { ...n.config, ...patch } } : n)) };
}

export interface Connection {
  from: string;
  fromPort: string;
  to: string;
  toPort: string;
}

/** True when the edge would make a loop: `to` already leads back to `from`. */
export function wouldLoop(g: Graph, c: Connection): boolean {
  const next = new Map<string, string[]>();
  for (const e of g.edges) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const seen = new Set<string>();
  const stack = [c.to];
  while (stack.length) {
    const n = stack.pop()!;
    if (n === c.from) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(next.get(n) ?? []));
  }
  return false;
}

/** The studio's rules for an edge: output to input, one way into each step, no loop. */
export function canConnect(g: Graph, c: Connection): boolean {
  const a = g.nodes.find((n) => n.id === c.from);
  const b = g.nodes.find((n) => n.id === c.to);
  if (!a || !b || a === b) return false;
  if (!NODE_PORTS[a.type].outputs.includes(c.fromPort) || !NODE_PORTS[b.type].inputs.includes(c.toPort)) return false;
  if (g.edges.some((e) => e.to === c.to && e.toPort === c.toPort)) return false;
  return !wouldLoop(g, c);
}

export function connect(g: Graph, c: Connection): Graph {
  if (!canConnect(g, c)) return g;
  const taken = new Set(g.edges.map((e) => e.id));
  let i = g.edges.length + 1;
  while (taken.has(`e-${i}`)) i++;
  return { ...g, edges: [...g.edges, { id: `e-${i}`, ...c }] };
}

// ---- templates

export type TemplateId = "blank" | "review" | "languages" | "caption";
export const TEMPLATES: TemplateId[] = ["review", "languages", "caption", "blank"];

/** A graph to start from. Models and channels are left empty: the studio lists them as issues until picked. */
export function template(id: TemplateId): Graph {
  const nodes: GNode[] = [];
  const edges: GEdge[] = [];
  const put = (type: NodeType, col: number, row: number, config: Record<string, unknown> = {}, after?: string, port = "out"): string => {
    const nid = newNodeId({ nodes, edges }, type);
    nodes.push({ id: nid, type, x: col * COL, y: row * ROW, config: { ...defaultConfig(type), ...config } });
    if (after) edges.push({ id: `e-${edges.length + 1}`, from: after, fromPort: port, to: nid, toPort: "in" });
    return nid;
  };
  // Rows of four steps, so the canvas fits them at a readable size; a row goes on from the end of the one above.
  const trigger = put("trigger", 0, 0, { times: ["08:00"] });
  if (id === "blank") return { nodes, edges };
  const script = put("script", 2, 0, {}, put("topic", 1, 0, {}, trigger));
  const scenes = put("scenes", 3, 0, {}, script);
  const render = put("render", 1, 1, {}, put("voice", 0, 1, {}, scenes));
  if (id === "review") {
    put("post", 3, 1, {}, put("review", 2, 1, {}, render));
  } else if (id === "languages") {
    put("post", 3, 1, {}, put("review", 2, 1, {}, render));
    const en = put("translate", 0, 2, { language: "en" }, script);
    const renderEn = put("render", 3, 2, {}, put("voice", 2, 2, {}, put("scenes", 1, 2, {}, en)));
    put("post", 1, 3, {}, put("review", 0, 3, {}, renderEn));
  } else {
    const post = put("post", 0, 2, {}, put("ai", 3, 1, {}, put("review", 2, 1, {}, render)));
    put("http", 1, 2, {}, post);
  }
  return { nodes, edges };
}

/** The body the studio takes: an HTTP step's `auth_set` is the studio's to say, so it is not sent back. */
export function graphBody(g: Graph): Graph {
  return {
    nodes: g.nodes.map((n) => {
      if (n.type !== "http") return n;
      const { auth_set: _shown, ...config } = n.config;
      return { ...n, config };
    }),
    edges: g.edges,
  };
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** "8:00, 20:30" → ["08:00", "20:30"]; what is not a time is dropped and reported by `badTimes`. */
export const timesOf = (text: string) =>
  text
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => (/^\d:\d\d$/.test(x) ? `0${x}` : x));
export const badTimes = (text: string) => timesOf(text).some((x) => !HHMM.test(x));
export const validTimes = (text: string) => [...new Set(timesOf(text).filter((x) => HHMM.test(x)))].sort();
