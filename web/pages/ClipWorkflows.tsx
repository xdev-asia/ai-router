import { useState } from "react";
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
  Segmented,
  Select,
  Skeleton,
  Stack,
  StatusDot,
  Switch,
  Textarea,
  type DataTableColumn,
} from "@xdev-asia/ui";
import { ApiError, api, useLoad } from "../api";
import { t, useLang, type StringKey } from "../i18n";
import { useNotify } from "../notify";
import { ui } from "../ui-labels";

/**
 * Clip workflows: a named recipe the studio runs by hand or on a schedule (studio/src/workflows.ts). Each run takes
 * a topic, makes a clip with the workflow's settings, then posts it to its channels or waits for approval.
 */

const BASE = "/studio/api";
type Mode = "image" | "video" | "mixed";

export interface WorkflowSettings {
  language: "vi" | "en";
  duration: number;
  mode: Mode;
  chat_model: string;
  image_model: string;
  video_model: string;
  tts_model: string;
  voice: string;
  image_size: string;
  instructions: string;
}

export interface Workflow {
  id: string;
  name: string;
  enabled: boolean;
  settings: WorkflowSettings;
  topics: string[];
  topics_left: number;
  topic_prompt: string;
  schedule: { times: string[]; days: number[]; tz: string };
  review: boolean;
  channels: string[];
  publish_delay_min: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_error: string | null;
}

interface Run {
  id: string;
  topic: string;
  title: string | null;
  status: "queued" | "running" | "failed" | "done";
  error: string | null;
  created_at: number;
  publications: { channel_id: string; status: string; url: string | null }[];
}

interface Channel {
  id: string;
  kind: string;
  name: string;
}

/** The editor's state: the workflow as typed, text where the API takes lists. */
export interface WorkflowDraft {
  name: string;
  enabled: boolean;
  settings: WorkflowSettings;
  topicsText: string;
  topic_prompt: string;
  timesText: string;
  days: number[];
  tz: string;
  review: boolean;
  channels: string[];
  publish_delay_min: string;
}

export const emptyDraft = (): WorkflowDraft => ({
  name: "",
  enabled: true,
  settings: { language: "vi", duration: 30, mode: "image", chat_model: "", image_model: "", video_model: "", tts_model: "", voice: "alloy", image_size: "1024x1536", instructions: "" },
  topicsText: "",
  topic_prompt: "",
  timesText: "",
  days: [],
  tz: "Asia/Ho_Chi_Minh",
  review: true,
  channels: [],
  publish_delay_min: "0",
});

export const draftOf = (w: Workflow): WorkflowDraft => ({
  name: w.name,
  enabled: w.enabled,
  settings: w.settings,
  topicsText: w.topics.join("\n"),
  topic_prompt: w.topic_prompt,
  timesText: w.schedule.times.join(", "),
  days: w.schedule.days,
  tz: w.schedule.tz,
  review: w.review,
  channels: w.channels,
  publish_delay_min: String(w.publish_delay_min),
});

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const timesOf = (text: string) =>
  text
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => (/^\d:\d\d$/.test(x) ? `0${x}` : x));

/** What is wrong with a draft, per field (forms.md: a pure function). */
export function validateWorkflow(d: WorkflowDraft): Partial<Record<string, StringKey>> {
  const e: Partial<Record<string, StringKey>> = {};
  if (!d.name.trim()) e.name = "wf.err.name";
  if (!d.settings.chat_model) e.chat_model = "clips.err.model";
  if (!d.settings.image_model) e.image_model = "clips.err.model";
  if (d.settings.mode !== "image" && !d.settings.video_model) e.video_model = "clips.err.model";
  if (!Number.isInteger(d.settings.duration) || d.settings.duration < 10 || d.settings.duration > 180) e.duration = "clips.err.duration";
  if (timesOf(d.timesText).some((x) => !TIME.test(x))) e.times = "wf.err.times";
  if (!d.review && d.channels.length === 0) e.channels = "wf.err.channels";
  const delay = Number(d.publish_delay_min);
  if (!Number.isInteger(delay) || delay < 0) e.delay = "wf.err.delay";
  return e;
}

/** The body of POST or PUT /api/workflows. */
export function workflowBody(d: WorkflowDraft): Record<string, unknown> {
  return {
    name: d.name.trim(),
    enabled: d.enabled,
    settings: { ...d.settings, video_model: d.settings.mode === "image" ? "" : d.settings.video_model },
    topics: d.topicsText
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean),
    topic_prompt: d.topic_prompt.trim(),
    schedule: { times: timesOf(d.timesText), days: d.days, tz: d.tz },
    review: d.review,
    channels: d.channels,
    publish_delay_min: Number(d.publish_delay_min),
  };
}

const errorText = (e: unknown) => (e instanceof ApiError ? (e.detail ?? (e.code && !/^\d+$/.test(e.code) ? e.code : t("error.generic"))) : t("error.generic"));
const when = (ms: number | null, lang: string) => (ms ? new Date(ms).toLocaleString(lang === "vi" ? "vi-VN" : "en-US", { dateStyle: "short", timeStyle: "short" }) : "—");
const DAY_KEYS: StringKey[] = ["wf.day.0", "wf.day.1", "wf.day.2", "wf.day.3", "wf.day.4", "wf.day.5", "wf.day.6"];

/** "08:00, 20:30 · Mon, Wed" or "By hand". */
export function scheduleText(w: Pick<Workflow, "schedule">): string {
  if (!w.schedule.times.length) return t("wf.byHand");
  const days = w.schedule.days.length ? ` · ${w.schedule.days.map((d) => t(DAY_KEYS[d]!)).join(", ")}` : "";
  return `${w.schedule.times.join(", ")}${days}`;
}

/** The list: each workflow with its schedule, topics left, where it posts, its next run; run now, on and off. */
export function WorkflowsPanel({ connected }: { connected: boolean }) {
  const [lang] = useLang();
  const notify = useNotify();
  const [list, reload] = useLoad<{ workflows: Workflow[] }>(`${BASE}/workflows`);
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
  const runNow = (w: Workflow) =>
    act(w.id, async () => {
      await api(`${BASE}/workflows/${w.id}/run`, { body: {} });
      notify(t("wf.started", { name: w.name }));
    });
  const toggle = (w: Workflow) => act(w.id, () => api(`${BASE}/workflows/${w.id}`, { method: "PUT", body: workflowBody({ ...draftOf(w), enabled: !w.enabled }) }).then(() => undefined));

  const columns: DataTableColumn<Workflow>[] = [
    { key: "name", header: t("wf.name"), cell: (w) => <a href={`#/clips/workflows/${w.id}`}>{w.name}</a> },
    { key: "schedule", header: t("wf.schedule"), cell: (w) => scheduleText(w) },
    { key: "topics", header: t("wf.topics"), hideNarrow: true, cell: (w) => (w.topics_left ? t("wf.topicsLeft", { n: String(w.topics_left) }) : w.topic_prompt ? t("wf.topicsAi") : t("wf.topicsNone")) },
    { key: "post", header: t("wf.post"), hideNarrow: true, cell: (w) => (w.review ? t("wf.postReview", { n: String(w.channels.length) }) : t("wf.postAuto", { n: String(w.channels.length) })) },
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
          <IconButton icon="play" label={t("wf.runNow", { name: w.name })} disabled={busy !== null || !connected} onClick={() => void runNow(w)} />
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
            empty={<EmptyState size="inline" icon="play" title={t("wf.empty")} hint={t("wf.emptyHint")} />}
          />
        )}
      </Stack>
    </Card>
  );
}

const IMAGE_SIZES = ["1024x1536", "1024x1792", "768x1344", "1024x1024"];

/** `#/clips/workflows/new` or `#/clips/workflows/<id>`: the editor, with the workflow loaded when it exists. */
export function WorkflowEditor({ id }: { id: string | null }) {
  return id ? <LoadedEditor id={id} /> : <Editor id={null} initial={emptyDraft()} initialRuns={[]} />;
}

function LoadedEditor({ id }: { id: string }) {
  const [loaded] = useLoad<{ workflow: Workflow; runs: Run[] }>(`${BASE}/workflows/${encodeURIComponent(id)}`);
  if (loaded.status === "loading") return <Skeleton lines={6} announce labels={{ loading: t("loading") }} />;
  if (loaded.status === "error") return <Banner tone="danger" title={t("wf.notFound")} />;
  return <Editor key={id} id={id} initial={draftOf(loaded.data.workflow)} initialRuns={loaded.data.runs} />;
}

/** One workflow, step by step: what starts it, the script, the scenes, the voice, where it posts; then its runs. */
function Editor({ id, initial, initialRuns }: { id: string | null; initial: WorkflowDraft; initialRuns: Run[] }) {
  const [lang] = useLang();
  const notify = useNotify();
  const [models] = useLoad<{ models: string[]; error?: string }>(`${BASE}/models`);
  const [channels] = useLoad<{ channels: Channel[] }>(`${BASE}/channels`);
  const [draft, setDraft] = useState<WorkflowDraft>(initial);
  const [errors, setErrors] = useState<Partial<Record<string, StringKey>>>({});
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [runs, setRuns] = useState<Run[]>(initialRuns);

  const set = (patch: Partial<WorkflowDraft>) => {
    const next = { ...draft, ...patch };
    setDraft(next);
    if (tried) setErrors(validateWorkflow(next));
  };
  const setS = <K extends keyof WorkflowSettings>(k: K, v: WorkflowSettings[K]) => set({ settings: { ...draft.settings, [k]: v } });
  const options = models.status === "ready" ? models.data.models.map((m) => ({ value: m, label: m })) : [];
  const modelBox = (k: "chat_model" | "image_model" | "video_model" | "tts_model", label: StringKey, optional = false) => (
    <div>
      <Combobox
        label={t(label) + (optional ? ` (${t("clips.optional")})` : "")}
        options={options}
        value={draft.settings[k] || null}
        onChange={(v) => setS(k, v ?? "")}
        onCreate={(text) => setS(k, text.trim())}
        invalid={!!errors[k]}
        aria-describedby={errors[k] ? `wf-${k}-err` : undefined}
        labels={ui(lang).combobox}
      />
      {errors[k] && (
        <small id={`wf-${k}-err`} className="clips-field-error" role="alert">
          {t(errors[k]!)}
        </small>
      )}
    </div>
  );

  async function save() {
    setTried(true);
    const e = validateWorkflow(draft);
    setErrors(e);
    if (Object.keys(e).length) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ workflow: Workflow }>(id ? `${BASE}/workflows/${id}` : `${BASE}/workflows`, { method: id ? "PUT" : "POST", body: workflowBody(draft) });
      notify(t("wf.saved", { name: r.workflow.name }));
      if (!id) window.location.hash = `#/clips/workflows/${r.workflow.id}`;
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function approve(run: Run) {
    try {
      const r = await api<{ publications: number }>(`${BASE}/projects/${run.id}/approve`, { body: {} });
      notify(t("wf.approved", { n: String(r.publications) }));
      setRuns(runs.map((x) => (x.id === run.id ? { ...x, publications: x.publications.length ? x.publications : [{ channel_id: "", status: "pending", url: null }] } : x)));
    } catch (e) {
      setError(errorText(e));
    }
  }

  const runColumns: DataTableColumn<Run>[] = [
    { key: "topic", header: t("wf.run.topic"), cell: (r) => <a href={`#/clips/${r.id}`}>{r.title ?? r.topic}</a> },
    { key: "status", header: t("wf.run.status"), cell: (r) => <StatusDot tone={r.status === "done" ? "ok" : r.status === "failed" ? "danger" : "accent"} label={t(`clips.status.${r.status}` as StringKey)} /> },
    {
      key: "posts",
      header: t("wf.run.posts"),
      cell: (r) =>
        r.publications.length ? (
          r.publications.map((p) => p.status).join(", ")
        ) : r.status === "done" && draft.review ? (
          <Button size="sm" onClick={() => void approve(r)}>
            {t("wf.approve")}
          </Button>
        ) : (
          "—"
        ),
    },
    { key: "when", header: t("clips.col.created"), width: "min", hideNarrow: true, cell: (r) => when(r.created_at, lang) },
  ];

  const step = (n: number, title: StringKey) => `${n}. ${t(title)}`;

  return (
    <Stack gap={4}>
      <a className="back-link" href="#/clips/workflows">
        {t("wf.back")}
      </a>
      {error && <Banner tone="danger" title={error} />}
      {models.status === "ready" && models.data.error && <Banner tone="warn" title={t("clips.modelsError")}>{models.data.error}</Banner>}
      <Card title={id ? draft.name || t("wf.title") : t("wf.new")} headingLevel={2} subtitle={t("wf.flow")}>
        <Stack gap={3}>
          <Field label={t("wf.name")} value={draft.name} error={errors.name ? t(errors.name) : undefined} labels={ui(lang).field} onChange={(e) => set({ name: e.target.value })} />
          <Switch label={t("wf.enabledLabel")} checked={draft.enabled} onChange={() => set({ enabled: !draft.enabled })} />
        </Stack>
      </Card>

      <Card title={step(1, "wf.step.trigger")} subtitle={t("wf.step.triggerHint")} headingLevel={3}>
        <Stack gap={3}>
          <Field label={t("wf.times")} hint={t("wf.timesHint")} placeholder="08:00, 20:30" value={draft.timesText} error={errors.times ? t(errors.times) : undefined} labels={ui(lang).field} onChange={(e) => set({ timesText: e.target.value })} />
          <fieldset className="wf-days">
            <legend>{t("wf.days")}</legend>
            {DAY_KEYS.map((k, d) => (
              <Checkbox key={k} label={t(k)} checked={draft.days.includes(d)} onChange={() => set({ days: draft.days.includes(d) ? draft.days.filter((x) => x !== d) : [...draft.days, d].sort() })} />
            ))}
          </fieldset>
          <Field label={t("wf.tz")} value={draft.tz} labels={ui(lang).field} onChange={(e) => set({ tz: e.target.value })} />
          <Textarea label={t("wf.topicsList")} hint={t("wf.topicsListHint")} rows={4} value={draft.topicsText} onChange={(e) => set({ topicsText: e.target.value })} />
          <Textarea label={t("wf.topicPrompt")} hint={t("wf.topicPromptHint")} rows={2} value={draft.topic_prompt} onChange={(e) => set({ topic_prompt: e.target.value })} />
        </Stack>
      </Card>

      <Card title={step(2, "wf.step.script")} subtitle={t("wf.step.scriptHint")} headingLevel={3}>
        <Stack gap={3}>
          {modelBox("chat_model", "clips.chatModel")}
          <div className="clips-row">
            <Select label={t("clips.language")} value={draft.settings.language} onChange={(e) => setS("language", e.target.value as "vi" | "en")} options={[{ value: "vi", label: "Tiếng Việt" }, { value: "en", label: "English" }]} />
            <Field
              label={t("clips.duration")}
              type="number"
              min={10}
              max={180}
              value={String(draft.settings.duration)}
              error={errors.duration ? t(errors.duration) : undefined}
              labels={ui(lang).field}
              onChange={(e) => setS("duration", Number(e.target.value))}
            />
          </div>
          <Textarea label={t("wf.instructions")} hint={t("wf.instructionsHint")} rows={3} value={draft.settings.instructions} onChange={(e) => setS("instructions", e.target.value)} />
        </Stack>
      </Card>

      <Card title={step(3, "wf.step.scenes")} subtitle={t("wf.step.scenesHint")} headingLevel={3}>
        <Stack gap={3}>
          <Segmented
            label={t("clips.mode")}
            value={draft.settings.mode}
            onChange={(v) => setS("mode", v as Mode)}
            options={(["image", "mixed", "video"] as const).map((m) => ({ value: m, label: t(`clips.mode.${m}` as StringKey) }))}
          />
          {modelBox("image_model", "clips.imageModel")}
          {draft.settings.mode !== "image" && modelBox("video_model", "clips.videoModel")}
          <Select label={t("clips.imageSize")} value={draft.settings.image_size} onChange={(e) => setS("image_size", e.target.value)} options={IMAGE_SIZES.map((s) => ({ value: s, label: s }))} />
        </Stack>
      </Card>

      <Card title={step(4, "wf.step.voice")} subtitle={t("wf.step.voiceHint")} headingLevel={3}>
        <div className="clips-row">
          {modelBox("tts_model", "clips.ttsModel", true)}
          <Field label={t("clips.voice")} value={draft.settings.voice} labels={ui(lang).field} onChange={(e) => setS("voice", e.target.value)} />
        </div>
      </Card>

      <Card title={step(5, "wf.step.post")} subtitle={t("wf.step.postHint")} headingLevel={3}>
        <Stack gap={3}>
          <Switch label={t("wf.review")} checked={draft.review} onChange={() => set({ review: !draft.review })} />
          <fieldset className="wf-channels">
            <legend>{t("wf.channels")}</legend>
            {channels.status === "ready" && channels.data.channels.length === 0 && <p className="muted">{t("wf.noChannels")}</p>}
            {channels.status === "ready" &&
              channels.data.channels.map((c) => (
                <Checkbox
                  key={c.id}
                  label={`${c.name} (${c.kind})`}
                  checked={draft.channels.includes(c.id)}
                  onChange={() => set({ channels: draft.channels.includes(c.id) ? draft.channels.filter((x) => x !== c.id) : [...draft.channels, c.id] })}
                />
              ))}
            {errors.channels && (
              <small className="clips-field-error" role="alert">
                {t(errors.channels)}
              </small>
            )}
          </fieldset>
          {!draft.review && (
            <Field
              label={t("wf.delay")}
              type="number"
              min={0}
              value={draft.publish_delay_min}
              error={errors.delay ? t(errors.delay) : undefined}
              labels={ui(lang).field}
              onChange={(e) => set({ publish_delay_min: e.target.value })}
            />
          )}
        </Stack>
      </Card>

      <div className="clips-row-actions">
        <Button variant="primary" disabled={busy} onClick={() => void save()}>
          {t("common.save")}
        </Button>
        {id && (
          <Button variant="danger" disabled={busy} onClick={() => setRemoving(true)}>
            {t("wf.delete")}
          </Button>
        )}
      </div>

      {id && (
        <Card title={t("wf.runs")} headingLevel={3}>
          <DataTable
            caption={t("wf.runs")}
            columns={runColumns}
            rows={runs}
            rowKey={(r) => r.id}
            rowLabel={(r) => r.title ?? r.topic}
            labels={ui(lang).dataTable}
            empty={<EmptyState size="inline" icon="play" title={t("wf.noRuns")} />}
          />
        </Card>
      )}

      {removing && id && (
        <Dialog
          modal
          alert
          tone="danger"
          title={t("wf.deleteTitle", { name: draft.name })}
          confirmLabel={t("wf.delete")}
          labels={ui(lang).dialog}
          busy={busy}
          onCancel={() => setRemoving(false)}
          onConfirm={async () => {
            setBusy(true);
            try {
              await api(`${BASE}/workflows/${id}`, { method: "DELETE" });
              notify(t("wf.deleted", { name: draft.name }));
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
