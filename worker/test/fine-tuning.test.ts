import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { togetherCreate, togetherJob } from "../fine-tuning";
import { ADMIN_TOKEN, addSystem, call, fakeUpstream, reset, type FakeUpstream } from "./helpers";

// Every key below is a fake value made up for these tests. The env has openai's key "sk-test-openai".

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const bearer = (token: string, init: RequestInit = {}): RequestInit => ({ ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string> | undefined) } });
const postJson = (token: string, body: unknown) => bearer(token, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const upload = (token: string, fields: Record<string, string>, content = '{"messages":[]}\n') => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  f.set("file", new File([content], "train.jsonl", { type: "application/jsonl" }));
  return bearer(token, { method: "POST", body: f });
};
const admin = (method: string, path: string, body?: unknown) =>
  call(fakeUpstream(() => json({})), `/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
async function addConnection(provider: string, apiKey: string, name: string, priority?: number): Promise<string> {
  const r = await admin("POST", "/connections", { provider, name, api_key: apiKey, ...(priority === undefined ? {} : { priority }) });
  expect(r.res.status, r.text).toBe(201);
  return (JSON.parse(r.text) as { id: string }).id;
}
const allow = (id: string, patterns: string[]) => env.DB.prepare("UPDATE system SET allowed_models = ? WHERE id = ?").bind(JSON.stringify(patterns), id).run();
const sha256 = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

beforeEach(reset);

describe("fine-tuning, OpenAI's API", () => {
  it("uploads a file, starts a job with the account that holds it, follows it and pins the model it makes", async () => {
    const token = await addSystem("ft");
    await allow("ft", ["openai/*"]);
    let state = "running";
    const up: FakeUpstream = fakeUpstream((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/v1/files" && req.method === "POST") return json({ id: "file-abc", object: "file", bytes: 16, purpose: "fine-tune" });
      if (u.pathname === "/v1/fine_tuning/jobs" && req.method === "POST") return json({ id: "ftjob-1", object: "fine_tuning.job", model: "gpt-4.1-mini-2025-04-14", status: "validating_files" });
      if (u.pathname === "/v1/fine_tuning/jobs/ftjob-1")
        return json({ id: "ftjob-1", object: "fine_tuning.job", model: "gpt-4.1-mini-2025-04-14", status: state, fine_tuned_model: state === "succeeded" ? "ft:gpt-4.1-mini:org::abc" : null, trained_tokens: 1200 });
      if (u.pathname === "/v1/fine_tuning/jobs/ftjob-1/events") return json({ object: "list", data: [{ object: "fine_tuning.job.event", message: "step 1" }], has_more: false });
      if (u.pathname === "/v1/chat/completions") return json({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
      return json({ error: { message: `no ${u.pathname}` } }, 404);
    });

    const f = await call(up, "/v1/files", upload(token, { provider: "openai", purpose: "fine-tune" }));
    expect(f.res.status, f.text).toBe(200);
    expect(JSON.parse(f.text)).toMatchObject({ id: "file-abc", object: "file", provider: "openai", filename: "train.jsonl", sha256: await sha256('{"messages":[]}\n') });
    expect(up.calls[0]!.url).toBe("https://api.openai.com/v1/files");
    expect(up.calls[0]!.headers.get("authorization")).toBe("Bearer sk-test-openai");
    // The provider field stays here.
    expect(up.bodies[0]).not.toContain('name="provider"');

    const job = await call(up, "/v1/fine_tuning/jobs", postJson(token, { model: "openai/gpt-4.1-mini-2025-04-14", training_file: "file-abc", method: { type: "supervised" } }));
    expect(job.res.status, job.text).toBe(200);
    expect(JSON.parse(job.text)).toMatchObject({ id: "ftjob-1", model: "openai/gpt-4.1-mini-2025-04-14", status: "validating_files" });
    expect(JSON.parse(up.bodies[1]!)).toEqual({ model: "gpt-4.1-mini-2025-04-14", training_file: "file-abc", method: { type: "supervised" } });

    expect(JSON.parse((await call(up, "/v1/fine_tuning/jobs/ftjob-1", bearer(token))).text)).toMatchObject({ status: "running", fine_tuned_model: null });
    expect(JSON.parse((await call(up, "/v1/fine_tuning/jobs/ftjob-1/events?limit=5", bearer(token))).text).data[0].message).toBe("step 1");
    expect(up.calls.at(-1)!.url).toBe("https://api.openai.com/v1/fine_tuning/jobs/ftjob-1/events?limit=5");

    state = "succeeded";
    const done = JSON.parse((await call(up, "/v1/fine_tuning/jobs/ftjob-1", bearer(token))).text) as { fine_tuned_model: string };
    expect(done.fine_tuned_model).toBe("openai/ft:gpt-4.1-mini:org::abc");

    const list = JSON.parse((await call(up, "/v1/fine_tuning/jobs", bearer(token))).text) as { data: { id: string; status: string }[] };
    expect(list.data).toEqual([expect.objectContaining({ id: "ftjob-1", status: "succeeded", fine_tuned_model: "openai/ft:gpt-4.1-mini:org::abc", trained_tokens: 1200 })]);

    const models = JSON.parse((await admin("GET", "/fine-tuning")).text) as { models: { provider: string; model: string; kind: string; connection: string | null }[] };
    expect(models.models).toEqual([expect.objectContaining({ provider: "openai", model: "ft:gpt-4.1-mini:org::abc", kind: "hosted", connection: null })]);

    // The model it made is called like any other.
    const chat = await call(up, "/v1/chat/completions", postJson(token, { model: done.fine_tuned_model, messages: [{ role: "user", content: "hi" }] }));
    expect(chat.res.status, chat.text).toBe(200);
    expect(JSON.parse(up.bodies.at(-1)!).model).toBe("ft:gpt-4.1-mini:org::abc");
  });

  it("keeps files and jobs to the system that made them, and refuses a file of another provider", async () => {
    const a = await addSystem("a");
    const b = await addSystem("b");
    await allow("a", ["openai/*", "nebius/*"]);
    await allow("b", ["openai/*"]);
    const up = fakeUpstream((req) => (new URL(req.url).pathname.endsWith("/files") ? json({ id: "file-x" }) : json({ id: "ftjob-x", status: "queued" })));
    await call(up, "/v1/files", upload(a, { provider: "openai" }));
    expect((await call(up, "/v1/files/file-x", bearer(b))).res.status).toBe(404);
    expect((await call(up, "/v1/fine_tuning/jobs", postJson(b, { model: "openai/gpt-4.1-mini", training_file: "file-x" }))).res.status).toBe(400);
    expect((await call(up, "/v1/fine_tuning/jobs", postJson(a, { model: "nebius/meta-llama/Llama-3.1-8B-Instruct", training_file: "file-x" }))).res.status).toBe(400);
    // b may not upload to nebius at all, and nobody to a provider without fine-tuning here.
    expect((await call(up, "/v1/files", upload(b, { provider: "nebius" }))).res.status).toBe(403);
    expect((await call(up, "/v1/files", upload(a, { provider: "groq" }))).res.status).toBe(400);
    expect(JSON.parse((await call(up, "/v1/files", bearer(a))).text).data).toEqual([expect.objectContaining({ id: "file-x" })]);
    expect(JSON.parse((await call(up, "/v1/files", bearer(b))).text).data).toEqual([]);
  });

  it("Nebius goes to Token Factory's host with its own hyperparameters passed on", async () => {
    const token = await addSystem("nb");
    await allow("nb", ["nebius/*"]);
    await addConnection("nebius", "nb-fake-key-0001-abcd", "main");
    const up = fakeUpstream((req) => (new URL(req.url).pathname.endsWith("/files") ? json({ id: "file-n" }) : json({ id: "ftjob-n", status: "queued", model: "meta-llama/Llama-3.1-8B-Instruct" })));
    await call(up, "/v1/files", upload(token, { provider: "nebius" }));
    expect(up.calls[0]!.url).toBe("https://api.tokenfactory.nebius.com/v1/files");
    const r = await call(up, "/v1/fine_tuning/jobs", postJson(token, { model: "nebius/meta-llama/Llama-3.1-8B-Instruct", training_file: "file-n", hyperparameters: { lora: true, lora_r: 16, learning_rate: 0.0001 } }));
    expect(r.res.status, r.text).toBe(200);
    expect(JSON.parse(r.text).model).toBe("nebius/meta-llama/Llama-3.1-8B-Instruct");
    expect(up.calls[1]!.url).toBe("https://api.tokenfactory.nebius.com/v1/fine_tuning/jobs");
    expect(JSON.parse(up.bodies[1]!).hyperparameters).toEqual({ lora: true, lora_r: 16, learning_rate: 0.0001 });
  });
});

describe("fine-tuning, Together's API", () => {
  it("translates the upload, the job and its state", async () => {
    const token = await addSystem("tg");
    await allow("tg", ["together/*"]);
    await addConnection("together", "tg-fake-key-0001-abcd", "main");
    let status = "running";
    const up = fakeUpstream((req) => {
      const u = new URL(req.url);
      if (u.pathname === "/v1/files/upload") return json({ id: "file-t", object: "file" });
      if (u.pathname === "/v1/fine-tunes" && req.method === "POST") return json({ id: "ft-t1", status: "pending", model: "Qwen/Qwen3-8B", created_at: "2026-11-30T10:00:00Z" });
      if (u.pathname === "/v1/fine-tunes/ft-t1") return json({ id: "ft-t1", status, model: "Qwen/Qwen3-8B", output_name: "me/Qwen3-8B-ft-abc", created_at: "2026-11-30T10:00:00Z", updated_at: "2026-11-30T11:00:00Z" });
      if (u.pathname === "/v1/fine-tunes/ft-t1/events") return json({ data: [{ message: "epoch 1", created_at: "2026-11-30T10:30:00Z", level: "info" }] });
      return json({ error: "no" }, 404);
    });
    const f = await call(up, "/v1/files", upload(token, { provider: "together" }));
    expect(f.res.status, f.text).toBe(200);
    expect(up.calls[0]!.url).toBe("https://api.together.xyz/v1/files/upload");
    expect(up.bodies[0]).toContain('name="file_name"');
    expect(up.bodies[0]).toContain("jsonl");

    const j = await call(up, "/v1/fine_tuning/jobs", postJson(token, { model: "together/Qwen/Qwen3-8B", training_file: "file-t", method: { type: "dpo", dpo: { hyperparameters: { n_epochs: 2 } } }, training_type: { type: "Lora", lora_r: 8 } }));
    expect(j.res.status, j.text).toBe(200);
    expect(JSON.parse(j.text)).toMatchObject({ id: "ft-t1", object: "fine_tuning.job", status: "queued", model: "together/Qwen/Qwen3-8B" });
    expect(up.calls[1]!.url).toBe("https://api.together.xyz/v1/fine-tunes");
    expect(JSON.parse(up.bodies[1]!)).toEqual({ model: "Qwen/Qwen3-8B", training_file: "file-t", training_method: { method: "dpo" }, n_epochs: 2, training_type: { type: "Lora", lora_r: 8 } });

    expect(JSON.parse((await call(up, "/v1/fine_tuning/jobs/ft-t1", bearer(token))).text)).toMatchObject({ status: "running", fine_tuned_model: null });
    const ev = JSON.parse((await call(up, "/v1/fine_tuning/jobs/ft-t1/events", bearer(token))).text) as { data: { message: string; object: string }[] };
    expect(ev.data[0]).toMatchObject({ object: "fine_tuning.job.event", message: "epoch 1" });
    status = "completed";
    expect(JSON.parse((await call(up, "/v1/fine_tuning/jobs/ft-t1", bearer(token))).text)).toMatchObject({ status: "succeeded", fine_tuned_model: "together/me/Qwen3-8B-ft-abc" });
  });

  it("maps statuses and fields", () => {
    expect(togetherJob({ id: "x", status: "error", message: "bad data" })).toMatchObject({ status: "failed", error: { message: "bad data" } });
    expect(togetherJob({ id: "x", status: "cancelled" })).toMatchObject({ status: "cancelled" });
    expect(togetherCreate({ model: "m", training_file: "f", hyperparameters: { n_epochs: 3, learning_rate: 0.001 } })).toEqual({ model: "m", training_file: "f", n_epochs: 3, learning_rate: 0.001 });
  });
});

describe("fine-tuned models pinned to their account", () => {
  it("a hosted model only goes to the account that made it; others still go anywhere", async () => {
    const token = await addSystem("pin");
    await allow("pin", ["together/*"]);
    const first = await addConnection("together", "tg-fake-key-0001-first", "first", 1);
    const second = await addConnection("together", "tg-fake-key-0002-second", "second", 2);
    await env.DB.prepare("INSERT INTO ft_model (provider, model, connection, pinned, base_model, kind, created_at) VALUES ('together', 'me/mine', ?, 1, 'Qwen/Qwen3-8B', 'hosted', 0)").bind(second).run();
    const up = fakeUpstream(() => json({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const chat = (model: string) => call(up, "/v1/chat/completions", postJson(token, { model, messages: [{ role: "user", content: "hi" }] }));
    expect((await chat("together/me/mine")).res.status).toBe(200);
    expect(up.calls.at(-1)!.headers.get("authorization")).toBe("Bearer tg-fake-key-0002-second");
    expect((await chat("together/Qwen/Qwen3-8B")).res.status).toBe(200);
    expect(up.calls.at(-1)!.headers.get("authorization")).toBe("Bearer tg-fake-key-0001-first");
    expect(first).not.toBe(second);
  });

  it("registers a model trained elsewhere with where its files are, and removes it", async () => {
    let r = await admin("POST", "/fine-tuned-models", { provider: "openai", model: "x", base_model: "b", kind: "gguf", artifact_uri: "ftp://nope" });
    expect(r.res.status).toBe(400);
    r = await admin("POST", "/fine-tuned-models", {
      provider: "openai",
      model: "ft-vi-support",
      base_model: "mlx-community/Llama-3.2-3B-Instruct-4bit",
      kind: "gguf",
      artifact_uri: "r2://models/ft-vi-support/model-Q4_K_M.gguf",
      artifact_sha256: "a".repeat(64),
      artifact_bytes: 2_000_000_000,
      quant: "Q4_K_M",
    });
    expect(r.res.status, r.text).toBe(201);
    const list = JSON.parse((await admin("GET", "/fine-tuning")).text) as { models: { model: string; pinned: number; artifact_uri: string }[] };
    expect(list.models).toEqual([expect.objectContaining({ model: "ft-vi-support", pinned: 0, artifact_uri: "r2://models/ft-vi-support/model-Q4_K_M.gguf" })]);
    expect((await admin("DELETE", "/fine-tuned-models/openai/ft-vi-support")).res.status).toBe(204);
    expect((await admin("DELETE", "/fine-tuned-models/openai/ft-vi-support")).res.status).toBe(404);
  });
});
