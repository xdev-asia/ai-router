import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  Banner,
  Button,
  Card,
  Checkbox,
  Combobox,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  IconButton,
  NODE_EDITOR,
  NODE_EDITOR_MIME,
  NodeEditor,
  Segmented,
  Select,
  Skeleton,
  Stack,
  StatusDot,
  Switch,
  Textarea,
  type DataTableColumn,
  type NodeEditorHandle,
  type NodeEditorNode,
} from "@xdev-asia/ui";
import { ApiError, api, useLoad } from "../api";
import { t, useLang, type StringKey } from "../i18n";
import { useNotify } from "../notify";
import { ui } from "../ui-labels";
import {
  NODE_ICON,
  NODE_PORTS,
  PALETTE,
  TEMPLATES,
  addNode,
  badTimes,
  canConnect,
  connect,
  graphBody,
  moveNode,
  removeEdge,
  removeNode,
  setConfig,
  template,
  validTimes,
  type GNode,
  type Graph,
  type Issue,
  type NodeType,
  type TemplateId,
} from "./workflow-graph";

/**
 * Clip workflows: a graph of steps the owner draws (studio/src/graph.ts). The list shows each workflow and its last
 * run; the editor is a canvas (drag steps from the palette, join an output to an input), the selected step's
 * settings beside it, and the runs under it, each of which can be shown on the canvas step by step.
 */

const BASE = "/studio/api";

export interface WorkflowSummary {
  id: string;
  name: string;
  enabled: boolean;
  schedule: { times: string[]; days: number[]; tz: string };
  steps: number;
  issues: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_error: string | null;
  last_run: { id: string; status: RunStatus; topic: string | null; created_at: number } | null;
}

export interface Workflow extends Omit<WorkflowSummary, "steps" | "issues" | "last_run"> {
  graph: Graph;
  issues: Issue[];
}

type RunStatus = "running" | "done" | "failed";
type TaskStatus = "ready" | "running" | "waiting" | "done" | "failed" | "stopped";

export interface RunTask {
  id: string;
  node_id: string;
  node_type: NodeType;
  status: TaskStatus;
  port: string | null;
  note: string | null;
  error: string | null;
  project_id: string | null;
  wait_until: number | null;
  created_at: number;
}

export interface Run {
  id: string;
  status: RunStatus;
  topic: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
  tasks: RunTask[];
}

interface Channel {
  id: string;
  kind: string;
  name: string;
}

const errorText = (e: unknown) => (e instanceof ApiError ? (e.detail ?? (e.code && !/^\d+$/.test(e.code) ? e.code : t("error.generic"))) : t("error.generic"));
const when = (ms: number | null, lang: string) => (ms ? new Date(ms).toLocaleString(lang === "vi" ? "vi-VN" : "en-US", { dateStyle: "short", timeStyle: "short" }) : "—");
const DAY_KEYS: StringKey[] = ["wf.day.0", "wf.day.1", "wf.day.2", "wf.day.3", "wf.day.4", "wf.day.5", "wf.day.6"];
const RUN_TONE: Record<RunStatus, "ok" | "danger" | "accent"> = { done: "ok", failed: "danger", running: "accent" };

/** "08:00, 20:30 · Mon, Wed" or "By hand". */
export function scheduleText(s: { times: string[]; days: number[] }): string {
  if (!s.times.length) return t("wf.byHand");
  const days = s.days.length ? ` · ${s.days.map((d) => t(DAY_KEYS[d]!)).join(", ")}` : "";
  return `${s.times.join(", ")}${days}`;
}

export const nodeName = (type: NodeType) => t(`wf.node.${type}` as StringKey);

/** The second line of a step on the canvas: what it is set to, in a few words. */
export function nodeDetail(n: GNode, channels: Channel[]): string {
  const c = n.config;
  const s = (k: string) => String(c[k] ?? "");
  switch (n.type) {
    case "trigger":
      return scheduleText({ times: (c.times as string[]) ?? [], days: (c.days as number[]) ?? [] });
    case "topic": {
      const left = ((c.topics as string[]) ?? []).length;
      return left ? t("wf.topicsLeft", { n: String(left) }) : s("prompt") ? t("wf.topicsAi") : t("wf.detail.none");
    }
    case "script":
      return [s("chat_model") || t("wf.detail.noModel"), `${s("duration")}s`, s("language").toUpperCase()].join(" · ");
    case "translate":
      return t(s("language") === "en" ? "wf.lang.en" : "wf.lang.vi");
    case "scenes":
      return s("image_model") || t("wf.detail.noModel");
    case "voice":
      return s("tts_model") ? `${s("tts_model")} · ${s("voice")}` : t("wf.detail.noModel");
    case "render":
      return t("wf.detail.render");
    case "ai":
      return `{{${s("var")}}} · ${s("chat_model") || t("wf.detail.noModel")}`;
    case "http":
      try {
        return `${s("method")} ${new URL(s("url")).host}`;
      } catch {
        return t("wf.detail.noUrl");
      }
    case "condition":
      return `${s("field") === "var" ? s("var") : t(`wf.field.${s("field")}` as StringKey)} ${t(`wf.op.${s("op")}` as StringKey)} ${s("value")}`;
    case "delay":
      return t("wf.detail.minutes", { n: s("minutes") });
    case "review":
      return t("wf.detail.review");
    case "post":
      return channels.find((x) => x.id === s("channel_id"))?.name ?? t("wf.detail.noChannel");
  }
}

const TASK_STATE: Record<TaskStatus, NodeEditorNode["state"]> = { ready: "running", running: "running", waiting: "waiting", done: "done", stopped: "done", failed: "failed" };

/** The canvas's nodes: the graph's steps, with a run's state on them when one is shown. */
export function editorNodes(g: Graph, issues: Issue[], channels: Channel[], run: Run | null): NodeEditorNode[] {
  const tasks = new Map(run?.tasks.map((x) => [x.node_id, x]) ?? []);
  return g.nodes.map((n) => {
    const task = tasks.get(n.id);
    const problems = issues.filter((i) => i.node === n.id);
    const detail = task
      ? `${t(`wf.task.${task.status}` as StringKey)}${task.error ? `: ${task.error}` : task.note ? `: ${task.note}` : ""}`
      : problems.length
        ? problems[0]!.message
        : nodeDetail(n, channels);
    return {
      id: n.id,
      x: n.x,
      y: n.y,
      title: nodeName(n.type),
      detail,
      icon: NODE_ICON[n.type],
      inputs: NODE_PORTS[n.type].inputs.map((id) => ({ id })),
      outputs: NODE_PORTS[n.type].outputs.map((id) => ({ id, label: n.type === "condition" ? t(id === "yes" ? "wf.port.yes" : "wf.port.no") : undefined })),
      state: run ? (task ? TASK_STATE[task.status] : "idle") : undefined,
      invalid: !run && problems.length > 0,
    };
  });
}

// ---- the list

/** The list: each workflow with its schedule, its steps, what stops it, its last and next run; run now, on and off. */
export function WorkflowsPanel({ connected }: { connected: boolean }) {
  const [lang] = useLang();
  const notify = useNotify();
  const [list, reload] = useLoad<{ workflows: WorkflowSummary[] }>(`${BASE}/workflows`);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function act(id: string, f: () => Promise<void>) {
    setBusy(id);
    setError(null);
    try {
      await f();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      reload();
    }
  }
  const runNow = (w: WorkflowSummary) =>
    act(w.id, async () => {
      await api(`${BASE}/workflows/${w.id}/run`, { body: {} });
      notify(t("wf.started", { name: w.name }));
    });
  const toggle = (w: WorkflowSummary) =>
    act(w.id, async () => {
      const { workflow } = await api<{ workflow: Workflow }>(`${BASE}/workflows/${w.id}`);
      await api(`${BASE}/workflows/${w.id}`, { method: "PUT", body: { name: workflow.name, enabled: !w.enabled, graph: graphBody(workflow.graph) } });
    });

  const columns: DataTableColumn<WorkflowSummary>[] = [
    { key: "name", header: t("wf.name"), cell: (w) => <a href={`#/clips/workflows/${w.id}`}>{w.name}</a> },
    { key: "schedule", header: t("wf.schedule"), cell: (w) => scheduleText(w.schedule) },
    {
      key: "steps",
      header: t("wf.steps"),
      hideNarrow: true,
      cell: (w) => (w.issues ? <StatusDot tone="warn" label={t("wf.issuesCount", { n: String(w.issues) })} /> : t("wf.stepsCount", { n: String(w.steps) })),
    },
    {
      key: "last",
      header: t("wf.lastRun"),
      hideNarrow: true,
      cell: (w) => (w.last_run ? <StatusDot tone={RUN_TONE[w.last_run.status]} label={`${t(`wf.run.${w.last_run.status}` as StringKey)} · ${w.last_run.topic ?? "—"}`} /> : t("wf.noRuns")),
    },
    {
      key: "next",
      header: t("wf.next"),
      cell: (w) => (w.last_error ? <StatusDot tone="danger" label={t("wf.lastError", { error: w.last_error })} /> : when(w.enabled ? w.next_run_at : null, lang)),
    },
    {
      key: "actions",
      header: "",
      width: "min",
      sticky: "end",
      cell: (w) => (
        <span className="clips-row-actions">
          <Switch aria-label={t("wf.enabled", { name: w.name })} checked={w.enabled} disabled={busy !== null} onChange={() => void toggle(w)} />
          <IconButton icon="play" label={t("wf.runNow", { name: w.name })} disabled={busy !== null || !connected || w.issues > 0} onClick={() => void runNow(w)} />
        </span>
      ),
    },
  ];

  return (
    <Card
      title={t("wf.title")}
      subtitle={t("wf.subtitle")}
      headingLevel={2}
      actions={
        <Button icon="plus" href="#/clips/workflows/new">
          {t("wf.new")}
        </Button>
      }
    >
      <Stack gap={3}>
        {error && <Banner tone="danger" title={error} />}
        {list.status === "loading" && <Skeleton lines={3} announce labels={{ loading: t("loading") }} />}
        {list.status === "error" && <Banner tone="danger" title={t("error.load")} action={<Button onClick={reload}>{t("common.retry")}</Button>} />}
        {list.status === "ready" && (
          <DataTable
            caption={t("wf.title")}
            columns={columns}
            rows={list.data.workflows}
            rowKey={(w) => w.id}
            rowLabel={(w) => w.name}
            labels={ui(lang).dataTable}
            empty={<EmptyState size="inline" icon="workflow" title={t("wf.empty")} hint={t("wf.emptyHint")} />}
          />
        )}
      </Stack>
    </Card>
  );
}

// ---- the editor

/** `#/clips/workflows/new` or `#/clips/workflows/<id>`: the editor, with the workflow loaded when it exists. */
export function WorkflowEditor({ id }: { id: string | null }) {
  return id ? <LoadedEditor id={id} /> : <Editor id={null} initial={{ name: "", enabled: true, graph: template("review"), issues: [] }} initialRuns={[]} />;
}

function LoadedEditor({ id }: { id: string }) {
  const [loaded] = useLoad<{ workflow: Workflow; runs: Run[] }>(`${BASE}/workflows/${encodeURIComponent(id)}`);
  if (loaded.status === "loading") return <Skeleton lines={6} announce labels={{ loading: t("loading") }} />;
  if (loaded.status === "error") return <Banner tone="danger" title={t("wf.notFound")} />;
  const w = loaded.data.workflow;
  return <Editor key={id} id={id} initial={{ name: w.name, enabled: w.enabled, graph: w.graph, issues: w.issues }} initialRuns={loaded.data.runs} />;
}

interface Draft {
  name: string;
  enabled: boolean;
  graph: Graph;
  issues: Issue[];
}

function Editor({ id, initial, initialRuns }: { id: string | null; initial: Draft; initialRuns: Run[] }) {
  const [lang] = useLang();
  const notify = useNotify();
  const [models] = useLoad<{ models: string[]; error?: string }>(`${BASE}/models`);
  const [channelsLoad] = useLoad<{ channels: Channel[] }>(`${BASE}/channels`);
  const channels = channelsLoad.status === "ready" ? channelsLoad.data.channels : [];
  const [name, setName] = useState(initial.name);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [graph, setGraph] = useState<Graph>(initial.graph);
  const [issues, setIssues] = useState<Issue[]>(initial.issues);
  const [shapeError, setShapeError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [nameError, setNameError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [runs, setRuns] = useState<Run[]>(initialRuns);
  const [shown, setShown] = useState<string | null>(null);
  const [start, setStart] = useState<TemplateId>("review");
  const canvas = useRef<NodeEditorHandle>(null);
  const run = runs.find((r) => r.id === shown) ?? null;

  const edit = (g: Graph) => {
    setGraph(g);
    setDirty(true);
  };

  // The studio says what stops the graph from running, as it is drawn.
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      api<{ issues: Issue[] }>(`${BASE}/workflows/check`, { body: { graph: graphBody(graph) } }).then(
        (r) => live && (setIssues(r.issues), setShapeError(null)),
        (e) => live && setShapeError(errorText(e)),
      );
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [graph]);

  // A run that is shown and still going is looked at again every few seconds.
  useEffect(() => {
    if (!run || run.status !== "running") return;
    const timer = setInterval(() => {
      api<{ run: Run }>(`${BASE}/runs/${run.id}`).then(
        (r) => setRuns((all) => all.map((x) => (x.id === r.run.id ? r.run : x))),
        () => {},
      );
    }, 3000);
    return () => clearInterval(timer);
  }, [run?.id, run?.status]);

  const nodes = useMemo(() => editorNodes(graph, issues, channels, run), [graph, issues, channels, run]);
  const node = graph.nodes.find((n) => n.id === selected) ?? null;
  const edge = graph.edges.find((e) => e.id === selected) ?? null;

  const add = (type: NodeType, at?: { x: number; y: number }) => {
    // A palette button puts the step's middle at the middle of the view; a drop puts its corner under the pointer.
    const mid = canvas.current?.center();
    const r = addNode(graph, type, at ?? (mid ? { x: mid.x - NODE_EDITOR.w / 2, y: mid.y - NODE_EDITOR.head / 2 } : { x: 0, y: 0 }));
    edit(r.graph);
    setSelected(r.id);
  };

  async function save() {
    if (!name.trim()) {
      setNameError(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ workflow: Workflow }>(id ? `${BASE}/workflows/${id}` : `${BASE}/workflows`, { method: id ? "PUT" : "POST", body: { name: name.trim(), enabled, graph: graphBody(graph) } });
      notify(t("wf.saved", { name: r.workflow.name }));
      setGraph(r.workflow.graph);
      setIssues(r.workflow.issues);
      setDirty(false);
      if (!id) window.location.hash = `#/clips/workflows/${r.workflow.id}`;
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function runNow() {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ run: Run }>(`${BASE}/workflows/${id}/run`, { body: {} });
      notify(t("wf.started", { name }));
      setRuns([r.run, ...runs]);
      setShown(r.run.id);
      setSelected(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function verdict(task: RunTask, v: "approve" | "reject") {
    if (!run) return;
    try {
      const r = await api<{ run: Run }>(`${BASE}/runs/${run.id}/tasks/${task.id}/${v}`, { body: {} });
      setRuns(runs.map((x) => (x.id === r.run.id ? r.run : x)));
      notify(t(v === "approve" ? "wf.approvedStep" : "wf.rejectedStep"));
    } catch (e) {
      setError(errorText(e));
    }
  }

  const onDrop = (payload: string, at: { x: number; y: number }) => {
    if (payload in NODE_PORTS) add(payload as NodeType, at);
  };
  const onDragStart = (type: NodeType) => (e: DragEvent) => {
    e.dataTransfer.setData(NODE_EDITOR_MIME, type);
    e.dataTransfer.effectAllowed = "copy";
  };

  const runColumns: DataTableColumn<Run>[] = [
    { key: "topic", header: t("wf.run.topic"), cell: (r) => r.topic ?? "—" },
    { key: "status", header: t("wf.run.status"), cell: (r) => <StatusDot tone={RUN_TONE[r.status]} label={r.error ? `${t(`wf.run.${r.status}` as StringKey)}: ${r.error}` : t(`wf.run.${r.status}` as StringKey)} /> },
    { key: "when", header: t("clips.col.created"), hideNarrow: true, cell: (r) => when(r.created_at, lang) },
    {
      key: "show",
      header: "",
      width: "min",
      sticky: "end",
      cell: (r) => (
        <Button size="sm" disabled={r.id === shown} onClick={() => (setShown(r.id), setSelected(null))}>
          {t("wf.showRun")}
        </Button>
      ),
    },
  ];

  return (
    <Stack gap={4}>
      <a className="back-link" href="#/clips/workflows">
        {t("wf.back")}
      </a>
      {error && <Banner tone="danger" title={error} />}
      {models.status === "ready" && models.data.error && <Banner tone="warn" title={t("clips.modelsError")}>{models.data.error}</Banner>}

      <Card
        title={id ? name || t("wf.title") : t("wf.new")}
        subtitle={t("wf.flow")}
        headingLevel={2}
        actions={
          <span className="clips-row-actions">
            {id && (
              <Button icon="play" disabled={busy || dirty || issues.length > 0 || !!shapeError} onClick={() => void runNow()}>
                {t("wf.run")}
              </Button>
            )}
            <Button variant="primary" disabled={busy || (!!id && !dirty)} onClick={() => void save()}>
              {t("common.save")}
            </Button>
          </span>
        }
      >
        <div className="wf-head">
          <Field
            label={t("wf.name")}
            value={name}
            error={nameError && !name.trim() ? t("wf.err.name") : undefined}
            labels={ui(lang).field}
            onChange={(e) => (setName(e.target.value), setDirty(true))}
          />
          <Switch label={t("wf.enabledLabel")} checked={enabled} onChange={() => (setEnabled(!enabled), setDirty(true))} />
          {!id && (
            <Select
              label={t("wf.template")}
              value={start}
              onChange={(e) => (setStart(e.target.value as TemplateId), edit(template(e.target.value as TemplateId)), setSelected(null))}
              options={TEMPLATES.map((x) => ({ value: x, label: t(`wf.template.${x}` as StringKey) }))}
            />
          )}
        </div>
      </Card>

      {shapeError && <Banner tone="danger" title={shapeError} />}
      {!run && issues.length > 0 && (
        <Banner tone="warn" title={t("wf.issuesTitle", { n: String(issues.length) })}>
          <ul className="wf-issues">
            {issues.map((i, k) => {
              const at = graph.nodes.find((n) => n.id === i.node);
              return (
                <li key={k}>
                  {at && (
                    <Button size="sm" variant="ghost" onClick={() => setSelected(at.id)}>
                      {nodeName(at.type)} ({at.id})
                    </Button>
                  )}{" "}
                  {i.message}
                </li>
              );
            })}
          </ul>
        </Banner>
      )}
      {run && (
        <Banner
          tone={run.status === "failed" ? "danger" : "info"}
          title={t("wf.showing", { topic: run.topic ?? "—", status: t(`wf.run.${run.status}` as StringKey) })}
          action={<Button onClick={() => (setShown(null), setSelected(null))}>{t("wf.backToEdit")}</Button>}
        />
      )}

      <div className="wf-layout">
        {!run && (
          <nav className="wf-palette" aria-label={t("wf.palette")}>
            <p className="muted">{t("wf.paletteHint")}</p>
            {PALETTE.map((g) => (
              <section key={g.group}>
                <h3>{t(g.group)}</h3>
                <ul>
                  {g.types.map((type) => (
                    <li key={type} draggable onDragStart={onDragStart(type)}>
                      <Button size="sm" icon={NODE_ICON[type]} disabled={type === "trigger" && graph.nodes.some((n) => n.type === "trigger")} onClick={() => add(type)}>
                        {nodeName(type)}
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </nav>
        )}
        <div className="wf-canvas">
          <NodeEditor
            ref={canvas}
            label={t("wf.canvas")}
            labels={ui(lang).nodeEditor}
            nodes={nodes}
            edges={graph.edges}
            selected={selected}
            readOnly={!!run}
            onSelect={setSelected}
            onMove={(nid, x, y) => edit(moveNode(graph, nid, x, y))}
            onConnect={(c) => edit(connect(graph, c))}
            canConnect={(c) => canConnect(graph, c)}
            onDelete={(x) => {
              edit(graph.nodes.some((n) => n.id === x) ? removeNode(graph, x) : removeEdge(graph, x));
              setSelected(null);
            }}
            onDropItem={onDrop}
          />
        </div>
        <aside className="wf-inspector" aria-label={t("wf.inspector")}>
          {run ? (
            <TaskPanel run={run} node={node} onVerdict={verdict} />
          ) : node ? (
            <NodePanel
              key={node.id}
              node={node}
              issues={issues.filter((i) => i.node === node.id)}
              models={models.status === "ready" ? models.data.models : []}
              channels={channels}
              onChange={(patch) => edit(setConfig(graph, node.id, patch))}
              onDelete={() => (edit(removeNode(graph, node.id)), setSelected(null))}
            />
          ) : edge ? (
            <Card title={t("wf.edge")} headingLevel={3}>
              <Button variant="danger" icon="trash" onClick={() => (edit(removeEdge(graph, edge.id)), setSelected(null))}>
                {t("wf.deleteEdge")}
              </Button>
            </Card>
          ) : (
            <Card title={t("wf.inspector")} headingLevel={3}>
              <p className="muted">{t("wf.inspectorHint")}</p>
            </Card>
          )}
        </aside>
      </div>

      {id && (
        <Card title={t("wf.runs")} headingLevel={3}>
          <DataTable
            caption={t("wf.runs")}
            columns={runColumns}
            rows={runs}
            rowKey={(r) => r.id}
            rowLabel={(r) => r.topic ?? r.id}
            labels={ui(lang).dataTable}
            empty={<EmptyState size="inline" icon="play" title={t("wf.noRuns")} />}
          />
        </Card>
      )}

      {id && (
        <div>
          <Button variant="danger" disabled={busy} onClick={() => setRemoving(true)}>
            {t("wf.delete")}
          </Button>
        </div>
      )}

      {removing && id && (
        <Dialog
          modal
          alert
          tone="danger"
          title={t("wf.deleteTitle", { name })}
          confirmLabel={t("wf.delete")}
          labels={ui(lang).dialog}
          busy={busy}
          onCancel={() => setRemoving(false)}
          onConfirm={async () => {
            setBusy(true);
            try {
              await api(`${BASE}/workflows/${id}`, { method: "DELETE" });
              notify(t("wf.deleted", { name }));
              window.location.hash = "#/clips/workflows";
            } catch (e) {
              setError(errorText(e));
              setRemoving(false);
            } finally {
              setBusy(false);
            }
          }}
        >
          {t("wf.deleteBody")}
        </Dialog>
      )}
    </Stack>
  );
}

// ---- the selected step

const IMAGE_SIZES = ["1024x1536", "1024x1792", "768x1344", "1024x1024"];

function NodePanel({
  node,
  issues,
  models,
  channels,
  onChange,
  onDelete,
}: {
  node: GNode;
  issues: Issue[];
  models: string[];
  channels: Channel[];
  onChange: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
}) {
  const [lang] = useLang();
  const c = node.config;
  const s = (k: string) => String(c[k] ?? "");
  const options = models.map((m) => ({ value: m, label: m }));
  const model = (k: string, label: StringKey, optional = false) => (
    <Combobox
      label={t(label) + (optional ? ` (${t("clips.optional")})` : "")}
      options={options}
      value={s(k) || null}
      onChange={(v) => onChange({ [k]: v ?? "" })}
      onCreate={(text) => onChange({ [k]: text.trim() })}
      labels={ui(lang).combobox}
    />
  );
  const text = (k: string, label: StringKey, hint?: StringKey, extra: Partial<Parameters<typeof Field>[0]> = {}) => (
    <Field label={t(label)} hint={hint ? t(hint) : undefined} value={s(k)} labels={ui(lang).field} onChange={(e) => onChange({ [k]: e.target.value })} {...extra} />
  );
  const area = (k: string, label: StringKey, hint?: StringKey, rows = 3) => <Textarea label={t(label)} hint={hint ? t(hint) : undefined} rows={rows} value={s(k)} onChange={(e) => onChange({ [k]: e.target.value })} />;
  const language = (k: string) => (
    <Select label={t("clips.language")} value={s(k)} onChange={(e) => onChange({ [k]: e.target.value })} options={[{ value: "vi", label: t("wf.lang.vi") }, { value: "en", label: t("wf.lang.en") }]} />
  );
  // Times and topics are typed as text and kept as lists; the text stays as typed while it is edited.
  const [timesText, setTimesText] = useState(((c.times as string[]) ?? []).join(", "));
  const [topicsText, setTopicsText] = useState(((c.topics as string[]) ?? []).join("\n"));

  let body;
  switch (node.type) {
    case "trigger":
      body = (
        <>
          <Field
            label={t("wf.times")}
            hint={t("wf.timesHint")}
            placeholder="08:00, 20:30"
            value={timesText}
            error={badTimes(timesText) ? t("wf.err.times") : undefined}
            labels={ui(lang).field}
            onChange={(e) => (setTimesText(e.target.value), onChange({ times: validTimes(e.target.value) }))}
          />
          <fieldset className="wf-days">
            <legend>{t("wf.days")}</legend>
            {DAY_KEYS.map((k, d) => {
              const days = (c.days as number[]) ?? [];
              return <Checkbox key={k} label={t(k)} checked={days.includes(d)} onChange={() => onChange({ days: days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort() })} />;
            })}
          </fieldset>
          {text("tz", "wf.tz")}
        </>
      );
      break;
    case "topic":
      body = (
        <>
          <Textarea
            label={t("wf.topicsList")}
            hint={t("wf.topicsListHint")}
            rows={5}
            value={topicsText}
            onChange={(e) => (
              setTopicsText(e.target.value),
              onChange({
                topics: e.target.value
                  .split("\n")
                  .map((x) => x.trim())
                  .filter(Boolean),
              })
            )}
          />
          {area("prompt", "wf.topicPrompt", "wf.topicPromptHint", 2)}
          {model("chat_model", "wf.topicModel")}
        </>
      );
      break;
    case "script":
      body = (
        <>
          {model("chat_model", "clips.chatModel")}
          <div className="clips-row">
            {language("language")}
            <Field label={t("clips.duration")} type="number" min={10} max={180} value={s("duration")} labels={ui(lang).field} onChange={(e) => onChange({ duration: Number(e.target.value) })} />
          </div>
          <Segmented
            label={t("clips.mode")}
            value={s("mode")}
            onChange={(v) => onChange({ mode: v })}
            options={(["image", "mixed", "video"] as const).map((m) => ({ value: m, label: t(`clips.mode.${m}` as StringKey) }))}
          />
          {area("instructions", "wf.instructions", "wf.instructionsHint")}
        </>
      );
      break;
    case "translate":
      body = (
        <>
          {language("language")}
          {model("chat_model", "wf.translateModel", true)}
        </>
      );
      break;
    case "scenes":
      body = (
        <>
          {model("image_model", "clips.imageModel")}
          {model("video_model", "clips.videoModel", true)}
          <Select label={t("clips.imageSize")} value={s("image_size")} onChange={(e) => onChange({ image_size: e.target.value })} options={IMAGE_SIZES.map((x) => ({ value: x, label: x }))} />
        </>
      );
      break;
    case "voice":
      body = (
        <>
          {model("tts_model", "clips.ttsModel")}
          {text("voice", "clips.voice")}
        </>
      );
      break;
    case "ai":
      body = (
        <>
          {model("chat_model", "wf.aiModel")}
          {area("prompt", "wf.prompt", "wf.templateHint", 5)}
          {text("var", "wf.var", "wf.varHint")}
        </>
      );
      break;
    case "http":
      body = (
        <>
          {text("url", "wf.url", "wf.urlHint", { placeholder: "https://hooks.example.com/clip" })}
          <Segmented label={t("wf.method")} value={s("method")} onChange={(v) => onChange({ method: v })} options={["POST", "GET"].map((m) => ({ value: m, label: m }))} />
          {s("method") === "POST" && area("body", "wf.body", "wf.bodyHint", 4)}
          <Field
            label={t("wf.auth")}
            hint={t(c.auth_set ? "wf.authSet" : "wf.authHint")}
            type="password"
            autoComplete="off"
            value={typeof c.auth === "string" ? c.auth : ""}
            labels={ui(lang).field}
            onChange={(e) => onChange({ auth: e.target.value })}
          />
          {text("var", "wf.httpVar", "wf.httpVarHint")}
        </>
      );
      break;
    case "condition":
      body = (
        <>
          <Select
            label={t("wf.field")}
            value={s("field")}
            onChange={(e) => onChange({ field: e.target.value })}
            options={["language", "weekday", "hour", "topic", "title", "var"].map((f) => ({ value: f, label: t(`wf.field.${f}` as StringKey) }))}
          />
          {s("field") === "var" && text("var", "wf.var")}
          <Select
            label={t("wf.op")}
            value={s("op")}
            onChange={(e) => onChange({ op: e.target.value })}
            options={["eq", "neq", "contains", "not_contains", "gt", "lt"].map((o) => ({ value: o, label: t(`wf.op.${o}` as StringKey) }))}
          />
          {text("value", "wf.value", s("field") === "weekday" ? "wf.weekdayHint" : undefined)}
        </>
      );
      break;
    case "delay":
      body = text("minutes", "wf.minutes", undefined, { type: "number", min: 1, onChange: (e) => onChange({ minutes: Number(e.target.value) }) });
      break;
    case "post":
      body = (
        <>
          <Select
            label={t("wf.channel")}
            value={s("channel_id")}
            onChange={(e) => onChange({ channel_id: e.target.value })}
            options={[{ value: "", label: t("wf.pickChannel") }, ...channels.map((x) => ({ value: x.id, label: `${x.name} (${x.kind})` }))]}
          />
          {channels.length === 0 && <p className="muted">{t("wf.noChannels")}</p>}
          {area("caption", "wf.caption", "wf.captionHint", 4)}
        </>
      );
      break;
    case "render":
    case "review":
      body = null;
      break;
  }

  return (
    <Card title={nodeName(node.type)} subtitle={t(`wf.about.${node.type}` as StringKey)} headingLevel={3}>
      <Stack gap={3}>
        {issues.map((i, k) => (
          <Banner key={k} tone="warn" title={i.message} />
        ))}
        {body}
        <div>
          <Button variant="danger" icon="trash" onClick={onDelete}>
            {t("wf.deleteStep")}
          </Button>
        </div>
      </Stack>
    </Card>
  );
}

/** A shown run's step: what it did, its clip, and the review's two buttons. */
function TaskPanel({ run, node, onVerdict }: { run: Run; node: GNode | null; onVerdict: (task: RunTask, v: "approve" | "reject") => void }) {
  const [lang] = useLang();
  const task = node ? run.tasks.find((x) => x.node_id === node.id) : null;
  const waiting = run.tasks.filter((x) => x.node_type === "review" && x.status === "waiting");
  if (!node || !task)
    return (
      <Card title={t("wf.runSteps")} headingLevel={3}>
        <Stack gap={3}>
          <p className="muted">{node ? t("wf.taskNotReached") : t("wf.taskHint")}</p>
          {waiting.map((w) => (
            <ReviewButtons key={w.id} task={w} onVerdict={onVerdict} />
          ))}
        </Stack>
      </Card>
    );
  return (
    <Card title={nodeName(node.type)} subtitle={t(`wf.task.${task.status}` as StringKey)} headingLevel={3}>
      <Stack gap={3}>
        {task.error && <Banner tone="danger" title={task.error} />}
        {task.note && <p>{task.note}</p>}
        {task.wait_until && <p className="muted">{t("wf.waitsUntil", { when: when(task.wait_until, lang) })}</p>}
        {task.project_id && <a href={`#/clips/${task.project_id}`}>{t("wf.openClip")}</a>}
        {task.node_type === "review" && task.status === "waiting" && <ReviewButtons task={task} onVerdict={onVerdict} />}
      </Stack>
    </Card>
  );
}

function ReviewButtons({ task, onVerdict }: { task: RunTask; onVerdict: (task: RunTask, v: "approve" | "reject") => void }) {
  return (
    <div className="clips-row-actions">
      {task.project_id && <a href={`#/clips/${task.project_id}`}>{t("wf.openClip")}</a>}
      <Button variant="danger" onClick={() => onVerdict(task, "reject")}>
        {t("wf.reject")}
      </Button>
      <Button icon="check" onClick={() => onVerdict(task, "approve")}>
        {t("wf.approve")}
      </Button>
    </div>
  );
}
