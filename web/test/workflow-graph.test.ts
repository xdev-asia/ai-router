import { describe, expect, it } from "vitest";
import { NODE_PORTS, TEMPLATES, addNode, badTimes, canConnect, connect, graphBody, newNodeId, removeNode, template, validTimes, wouldLoop, type Graph } from "../pages/workflow-graph";

describe("workflow graph edits", () => {
  it("adds steps with free ids and their first settings", () => {
    let g: Graph = { nodes: [], edges: [] };
    g = addNode(g, "script", { x: 10.4, y: 20.6 }).graph;
    const r = addNode(g, "script", { x: 0, y: 0 });
    expect(r.id).toBe("script-2");
    expect(r.graph.nodes[0]).toMatchObject({ id: "script-1", x: 10, y: 21, config: { language: "vi", duration: 30, mode: "image" } });
    expect(newNodeId(r.graph, "post")).toBe("post-1");
  });

  it("joins an output to a free input, never into a loop, and removes a step with its edges", () => {
    let g: Graph = { nodes: [], edges: [] };
    for (const t of ["trigger", "ai", "condition", "delay"] as const) g = addNode(g, t, { x: 0, y: 0 }).graph;
    g = connect(g, { from: "trigger-1", fromPort: "out", to: "ai-1", toPort: "in" });
    g = connect(g, { from: "ai-1", fromPort: "out", to: "condition-1", toPort: "in" });
    expect(g.edges).toHaveLength(2);
    // The input of ai-1 is taken; a trigger has no input; a condition goes out of yes or no.
    expect(canConnect(g, { from: "delay-1", fromPort: "out", to: "ai-1", toPort: "in" })).toBe(false);
    expect(canConnect(g, { from: "ai-1", fromPort: "out", to: "trigger-1", toPort: "in" })).toBe(false);
    expect(canConnect(g, { from: "condition-1", fromPort: "out", to: "delay-1", toPort: "in" })).toBe(false);
    expect(canConnect(g, { from: "condition-1", fromPort: "yes", to: "delay-1", toPort: "in" })).toBe(true);
    g = connect(g, { from: "condition-1", fromPort: "yes", to: "delay-1", toPort: "in" });
    expect(wouldLoop(g, { from: "delay-1", fromPort: "out", to: "ai-1", toPort: "in" })).toBe(true);
    expect(connect(g, { from: "condition-1", fromPort: "yes", to: "delay-1", toPort: "in" })).toBe(g);
    const without = removeNode(g, "ai-1");
    expect(without.nodes.map((n) => n.id)).toEqual(["trigger-1", "condition-1", "delay-1"]);
    expect(without.edges.map((e) => [e.from, e.to])).toEqual([["condition-1", "delay-1"]]);
  });

  it("starts from templates the studio accepts: one trigger, one way into each step, ports that exist", () => {
    for (const id of TEMPLATES) {
      const g = template(id);
      expect(g.nodes.filter((n) => n.type === "trigger")).toHaveLength(1);
      const ins = g.edges.map((e) => `${e.to}:${e.toPort}`);
      expect(new Set(ins).size).toBe(ins.length);
      for (const e of g.edges) {
        const a = g.nodes.find((n) => n.id === e.from)!;
        const b = g.nodes.find((n) => n.id === e.to)!;
        expect(NODE_PORTS[a.type].outputs).toContain(e.fromPort);
        expect(NODE_PORTS[b.type].inputs).toContain(e.toPort);
      }
    }
    expect(template("languages").nodes.filter((n) => n.type === "render")).toHaveLength(2);
    expect(template("caption").nodes.map((n) => n.type)).toContain("http");
  });

  it("sends an HTTP step's new auth, not the studio's auth_set", () => {
    const g: Graph = { nodes: [{ id: "h", type: "http", x: 0, y: 0, config: { url: "https://x.example", auth_set: true, auth: "tok" } }], edges: [] };
    expect(graphBody(g).nodes[0]!.config).toEqual({ url: "https://x.example", auth: "tok" });
  });

  it("reads times as typed", () => {
    expect(validTimes("8:00, 20:30 20:30")).toEqual(["08:00", "20:30"]);
    expect(badTimes("8:00, 25:00")).toBe(true);
    expect(badTimes("")).toBe(false);
  });
});
