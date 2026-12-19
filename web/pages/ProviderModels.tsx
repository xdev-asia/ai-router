import { useEffect, useRef, useState } from "react";
import { Badge, Banner, Button, Card, Dialog, Field, FormDialog, IconButton, ModelChip, ModelChipAdd, Select, Skeleton, Stack } from "@xdev-asia/ui";
import { ApiError, api, useLoad, type ModelTest, type ProviderModel, type ProviderModels as Models } from "../api";
import { t, useLang, type StringKey } from "../i18n";
import { useNotify } from "../notify";
import { TEST_ALL_LIMIT, runLimited } from "../run-limited";
import { ui } from "../ui-labels";
import { formatAgo } from "./Usage";

/** A synced list older than this is fetched again when the card opens. */
const STALE_S = 6 * 3600;

/** The name a model alias points at, without its `(level)` and `[1m]` markers. */
const bare = (model: string) => model.replace(/\[1m\]$/i, "").replace(/\([^()]*\)\s*$/, "").replace(/\[1m\]$/i, "");

const LEVELS = ["auto", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const levelLabel = (mode: string) => (LEVELS.includes(mode) ? t(`models.level.${mode}` as StringKey) : mode);

type TestAnswer = { ok: boolean; error?: string; latency_ms?: number; tested_at?: number };

type Pending =
  | { kind: "add" }
  | { kind: "testAll"; models: ProviderModel[] }
  | { kind: "disableAll"; ids: string[] }
  | { kind: "remove"; model: ProviderModel }
  | { kind: "alias"; model: ProviderModel; current: string | null }
  | null;

/**
 * A provider's Available Models card (FR-CON-11, FR-MDL-05..12): each model's id to copy, test,
 * hide or give an alias; Disable All and Active All; the provider's Thinking mode; and models the owner adds.
 */
export function ProviderModelsCard({ provider }: { provider: string }) {
  const [lang] = useLang();
  const notify = useNotify();
  const [data, reload] = useLoad<Models>(`/providers/${encodeURIComponent(provider)}/models`);
  const [aliases, reloadAliases] = useLoad<{ aliases: Record<string, string> }>("/models/aliases");
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Results of tests run since the list loaded, by model id; they win over the list's saved ones. */
  const [fresh, setFresh] = useState<Record<string, ModelTest>>({});
  /** A Test all in progress. */
  const [running, setRunning] = useState<{ done: number; n: number } | null>(null);
  /** The last Test all that had failures: its counts and the ids that failed, until the next one. */
  const [summary, setSummary] = useState<{ ok: number; failed: string[] } | null>(null);
  /** A failure of the action an open dialog asked for: shown in that dialog, which stays open. */
  const [dialogError, setDialogError] = useState<string | null>(null);

  async function run(action: () => Promise<void>, inDialog = false) {
    setBusy(true);
    setError(null);
    setDialogError(null);
    try {
      await action();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) (inDialog ? setDialogError : setError)(t("error.generic"));
    } finally {
      setBusy(false);
    }
  }

  const closeDialog = () => {
    setPending(null);
    setDialogError(null);
  };

  const [syncing, setSyncing] = useState(false);
  /** Fetches the provider's own model list. `auto`: the card opened on a stale list; says nothing unless models were added. */
  async function sync(auto = false) {
    setSyncing(true);
    setError(null);
    try {
      const r = await api<{ count: number; added: string[] }>(`/providers/${encodeURIComponent(provider)}/models/sync`, { method: "POST" });
      if (!auto || r.added.length) notify(t("models.syncDone", { count: String(r.count), added: String(r.added.length) }));
    } catch (e) {
      // The failure is kept by the gateway and shown from the reloaded list.
      if (!auto && !(e instanceof ApiError && (e.status === 401 || e.status === 502 || e.status === 409))) setError(t("error.generic"));
    } finally {
      setSyncing(false);
      reload();
    }
  }
  const autoSynced = useRef(false);
  useEffect(() => {
    if (data.status !== "ready" || autoSynced.current) return;
    const s = data.data.sync;
    if (!s?.supported || (s.synced_at !== null && Date.now() / 1000 - s.synced_at < STALE_S)) return;
    autoSynced.current = true;
    void sync(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  if (data.status !== "ready")
    return (
      <Card title={t("models.title")}>
        {data.status === "loading" ? (
          <Skeleton lines={2} announce labels={{ loading: t("loading") }} />
        ) : (
          <Banner tone="danger" title={t("error.load")} action={<Button onClick={reload}>{t("common.retry")}</Button>} />
        )}
      </Card>
    );
  const { alias, thinking, models, sync: syncState } = data.data;
  const code = (m: ProviderModel) => `${alias}/${m.id}`;
  const mode = thinking?.mode ?? "auto";
  /** The name copied: with the `(level)` suffix when a Thinking mode is set and the model takes it (FR-MDL-11). */
  const copyName = (m: ProviderModel) => (mode !== "auto" && m.thinking?.includes(mode) ? `${code(m)}(${mode})` : code(m));
  const aliasOf = (m: ProviderModel): string | null => {
    if (aliases.status !== "ready") return null;
    const names = new Set([code(m), `${provider}/${m.id}`]);
    return Object.entries(aliases.data.aliases).find(([, target]) => names.has(bare(target)))?.[0] ?? null;
  };
  const off = models.filter((m) => m.disabled);
  const on = models.filter((m) => !m.disabled);

  async function copy(m: ProviderModel) {
    const name = copyName(m);
    try {
      await navigator.clipboard.writeText(name);
      notify(t("models.copied", { name }));
    } catch {
      setError(t("error.generic"));
    }
  }

  const setThinking = (next: string) =>
    run(async () => {
      await api("/models/thinking", { method: "PUT", body: { provider, mode: next } });
      reload();
    });

  const setDisabled = (m: ProviderModel, disabled: boolean) =>
    run(async () => {
      if (disabled) await api("/models/disabled", { body: { provider, ids: [m.id] } });
      else await api(`/models/disabled?provider=${encodeURIComponent(provider)}&id=${encodeURIComponent(m.id)}`, { method: "DELETE" });
      reload();
    });

  const disableAll = (ids: string[]) =>
    run(async () => {
      await api("/models/disabled", { body: { provider, ids } });
      setPending(null);
      reload();
    }, true);

  const activeAll = () =>
    run(async () => {
      await api(`/models/disabled?provider=${encodeURIComponent(provider)}`, { method: "DELETE" });
      reload();
    });

  const remove = (m: ProviderModel) =>
    run(async () => {
      await api(`/models/custom?provider=${encodeURIComponent(provider)}&id=${encodeURIComponent(m.id)}`, { method: "DELETE" });
      notify(t("models.removed", { name: code(m) }));
      setPending(null);
      reload();
    }, true);

  /** Tests one model and keeps its result for its badge. */
  async function testOne(m: ProviderModel): Promise<TestAnswer> {
    const r = await api<TestAnswer>("/models/test", { body: { model: code(m) } });
    const result: ModelTest = { ok: r.ok, error: r.ok ? null : (r.error ?? ""), latency_ms: r.latency_ms ?? 0, tested_at: r.tested_at ?? Math.floor(Date.now() / 1000) };
    setFresh((f) => ({ ...f, [m.id]: result }));
    return r;
  }

  /** Tests each model that is on, a few at a time; all fine is a toast, any failure a banner that can hide them. */
  async function testAll(targets: ProviderModel[]) {
    setPending(null);
    setSummary(null);
    setError(null);
    setRunning({ done: 0, n: targets.length });
    const failed: string[] = [];
    const r = await runLimited(
      targets,
      TEST_ALL_LIMIT,
      async (m) => {
        const ok = (await testOne(m)).ok === true;
        if (!ok) failed.push(m.id);
        return ok;
      },
      (done) => setRunning({ done, n: targets.length }),
    );
    setRunning(null);
    if (r.failed === 0) notify(t("models.testAllDone", { n: String(r.ok) }));
    // In list order, not in the order the answers came back.
    else setSummary({ ok: r.ok, failed: targets.filter((m) => failed.includes(m.id)).map((m) => m.id) });
  }

  const hideFailed = (ids: string[]) =>
    run(async () => {
      await api("/models/disabled", { body: { provider, ids } });
      setSummary(null);
      reload();
    });

  /** The last result of a model: a test run here, else the one the gateway kept. */
  const lastTest = (m: ProviderModel): ModelTest | null => fresh[m.id] ?? m.test ?? null;

  /** Sends "hi" to the model through the gateway and says how it went. */
  async function test(m: ProviderModel) {
    setTesting(m.id);
    try {
      const r = await testOne(m);
      notify(r.ok ? t("models.testOk", { name: code(m), ms: String(r.latency_ms ?? 0) }) : t("models.testFailed", { name: code(m), error: r.error ?? "" }));
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) setError(t("error.generic"));
    } finally {
      setTesting(null);
    }
  }

  return (
    <Card
      title={t("models.title")}
      subtitle={
        syncState?.supported
          ? syncState.synced_at === null
            ? t("models.neverSynced")
            : [t("models.syncedAt", { ago: formatAgo(syncState.synced_at, lang) }), syncState.hidden?.length ? t("models.hiddenStale", { n: String(syncState.hidden.length) }) : null].filter(Boolean).join(" · ")
          : undefined
      }
      titleAside={
        thinking && (
          <Select
            aria-label={t("models.thinking")}
            value={mode}
            disabled={busy}
            onChange={(e) => void setThinking(e.target.value)}
            options={thinking.options.map((o) => ({ value: o, label: t("models.thinkingOption", { level: levelLabel(o) }) }))}
          />
        )
      }
      actions={
        <>
          {on.length > 0 && (
            <Button icon="play" disabled={running !== null || testing !== null || syncing || busy} onClick={() => setPending({ kind: "testAll", models: on })}>
              {t("models.testAll")}
            </Button>
          )}
          {syncState?.supported && (
            <Button icon="refresh" disabled={syncing || busy} onClick={() => void sync()}>
              {syncing ? t("models.syncing") : t("models.sync")}
            </Button>
          )}
          {off.length > 0 && (
            <Button icon="eye" disabled={busy} onClick={() => void activeAll()}>
              {t("models.activeAll")}
            </Button>
          )}
          {on.length > 0 && (
            <Button icon="eye-off" disabled={busy} onClick={() => setPending({ kind: "disableAll", ids: on.map((m) => m.id) })}>
              {t("models.disableAll")}
            </Button>
          )}
        </>
      }
    >
      {error && <Banner tone="danger" title={error} />}
      {running && <Banner tone="info" title={t("models.testAllProgress", { done: String(running.done), n: String(running.n) })} />}
      {summary && (
        <Banner
          tone="warn"
          title={t("models.testAllSome", { ok: String(summary.ok), failed: String(summary.failed.length) })}
          action={
            <Button icon="eye-off" disabled={busy} onClick={() => void hideFailed(summary.failed)}>
              {t("models.hideFailed")}
            </Button>
          }
        />
      )}
      {syncState?.error && <Banner tone="warn" title={t("models.syncError", { error: syncState.error })} />}
      <div className="models-list" role="list" aria-label={t("models.title")}>
        {models.map((m) => {
          const a = aliasOf(m);
          return (
            <div role="listitem" key={m.id} className="models-item">
              <ModelChip
                code={code(m)}
                dimmed={m.disabled}
                name={
                  <>
                    {a ? `${m.name} · ${a}` : m.name}
                    {m.new && (
                      <>
                        {" "}
                        <Badge status="new">{t("models.new")}</Badge>
                      </>
                    )}
                    <TestBadge result={lastTest(m)} lang={lang} />
                  </>
                }
                codeAction={<IconButton size="sm" icon="copy" label={t("models.copy", { name: copyName(m) })} onClick={() => void copy(m)} />}
                actions={
                  <>
                    <IconButton
                      size="sm"
                      icon={m.disabled ? "eye" : "eye-off"}
                      label={m.disabled ? t("models.show", { name: code(m) }) : t("models.hide", { name: code(m) })}
                      disabled={busy}
                      onClick={() => void setDisabled(m, !m.disabled)}
                    />
                    <IconButton
                      size="sm"
                      icon={testing === m.id ? "clock" : "play"}
                      label={t("models.test", { name: code(m) })}
                      disabled={testing !== null || running !== null || m.disabled}
                      onClick={() => void test(m)}
                    />
                    <IconButton size="sm" icon="tag" label={t("models.alias", { name: code(m) })} disabled={busy} onClick={() => setPending({ kind: "alias", model: m, current: a })} />
                    {m.custom && <IconButton size="sm" icon="trash" label={t("models.remove", { name: code(m) })} disabled={busy} onClick={() => setPending({ kind: "remove", model: m })} />}
                  </>
                }
              />
            </div>
          );
        })}
        <div role="listitem" className="models-item">
          <ModelChipAdd label={t("models.add")} onClick={() => setPending({ kind: "add" })} />
        </div>
      </div>
      {pending?.kind === "disableAll" && (
        <Dialog
          modal
          alert
          tone="danger"
          title={t("models.disableAllTitle")}
          labels={ui(lang).dialog}
          confirmLabel={t("models.disableAll")}
          busy={busy}
          onCancel={closeDialog}
          onConfirm={() => void disableAll(pending.ids)}
        >
          <Stack gap={2}>
            <span>{t("models.disableAllBody", { n: String(pending.ids.length) })}</span>
            {dialogError && <Banner tone="danger" title={dialogError} />}
          </Stack>
        </Dialog>
      )}
      {pending?.kind === "testAll" && (
        <Dialog
          modal
          title={t("models.testAllTitle")}
          labels={ui(lang).dialog}
          confirmLabel={t("models.testAllConfirm")}
          busy={running !== null}
          onCancel={closeDialog}
          onConfirm={() => void testAll(pending.models)}
        >
          {t("models.testAllBody", { n: String(pending.models.length) })}
        </Dialog>
      )}
      {pending?.kind === "remove" && (
        <Dialog
          modal
          alert
          tone="danger"
          title={t("ux.models.removeTitle", { name: code(pending.model) })}
          labels={ui(lang).dialog}
          confirmLabel={t("ux.models.removeConfirm")}
          busy={busy}
          onCancel={closeDialog}
          onConfirm={() => void remove(pending.model)}
        >
          <Stack gap={2}>
            <span>{t("ux.models.removeBody")}</span>
            {dialogError && <Banner tone="danger" title={dialogError} />}
          </Stack>
        </Dialog>
      )}
      {pending?.kind === "add" && (
        <AddModelDialog
          provider={provider}
          onCancel={() => setPending(null)}
          onSaved={(id) => {
            notify(t("models.added", { name: `${alias}/${id}` }));
            setPending(null);
            reload();
          }}
        />
      )}
      {pending?.kind === "alias" && (
        <AliasDialog
          target={code(pending.model)}
          current={pending.current}
          onCancel={() => setPending(null)}
          onSaved={(message) => {
            notify(message);
            setPending(null);
            reloadAliases();
          }}
        />
      )}
    </Card>
  );
}

/** "Add Custom Model": an id the provider takes, and a name to show for it. */
function AddModelDialog({ provider, onCancel, onSaved }: { provider: string; onCancel: () => void; onSaved: (id: string) => void }) {
  const [lang] = useLang();
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idOk = /^[A-Za-z0-9._:[\]-]+(\/[A-Za-z0-9._:[\]-]+)*$/.test(id.trim());

  async function submit() {
    setTried(true);
    if (!idOk) return;
    setBusy(true);
    setError(null);
    try {
      await api("/models/custom", { body: { provider, id: id.trim(), ...(name.trim() ? { name: name.trim() } : {}) } });
      onSaved(id.trim());
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return;
      setError(t("error.generic"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog title={t("models.addTitle")} submitLabel={t("models.add")} labels={ui(lang).formDialog} busy={busy} error={error ?? undefined} onCancel={onCancel} onSubmit={() => void submit()}>
      <Field
        label={t("models.id")}
        hint={t("models.idHint")}
        value={id}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setId(e.target.value)}
        error={tried && !idOk ? t("models.idRequired") : undefined}
      />
      <Field label={t("models.displayName")} hint={t("models.displayNameHint")} value={name} autoComplete="off" onChange={(e) => setName(e.target.value)} />
    </FormDialog>
  );
}

/** Gives a model a short name clients can send instead (FR-MDL-04, 09); an empty name removes the alias. */
function AliasDialog({ target, current, onCancel, onSaved }: { target: string; current: string | null; onCancel: () => void; onSaved: (message: string) => void }) {
  const [lang] = useLang();
  const [alias, setAlias] = useState(current ?? "");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = alias.trim();
  const ok = value === "" ? current !== null : /^[A-Za-z0-9._-]{1,64}$/.test(value);

  async function submit() {
    setTried(true);
    if (!ok) return;
    setBusy(true);
    setError(null);
    try {
      // The new name first: if it fails, the model keeps the alias it had.
      if (value) await api("/models/aliases", { method: "PUT", body: { alias: value, model: target } });
      if (current && current !== value) await api(`/models/aliases?alias=${encodeURIComponent(current)}`, { method: "DELETE" });
      onSaved(value ? t("models.aliasSaved", { alias: value, name: target }) : t("models.aliasRemoved", { alias: current ?? "" }));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return;
      setError(t("error.generic"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog
      title={t("models.aliasTitle", { name: target })}
      submitLabel={t("common.save")}
      labels={ui(lang).formDialog}
      busy={busy}
      error={error ?? undefined}
      onCancel={onCancel}
      onSubmit={() => void submit()}
    >
      <Field
        label={t("models.aliasField")}
        hint={t("models.aliasHint")}
        value={alias}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setAlias(e.target.value)}
        error={tried && !ok ? t("models.aliasInvalid") : undefined}
      />
    </FormDialog>
  );
}

/** A model's last test: its latency when it answered, Failed when not; the title says when, and why it failed. */
function TestBadge({ result, lang }: { result: ModelTest | null; lang: ReturnType<typeof useLang>[0] }) {
  if (!result) return null;
  const ago = formatAgo(result.tested_at, lang);
  return (
    <>
      {" "}
      {result.ok ? (
        <Badge tone="ok" title={t("models.testedOk", { ms: String(result.latency_ms), ago })}>
          {t("models.testOkBadge", { ms: String(result.latency_ms) })}
        </Badge>
      ) : (
        <Badge tone="danger" title={t("models.testedFailed", { error: result.error ?? "", ago })}>
          {t("models.testFailedBadge")}
        </Badge>
      )}
    </>
  );
}
