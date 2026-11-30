import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { pollTiming } from "../media-providers/common";
import { ADMIN_TOKEN, addSystem, call, fakeUpstream, reset, type FakeUpstream } from "./helpers";

// The free media providers (Zhipu, Workers AI, Gemini TTS, FPT.AI). Every key below is a fake value made up here.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const post = (token: string, body: unknown): RequestInit => ({
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const get = (token: string): RequestInit => ({ headers: { authorization: `Bearer ${token}` } });
const admin = (method: string, path: string, body?: unknown) =>
  call(fakeUpstream(() => json({})), `/admin${path}`, {
    method,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
async function addKey(provider: string, apiKey: string): Promise<void> {
  const r = await admin("POST", "/media/connections", { provider, name: "main", api_key: apiKey });
  expect(r.res.status, r.text).toBe(201);
}
const sent = (up: FakeUpstream, i = 0) => JSON.parse(up.bodies[i]!) as Record<string, unknown>;

const CF_ACCOUNT = "0123456789abcdef0123456789abcdef";
const CF_KEY = `${CF_ACCOUNT}:cf-fake-token-0001-abcd`;

let token = "";
beforeEach(async () => {
  await reset();
  token = await addSystem("media");
  await env.DB.prepare("UPDATE system SET allowed_models = '[\"*\"]' WHERE id = 'media'").run();
  pollTiming.intervalMs = 0;
  pollTiming.maxPolls = 5;
});

describe("free media providers: listing and keys", () => {
  it("lists them with their kinds and free terms, video included", async () => {
    const r = await admin("GET", "/media");
    const list = (JSON.parse(r.text) as { media_providers: { id: string; kinds: string[]; free: string | null; key_format: string }[] }).media_providers;
    expect(list.find((p) => p.id === "zhipu")).toMatchObject({ kinds: ["images", "video"] });
    expect(list.find((p) => p.id === "workers-ai")).toMatchObject({ kinds: ["images", "speech"], key_format: "cloudflare" });
    expect(list.find((p) => p.id === "fpt-ai")?.free).toContain("100,000");
    expect(list.find((p) => p.id === "elevenlabs")?.free).toBeNull();
  });

  it("takes a Cloudflare key only as ACCOUNT_ID:API_TOKEN", async () => {
    expect((await admin("POST", "/media/connections", { provider: "workers-ai", name: "a", api_key: "cf-fake-token-only" })).res.status).toBe(400);
    expect((await admin("POST", "/media/connections", { provider: "workers-ai", name: "a", api_key: "not-hex:cf-fake-token" })).res.status).toBe(400);
    await addKey("workers-ai", CF_KEY);
  });
});

describe("images", () => {
  it("Zhipu: cogview-3-flash with the size rounded to steps of 16, the URL answered", async () => {
    await addKey("zhipu", "zp-fake-key-0001-abcd");
    const up = fakeUpstream(() => json({ created: 1, data: [{ url: "https://zhipu.test/a.png" }] }));
    const { res, text } = await call(up, "/v1/images/generations", post(token, { model: "zhipu/cogview-3-flash", prompt: "a cat", size: "1000x1000" }));
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ data: [{ url: "https://zhipu.test/a.png" }] });
    expect(up.calls[0]!.url).toBe("https://open.bigmodel.cn/api/paas/v4/images/generations");
    expect(up.calls[0]!.headers.get("authorization")).toBe("Bearer zp-fake-key-0001-abcd");
    expect(sent(up)).toEqual({ model: "cogview-3-flash", prompt: "a cat", size: "1008x1008" });
  });

  it("Workers AI: FLUX schnell's base64 from the REST wrapper, the account id in the URL and the token as Bearer", async () => {
    await addKey("workers-ai", CF_KEY);
    const up = fakeUpstream(() => json({ success: true, result: { image: btoa("JPG") } }));
    const { res, text } = await call(up, "/v1/images/generations", post(token, { model: "cf/black-forest-labs/flux-1-schnell", prompt: "hills", size: "1024x1536" }));
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ data: [{ b64_json: btoa("JPG") }] });
    expect(up.calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/ai/run/@cf/black-forest-labs/flux-1-schnell`);
    expect(up.calls[0]!.headers.get("authorization")).toBe("Bearer cf-fake-token-0001-abcd");
    expect(sent(up)).toEqual({ prompt: "hills", steps: 4 });
    expect(text).not.toContain("cf-fake-token");
  });

  it("Workers AI: Phoenix answers the JPEG itself, with the size passed on", async () => {
    await addKey("workers-ai", CF_KEY);
    const up = fakeUpstream(() => new Response(new Uint8Array([65, 66]), { headers: { "content-type": "image/jpeg" } }));
    const { res, text } = await call(up, "/v1/images/generations", post(token, { model: "workers-ai/leonardo/phoenix-1.0", prompt: "x", size: "1024x1536" }));
    expect(res.status, text).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ data: [{ b64_json: btoa("AB") }] });
    expect(sent(up)).toEqual({ prompt: "x", width: 1024, height: 1536 });
  });
});

describe("speech", () => {
  it("Gemini: the Interactions API with the voice and style; the last audio content becomes WAV", async () => {
    await addKey("gemini", "AIza-fake-key-0001-abcd");
    const up = fakeUpstream(() =>
      json({ steps: [{ type: "user_input" }, { type: "model_output", content: [{ type: "text", text: "ok" }, { type: "audio", data: btoa("RIFFWAV") }] }] }),
    );
    const { res, text } = await call(up, "/v1/audio/speech", post(token, { model: "gemini/gemini-3.8-flash-tts", input: "Xin chào", voice: "Puck", instructions: "vui vẻ" }));
    expect(res.status, text).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(text).toBe("RIFFWAV");
    expect(up.calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(up.calls[0]!.headers.get("x-goog-api-key")).toBeTruthy();
    expect(sent(up)).toEqual({
      model: "gemini-3.8-flash-tts",
      input: [{ type: "user_input", content: [{ type: "text", text: "Xin chào", annotations: [{ type: "speech_metadata", style: "vui vẻ" }] }] }],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice: "Puck" }] },
    });
  });

  it("Gemini: an OpenAI voice name means Kore; chat and images on gemini/ still pass through", async () => {
    await addKey("gemini", "AIza-fake-key-0001-abcd");
    const up = fakeUpstream(() => json({ steps: [{ type: "model_output", content: [{ type: "audio", data: btoa("W") }] }] }));
    await call(up, "/v1/audio/speech", post(token, { model: "gemini/gemini-3.8-flash-tts", input: "Hi", voice: "alloy" }));
    expect(sent(up)).toMatchObject({ generation_config: { speech_config: [{ voice: "Kore" }] } });
    const img = fakeUpstream(() => json({ data: [{ b64_json: "QQ==" }] }));
    await call(img, "/v1/images/generations", post(token, { model: "gemini/imagen-4", prompt: "x" }));
    expect(img.calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/openai/images/generations");
  });

  it("Workers AI: Aura with the speaker, MP3 bytes back", async () => {
    await addKey("workers-ai", CF_KEY);
    const up = fakeUpstream(() => new Response("MP3", { headers: { "content-type": "audio/mpeg" } }));
    const { res, text } = await call(up, "/v1/audio/speech", post(token, { model: "cf/deepgram/aura-2-en", input: "Hello", voice: "Luna" }));
    expect(res.status, text).toBe(200);
    expect(text).toBe("MP3");
    expect(up.calls[0]!.url).toBe(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/ai/run/@cf/deepgram/aura-2-en`);
    expect(sent(up)).toEqual({ text: "Hello", encoding: "mp3", speaker: "luna" });
  });

  it("FPT.AI: the text as the body, voice and speed as headers, then the async link until it holds audio", async () => {
    await addKey("fpt-ai", "fpt-fake-key-0001-abcd");
    let asks = 0;
    const up = fakeUpstream((req) => {
      if (req.url.startsWith("https://api.fpt.ai/")) return json({ async: "https://files.fpt.test/tts/a.mp3", error: 0, message: "later", request_id: "r1" });
      asks++;
      return asks < 3 ? new Response("<Error>NoSuchKey</Error>", { status: 404, headers: { "content-type": "application/xml" } }) : new Response("MP3", { headers: { "content-type": "audio/mpeg" } });
    });
    const { res, text } = await call(up, "/v1/audio/speech", post(token, { model: "fpt/v5", input: "Xin chào các bạn", voice: "leminh", speed: 2 }));
    expect(res.status, text).toBe(200);
    expect(text).toBe("MP3");
    const first = up.calls[0]!;
    expect(first.url).toBe("https://api.fpt.ai/hmi/tts/v5");
    expect(first.headers.get("api_key")).toBe("fpt-fake-key-0001-abcd");
    expect(first.headers.get("voice")).toBe("leminh");
    expect(first.headers.get("speed")).toBe("3");
    expect(up.bodies[0]).toBe("Xin chào các bạn");
    // The link is asked for without the key.
    expect(up.calls[1]!.headers.get("api_key")).toBeNull();
    expect(asks).toBe(3);
  });

  it("FPT.AI: an unknown voice is a 400 before any call; an error code is passed on without the key", async () => {
    await addKey("fpt-ai", "fpt-fake-key-0001-abcd");
    const up = fakeUpstream(() => json({ error: 1, message: "Invalid api key fpt-fake-key-0001-abcd" }));
    expect((await call(up, "/v1/audio/speech", post(token, { model: "fpt/v5", input: "Xin chào", voice: "nobody" }))).res.status).toBe(400);
    expect(up.calls).toHaveLength(0);
    const r = await call(up, "/v1/audio/speech", post(token, { model: "fpt/v5", input: "Xin chào" }));
    expect(r.res.status).toBe(401);
    expect(r.text).not.toContain("fpt-fake-key");
  });
});

describe("video through a media provider", () => {
  it("Zhipu: a job made, followed by GET /v1/videos/<id> and its content, through the account that made it", async () => {
    await addKey("zhipu", "zp-fake-key-0001-abcd");
    let state = "PROCESSING";
    const up = fakeUpstream((req) => {
      const u = new URL(req.url);
      if (req.method === "POST") return json({ id: "8_job-123", model: "cogvideox-flash", task_status: "PROCESSING", request_id: "r" });
      if (u.pathname === "/api/paas/v4/async-result/8_job-123") return json({ task_status: state, video_result: state === "SUCCESS" ? [{ url: "https://zhipu-files.test/v.mp4", cover_image_url: "https://zhipu-files.test/c.jpg" }] : [] });
      if (u.hostname === "zhipu-files.test") return new Response("MP4", { headers: { "content-type": "video/mp4" } });
      return json({ error: { message: "no" } }, 404);
    });
    const made = await call(up, "/v1/videos", post(token, { model: "zhipu/cogvideox-flash", prompt: "waves", seconds: "4", size: "720x1280" }));
    expect(made.res.status, made.text).toBe(200);
    expect(JSON.parse(made.text)).toMatchObject({ id: "8_job-123", object: "video", status: "queued" });
    expect(up.calls[0]!.url).toBe("https://open.bigmodel.cn/api/paas/v4/videos/generations");
    expect(sent(up)).toEqual({ model: "cogvideox-flash", prompt: "waves", size: "1080x1920" });

    const running = await call(up, "/v1/videos/8_job-123", get(token));
    expect(JSON.parse(running.text)).toMatchObject({ id: "8_job-123", status: "in_progress" });
    expect((await call(up, "/v1/videos/8_job-123/content", get(token))).res.status).toBe(409);

    state = "SUCCESS";
    expect(JSON.parse((await call(up, "/v1/videos/8_job-123", get(token))).text)).toMatchObject({ status: "completed", progress: 100 });
    const content = await call(up, "/v1/videos/8_job-123/content", get(token));
    expect(content.res.status).toBe(200);
    expect(content.res.headers.get("content-type")).toBe("video/mp4");
    expect(content.text).toBe("MP4");
    const fileFetch = up.calls.find((r) => r.url === "https://zhipu-files.test/v.mp4")!;
    expect(fileFetch.headers.get("authorization")).toBeNull();
    expect(running.text + content.text).not.toContain("zp-fake-key");
  });

  it("Zhipu: another system gets 404; a failed job says failed; a provider without video is a 400", async () => {
    await addKey("zhipu", "zp-fake-key-0001-abcd");
    const other = await addSystem("other");
    const up = fakeUpstream((req) => (req.method === "POST" ? json({ id: "job-9", task_status: "PROCESSING" }) : json({ task_status: "FAIL" })));
    await call(up, "/v1/videos", post(token, { model: "zhipu/cogvideox-flash", prompt: "x" }));
    expect((await call(up, "/v1/videos/job-9", get(other))).res.status).toBe(404);
    expect(JSON.parse((await call(up, "/v1/videos/job-9", get(token))).text)).toMatchObject({ status: "failed" });
    const none = await call(up, "/v1/videos", post(token, { model: "elevenlabs/eleven_multilingual_v2", prompt: "x" }));
    expect(none.res.status).toBe(400);
  });
});

describe("media keys, one by one", () => {
  it("orders a media provider's keys, and checks a new key's format on PATCH", async () => {
    const add = async (k: string, name: string) => {
      const r = await admin("POST", "/media/connections", { provider: "workers-ai", name, api_key: k });
      expect(r.res.status, r.text).toBe(201);
      return (JSON.parse(r.text) as { id: string }).id;
    };
    const a = await add(CF_KEY, "a");
    const b = await add(`${CF_ACCOUNT}:cf-fake-token-0002-efgh`, "b");
    const r = await admin("PUT", "/providers/workers-ai/order", { ids: [b, a] });
    expect(r.res.status, r.text).toBe(200);
    expect((JSON.parse(r.text) as { id: string }[]).map((x) => x.id)).toEqual([b, a]);
    expect((await admin("PATCH", `/connections/${a}`, { api_key: "no-account-id" })).res.status).toBe(400);
    expect((await admin("PATCH", `/connections/${a}`, { api_key: `${CF_ACCOUNT}:cf-fake-token-0003-ijkl` })).res.status).toBe(200);
  });
});
