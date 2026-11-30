import type { Context, Hono } from "hono";
import type { System } from "./auth";
import { candidatesFor, type Candidate } from "./connections";
import type { AppEnv } from "./env";
import { allowedPatterns, allows, isBuiltinProvider, isProvider, providerDef } from "./providers";
import { checkSystem, type GateFailure, type Upstream } from "./proxy";
import { errorResponse } from "./route";

/**
 * Fine-tuning in the shape of OpenAI's API: `POST /v1/files` (multipart, with `provider`), `POST /v1/fine_tuning/jobs`
 * (`model` is `<provider>/<base model>`), then the job's state, events, checkpoints and cancel. A provider's files and
 * jobs belong to the account that made them, so each is noted (ft_file, ft_job) with its provider and connection, for
 * the system that made it; another system gets 404. A job that succeeds adds its model to ft_model, pinned to that
 * account (candidatesFor), and answers `fine_tuned_model` as `<provider>/<model>`, which the chat paths take as it is.
 *
 * Providers: OpenAI (no new jobs from 2026-12-15, by its own deprecation page), Nebius Token Factory, any custom
 * provider in OpenAI format (all three as OpenAI's API), and Together (its own paths and fields, translated here).
 * None has been called against the live service from here.
 */

const MAX_UPLOAD = 95 * 1024 * 1024; // a Worker takes request bodies up to 100 MB on the Free and Pro plans
const FT_ID = /^[A-Za-z0-9_.:-]{1,200}$/;

type Status = "validating_files" | "queued" | "running" | "succeeded" | "failed" | "cancelled";

interface Backend {
  base: string;
  /** "openai": the paths and fields of OpenAI's API; "together": Together's, translated. */
  dialect: "openai" | "together";
}

/** Where `provider` takes fine-tuning, or null when it does not here. */
export function backendOf(provider: string): Backend | null {
  if (provider === "together") return { base: "https://api.together.xyz/v1", dialect: "together" };
  // Token Factory's host, not the chat provider's older api.studio.nebius.ai.
  if (provider === "nebius") return { base: "https://api.tokenfactory.nebius.com/v1", dialect: "openai" };
  if (provider === "openai") return { base: "https://api.openai.com/v1", dialect: "openai" };
  // Any other built-in: no. A custom provider in OpenAI format (custom-providers.ts) is taken to speak OpenAI's API.
  if (!isProvider(provider) || isBuiltinProvider(provider)) return null;
  const def = providerDef(provider);
  return def.format === "openai" && def.baseUrl ? { base: def.baseUrl, dialect: "openai" } : null;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const now = () => Math.floor(Date.now() / 1000);

/** The account `connection` (null: the key in the environment) of `provider`, with its key, or null when it is gone. */
async function accountOf(c: Context<AppEnv>, upstream: Upstream, provider: string, systemId: string, connection: string | null): Promise<{ cand: Candidate; key: string } | null> {
  const cand = (await candidatesFor(c.env, provider, systemId, now(), upstream)).find((x) => x.connection === connection);
  const key = cand ? await cand.key() : null;
  return cand && typeof key === "string" ? { cand, key } : null;
}

const gone = () => errorResponse(410, "the account that made this is gone or cannot be used", "invalid_request_error", "not_found");

async function call(upstream: Upstream, req: Request, provider: string): Promise<Response> {
  try {
    return await upstream(req);
  } catch {
    return errorResponse(502, `could not reach ${provider}`, "api_error");
  }
}

function passOn(up: Response, body?: unknown): Response {
  const h = new Headers({ "cache-control": "no-store" });
  const t = up.headers.get("content-type");
  if (t) h.set("content-type", t);
  return body === undefined ? new Response(up.body, { status: up.status, headers: h }) : json(body, up.status);
}

const auth = (key: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${key}`, ...extra });

// ---- Together's dialect [Unverified: the status names and the event and checkpoint shapes beyond those in its API reference]

const TOGETHER_STATUS: Record<string, Status> = {
  pending: "queued",
  queued: "queued",
  running: "running",
  compressing: "running",
  uploading: "running",
  cancel_requested: "running",
  completed: "succeeded",
  error: "failed",
  failed: "failed",
  user_error: "failed",
  cancelled: "cancelled",
};

const seconds = (v: unknown): number | null => (typeof v === "number" ? v : typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Math.floor(Date.parse(v) / 1000) : null);

/** A Together fine-tune as an OpenAI fine_tuning.job. */
export function togetherJob(j: Record<string, unknown>): Record<string, unknown> {
  const status = TOGETHER_STATUS[String(j.status ?? "").toLowerCase()] ?? "queued";
  return {
    id: j.id,
    object: "fine_tuning.job",
    model: j.model,
    created_at: seconds(j.created_at),
    finished_at: status === "succeeded" || status === "failed" || status === "cancelled" ? seconds(j.updated_at) : null,
    status,
    fine_tuned_model: status === "succeeded" && typeof j.output_name === "string" ? j.output_name : null,
    training_file: j.training_file ?? null,
    validation_file: j.validation_file ?? null,
    trained_tokens: typeof j.trained_tokens === "number" ? j.trained_tokens : null,
    error: status === "failed" ? { message: typeof j.message === "string" ? j.message : "the job failed" } : null,
  };
}

/** An OpenAI job request as Together's: `method` becomes `training_method`, the hyperparameters top-level fields. */
export function togetherCreate(b: Record<string, unknown>): Record<string, unknown> {
  const { method, hyperparameters, integrations: _i, metadata: _m, ...rest } = b;
  const out: Record<string, unknown> = { ...rest };
  const m = method && typeof method === "object" ? (method as Record<string, unknown>) : null;
  const type = typeof m?.type === "string" ? m.type : null;
  const inner = type && m?.[type] && typeof m[type] === "object" ? ((m[type] as Record<string, unknown>).hyperparameters as Record<string, unknown> | undefined) : undefined;
  const hp = { ...(hyperparameters && typeof hyperparameters === "object" ? (hyperparameters as Record<string, unknown>) : {}), ...(inner ?? {}) };
  if (type && out.training_method === undefined) out.training_method = { method: type === "dpo" ? "dpo" : "sft" };
  if (typeof hp.n_epochs === "number" && out.n_epochs === undefined) out.n_epochs = hp.n_epochs;
  if (typeof hp.batch_size === "number" && out.batch_size === undefined) out.batch_size = hp.batch_size;
  if (typeof hp.learning_rate === "number" && out.learning_rate === undefined) out.learning_rate = hp.learning_rate;
  return out;
}

// ---- the routes

interface FileRow {
  id: string;
  provider: string;
  connection: string | null;
  filename: string;
  purpose: string;
  bytes: number;
  created_at: number;
}
interface JobRow {
  id: string;
  provider: string;
  connection: string | null;
  base_model: string;
  training_file: string;
  validation_file: string | null;
  status: string;
  fine_tuned_model: string | null;
  error: string | null;
  trained_tokens: number | null;
  created_at: number;
  updated_at: number;
}

const fileObject = (r: FileRow) => ({ id: r.id, object: "file", bytes: r.bytes, created_at: r.created_at, filename: r.filename, purpose: r.purpose, provider: r.provider });
const jobObject = (r: JobRow) => ({
  id: r.id,
  object: "fine_tuning.job",
  model: `${r.provider}/${r.base_model}`,
  created_at: r.created_at,
  status: r.status,
  fine_tuned_model: r.fine_tuned_model ? `${r.provider}/${r.fine_tuned_model}` : null,
  training_file: r.training_file,
  validation_file: r.validation_file,
  trained_tokens: r.trained_tokens,
  error: r.error ? { message: r.error } : null,
});

async function sha256Of(file: File): Promise<string> {
  const ds = new crypto.DigestStream("SHA-256");
  await file.stream().pipeTo(ds);
  return [...new Uint8Array(await ds.digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The job's state from the provider's answer: noted in ft_job, and its model in ft_model once it succeeded. */
async function noteJob(db: D1Database, systemId: string, row: Pick<JobRow, "id" | "provider" | "connection" | "base_model">, j: Record<string, unknown>): Promise<void> {
  const status = typeof j.status === "string" ? j.status : "queued";
  const ft = typeof j.fine_tuned_model === "string" && j.fine_tuned_model ? j.fine_tuned_model : null;
  const err = j.error && typeof j.error === "object" && typeof (j.error as { message?: unknown }).message === "string" ? (j.error as { message: string }).message.slice(0, 500) : null;
  const tokens = typeof j.trained_tokens === "number" ? j.trained_tokens : null;
  const t = now();
  const stmts = [
    db.prepare("UPDATE ft_job SET status = ?, fine_tuned_model = COALESCE(?, fine_tuned_model), error = ?, trained_tokens = COALESCE(?, trained_tokens), updated_at = ? WHERE system_id = ? AND id = ?").bind(status, ft, err, tokens, t, systemId, row.id),
  ];
  if (status === "succeeded" && ft) {
    stmts.push(
      db
        .prepare(
          "INSERT INTO ft_model (provider, model, connection, pinned, job_id, system_id, base_model, kind, created_at) VALUES (?, ?, ?, 1, ?, ?, ?, 'hosted', ?) ON CONFLICT (provider, model) DO NOTHING",
        )
        .bind(row.provider, ft, row.connection, row.id, systemId, row.base_model, t),
    );
  }
  await db.batch(stmts);
}

/** The provider's job answer in OpenAI's shape, with `model` and `fine_tuned_model` as gateway names. */
function gatewayJob(provider: string, j: Record<string, unknown>): Record<string, unknown> {
  const out = { ...j };
  if (typeof out.model === "string" && !out.model.startsWith(`${provider}/`)) out.model = `${provider}/${out.model}`;
  if (typeof out.fine_tuned_model === "string" && out.fine_tuned_model) out.fine_tuned_model = `${provider}/${out.fine_tuned_model}`;
  return out;
}

export function fineTuningRoutes(r: Hono<AppEnv>, upstream: Upstream, gateError: (g: GateFailure) => Response): void {
  const gate = async (c: Context<AppEnv>): Promise<System | Response> => {
    const g = await checkSystem(c.env, c.req.raw, false);
    return g.ok ? g.system : gateError(g);
  };

  r.post("/v1/files", async (c) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    if (Number(c.req.header("content-length") ?? 0) > MAX_UPLOAD) return errorResponse(413, `files are at most ${MAX_UPLOAD / 1024 / 1024} MB here`, "invalid_request_error");
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return errorResponse(400, "body must be multipart/form-data", "invalid_request_error");
    }
    const provider = String(form.get("provider") ?? c.req.query("provider") ?? "");
    const be = backendOf(provider);
    if (!be) return errorResponse(400, "provider: openai, nebius, together or an OpenAI-format custom provider", "invalid_request_error");
    // Uploading is for a system that may use some model of the provider.
    if (!allowedPatterns(system.allowed_models).some((p) => p === "*" || p.startsWith(`${provider}/`))) {
      return errorResponse(403, "this system may not use this provider", "permission_error", "model_not_allowed");
    }
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) return errorResponse(400, "file: the training data (JSONL)", "invalid_request_error");
    if (file.size > MAX_UPLOAD) return errorResponse(413, `files are at most ${MAX_UPLOAD / 1024 / 1024} MB here`, "invalid_request_error");
    const purpose = String(form.get("purpose") ?? "fine-tune");
    const filename = (file.name || "data.jsonl").slice(0, 128);
    const sha256 = await sha256Of(file);

    const out = new FormData();
    out.set("purpose", purpose);
    out.set("file", file, filename);
    if (be.dialect === "together") {
      out.set("file_name", filename);
      out.set("file_type", filename.endsWith(".parquet") ? "parquet" : filename.endsWith(".csv") ? "csv" : "jsonl");
    }
    const path = be.dialect === "together" ? "/files/upload" : "/files";
    let last: Response | null = null;
    for (const cand of await candidatesFor(c.env, provider, system.id, now(), upstream)) {
      const key = await cand.key();
      if (typeof key !== "string") continue;
      const up = await call(upstream, new Request(`${be.base}${path}`, { method: "POST", headers: auth(key), body: out }), provider);
      if (up.status === 401 || up.status === 403 || up.status === 429 || up.status >= 500) {
        last = passOn(up);
        continue;
      }
      if (!up.ok) return passOn(up);
      const j = (await up.json().catch(() => null)) as Record<string, unknown> | null;
      if (!j || typeof j.id !== "string" || !FT_ID.test(j.id)) return errorResponse(502, `${provider} answered no file id`, "api_error");
      const row: FileRow = { id: j.id, provider, connection: cand.connection, filename, purpose, bytes: file.size, created_at: now() };
      await c.env.DB.prepare("INSERT OR REPLACE INTO ft_file (id, provider, connection, system_id, filename, purpose, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(row.id, provider, row.connection, system.id, filename, purpose, row.bytes, sha256, row.created_at)
        .run();
      return json({ ...fileObject(row), sha256 });
    }
    return last ?? errorResponse(500, `not_configured: no key for ${provider}`, "server_error", "not_configured");
  });

  r.get("/v1/files", async (c) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    const rows = await c.env.DB.prepare("SELECT * FROM ft_file WHERE system_id = ? ORDER BY created_at DESC LIMIT 1000").bind(system.id).all<FileRow>();
    return json({ object: "list", data: rows.results.map(fileObject), has_more: false });
  });

  const fileRow = (c: Context<AppEnv>, systemId: string) => {
    const id = c.req.param("id") ?? "";
    return FT_ID.test(id) ? c.env.DB.prepare("SELECT * FROM ft_file WHERE system_id = ? AND id = ?").bind(systemId, id).first<FileRow>() : Promise.resolve(null);
  };

  r.get("/v1/files/:id", async (c) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    const row = await fileRow(c, system.id);
    return row ? json(fileObject(row)) : errorResponse(404, `no file ${c.req.param("id")}`, "invalid_request_error", "not_found");
  });

  r.get("/v1/files/:id/content", async (c) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    const row = await fileRow(c, system.id);
    if (!row) return errorResponse(404, `no file ${c.req.param("id")}`, "invalid_request_error", "not_found");
    const be = backendOf(row.provider);
    const acc = be && (await accountOf(c, upstream, row.provider, system.id, row.connection));
    if (!be || !acc) return gone();
    return passOn(await call(upstream, new Request(`${be.base}/files/${encodeURIComponent(row.id)}/content`, { headers: auth(acc.key) }), row.provider));
  });

  r.delete("/v1/files/:id", async (c) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    const row = await fileRow(c, system.id);
    if (!row) return errorResponse(404, `no file ${c.req.param("id")}`, "invalid_request_error", "not_found");
    const be = backendOf(row.provider);
    const acc = be && (await accountOf(c, upstream, row.provider, system.id, row.connection));
    if (!be || !acc) return gone();
    const up = await call(upstream, new Request(`${be.base}/files/${encodeURIComponent(row.id)}`, { method: "DELETE", headers: auth(acc.key) }), row.provider);
    if (up.ok || up.status === 404) await c.env.DB.prepare("DELETE FROM ft_file WHERE system_id = ? AND id = ?").bind(system.id, row.id).run();
    return up.ok ? json({ id: row.id, object: "file", deleted: true }) : passOn(up);
  });

  r.post("/v1/fine_tuning/jobs", async (c) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!b || typeof b !== "object" || Array.isArray(b)) return errorResponse(400, "body must be a JSON object", "invalid_request_error");
    const raw = typeof b.model === "string" ? b.model : "";
    const i = raw.indexOf("/");
    const provider = i > 0 ? raw.slice(0, i) : "";
    const base = raw.slice(i + 1);
    const be = backendOf(provider);
    if (!be || !base) return errorResponse(400, "model: <provider>/<base model>, the provider one of openai, nebius, together or an OpenAI-format custom provider", "invalid_request_error", "model_not_found");
    if (!allows(allowedPatterns(system.allowed_models), raw)) return errorResponse(403, "this system may not use this model", "permission_error", "model_not_allowed");
    const tf = typeof b.training_file === "string" ? b.training_file : "";
    const file = FT_ID.test(tf) ? await c.env.DB.prepare("SELECT * FROM ft_file WHERE system_id = ? AND id = ?").bind(system.id, tf).first<FileRow>() : null;
    if (!file || file.provider !== provider) return errorResponse(400, `training_file: a file this system uploaded to ${provider} through the gateway`, "invalid_request_error");
    const vf = typeof b.validation_file === "string" ? b.validation_file : null;
    if (vf) {
      const v = await c.env.DB.prepare("SELECT provider, connection FROM ft_file WHERE system_id = ? AND id = ?").bind(system.id, vf).first<{ provider: string; connection: string | null }>();
      if (!v || v.provider !== provider || v.connection !== file.connection) return errorResponse(400, "validation_file: a file uploaded with the same account as training_file", "invalid_request_error");
    }
    // The files are the account's: the job goes to the account that holds them.
    const acc = await accountOf(c, upstream, provider, system.id, file.connection);
    if (!acc) return gone();
    const body = be.dialect === "together" ? togetherCreate({ ...b, model: base }) : { ...b, model: base };
    const path = be.dialect === "together" ? "/fine-tunes" : "/fine_tuning/jobs";
    const up = await call(upstream, new Request(`${be.base}${path}`, { method: "POST", headers: auth(acc.key, { "content-type": "application/json" }), body: JSON.stringify(body) }), provider);
    if (!up.ok) return passOn(up);
    const raw2 = (await up.json().catch(() => null)) as Record<string, unknown> | null;
    const j = raw2 && be.dialect === "together" ? togetherJob(raw2) : raw2;
    if (!j || typeof j.id !== "string" || !FT_ID.test(j.id)) return errorResponse(502, `${provider} answered no job id`, "api_error");
    const m = b.method && typeof b.method === "object" ? (b.method as { type?: unknown }).type : null;
    const t = now();
    await c.env.DB.prepare(
      "INSERT OR REPLACE INTO ft_job (id, provider, connection, system_id, base_model, training_file, validation_file, method, hyperparameters, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(j.id, provider, file.connection, system.id, base, tf, vf, typeof m === "string" ? m : null, JSON.stringify(b.method ?? b.hyperparameters ?? null).slice(0, 4000), String(j.status ?? "queued"), t, t)
      .run();
    await noteJob(c.env.DB, system.id, { id: j.id, provider, connection: file.connection, base_model: base }, j);
    return json(gatewayJob(provider, j));
  });

  r.get("/v1/fine_tuning/jobs", async (c) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    const rows = await c.env.DB.prepare("SELECT * FROM ft_job WHERE system_id = ? ORDER BY created_at DESC LIMIT 1000").bind(system.id).all<JobRow>();
    return json({ object: "list", data: rows.results.map(jobObject), has_more: false });
  });

  /** One job's call to its provider, through the account that made it. */
  const jobCall = (what: "get" | "events" | "checkpoints" | "cancel") => async (c: Context<AppEnv>) => {
    const system = await gate(c);
    if (system instanceof Response) return system;
    const id = c.req.param("id") ?? "";
    const row = FT_ID.test(id) ? await c.env.DB.prepare("SELECT * FROM ft_job WHERE system_id = ? AND id = ?").bind(system.id, id).first<JobRow>() : null;
    if (!row) return errorResponse(404, `no fine-tuning job ${id}`, "invalid_request_error", "not_found");
    const be = backendOf(row.provider);
    const acc = be && (await accountOf(c, upstream, row.provider, system.id, row.connection));
    if (!be || !acc) return gone();
    const root = be.dialect === "together" ? `${be.base}/fine-tunes/${encodeURIComponent(id)}` : `${be.base}/fine_tuning/jobs/${encodeURIComponent(id)}`;
    const query = new URL(c.req.url).search;
    const url = what === "get" ? root : what === "cancel" ? `${root}/cancel` : `${root}/${what}${query}`;
    const up = await call(upstream, new Request(url, { method: what === "cancel" ? "POST" : "GET", headers: auth(acc.key) }), row.provider);
    if (!up.ok) return passOn(up);
    const j = (await up.json().catch(() => null)) as Record<string, unknown> | null;
    if (!j) return errorResponse(502, `${row.provider} answered something that is not JSON`, "api_error");
    if (what === "events" || what === "checkpoints") {
      if (be.dialect !== "together") return json(j);
      const data = Array.isArray(j.data) ? j.data : [];
      return json({
        object: "list",
        has_more: false,
        data:
          what === "events"
            ? data.map((e: Record<string, unknown>, n: number) => ({ object: "fine_tuning.job.event", id: `${id}-event-${n}`, created_at: seconds(e.created_at), level: e.level ?? "info", message: e.message ?? "", type: e.type ?? "message" }))
            : data,
      });
    }
    const job = be.dialect === "together" ? togetherJob(j) : j;
    await noteJob(c.env.DB, system.id, row, job);
    return json(gatewayJob(row.provider, job));
  };
  r.get("/v1/fine_tuning/jobs/:id", jobCall("get"));
  r.get("/v1/fine_tuning/jobs/:id/events", jobCall("events"));
  r.get("/v1/fine_tuning/jobs/:id/checkpoints", jobCall("checkpoints"));
  r.post("/v1/fine_tuning/jobs/:id/cancel", jobCall("cancel"));
}

const KINDS = new Set(["hosted", "adapter", "fused", "gguf", "voice"]);
const ARTIFACT = /^(r2|hf|file|https|s3):\/\/\S{1,500}$/;

/**
 * The console's view: jobs and models, and models trained elsewhere (mac/finetune) registered by hand with where
 * their files are kept. Nothing here holds a key.
 */
export function fineTuningAdminRoutes(a: Hono<AppEnv>): void {
  a.get("/fine-tuning", async (c) => {
    const [jobs, models] = await c.env.DB.batch([
      c.env.DB.prepare("SELECT id, provider, connection, system_id, base_model, method, status, fine_tuned_model, error, trained_tokens, created_at, updated_at FROM ft_job ORDER BY created_at DESC LIMIT 500"),
      c.env.DB.prepare("SELECT * FROM ft_model ORDER BY created_at DESC LIMIT 500"),
    ]);
    return c.json({ jobs: jobs!.results, models: models!.results });
  });

  a.post("/fine-tuned-models", async (c) => {
    const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const s = (k: string, max = 300) => (typeof b?.[k] === "string" && (b[k] as string).trim() && (b[k] as string).length <= max ? (b[k] as string).trim() : null);
    const provider = s("provider", 100);
    const model = s("model");
    const base = s("base_model");
    const kind = s("kind", 20) ?? "gguf";
    if (!provider || !isProvider(provider)) return c.json({ error: "invalid_input", field: "provider", hint: "a provider id, such as the custom provider of the Mac" }, 400);
    if (!model || !/^[A-Za-z0-9._:\/@+-]+$/.test(model)) return c.json({ error: "invalid_input", field: "model" }, 400);
    if (!base) return c.json({ error: "invalid_input", field: "base_model" }, 400);
    if (!KINDS.has(kind)) return c.json({ error: "invalid_input", field: "kind", hint: [...KINDS].join(", ") }, 400);
    const uri = s("artifact_uri", 500);
    if (uri && !ARTIFACT.test(uri)) return c.json({ error: "invalid_input", field: "artifact_uri", hint: "r2://, hf://, file://, s3:// or https://" }, 400);
    const sha = s("artifact_sha256", 64);
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) return c.json({ error: "invalid_input", field: "artifact_sha256" }, 400);
    const ds = s("dataset_sha256", 64);
    if (ds && !/^[0-9a-f]{64}$/.test(ds)) return c.json({ error: "invalid_input", field: "dataset_sha256" }, 400);
    const bytes = typeof b?.artifact_bytes === "number" && Number.isSafeInteger(b.artifact_bytes) && b.artifact_bytes >= 0 ? b.artifact_bytes : null;
    await c.env.DB.prepare(
      `INSERT INTO ft_model (provider, model, connection, pinned, base_model, kind, dataset_sha256, artifact_uri, artifact_sha256, artifact_bytes, artifact_format, quant, notes, created_at)
       VALUES (?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, model) DO UPDATE SET base_model = excluded.base_model, kind = excluded.kind, dataset_sha256 = excluded.dataset_sha256,
         artifact_uri = excluded.artifact_uri, artifact_sha256 = excluded.artifact_sha256, artifact_bytes = excluded.artifact_bytes,
         artifact_format = excluded.artifact_format, quant = excluded.quant, notes = excluded.notes`,
    )
      .bind(provider, model, base, kind, ds, uri, sha, bytes, s("artifact_format", 30), s("quant", 30), s("notes", 1000), now())
      .run();
    return c.json({ provider, model, name: `${provider}/${model}` }, 201);
  });

  a.delete("/fine-tuned-models/:provider/:model{.+}", async (c) => {
    const r = await c.env.DB.prepare("DELETE FROM ft_model WHERE provider = ? AND model = ?").bind(c.req.param("provider"), c.req.param("model")).run();
    return r.meta.changes ? c.body(null, 204) : c.json({ error: "not_found" }, 404);
  });
}
