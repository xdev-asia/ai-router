/**
 * NVIDIA's hosted models (build.nvidia.com) beyond chat and embeddings, which go through the chat provider `nvidia`
 * as they are. Every call may answer 202 with `NVCF-REQID`: the result is then asked for at `/v1/status/<id>` on the
 * same host until it is 200. Free with an NVIDIA Developer Program key, rate-limited (up to 40 requests a minute,
 * by NVIDIA's page), and for prototyping and testing only, not for serving real users (NVIDIA's NIM FAQ and trial
 * terms). Shapes from NVIDIA's API reference on 2026-11-30; none has been called with a key from here.
 */
import { MediaError, audioResponse, badRequest, jsonResponse, pollTiming, send, sizeOf, upstreamError, voiceOf, type Call, type Result } from "./common";
import type { ImageAdapter } from "./images";
import type { SpeechAdapter } from "./speech";
import type { TranscriptionAdapter } from "./transcription";
import type { VideoAdapter } from "./video";

const AI = "https://ai.api.nvidia.com";
const NAME = "NVIDIA";

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * Sends `req` and waits out NVCF's 202: the final answer, or a MediaError. A refusal before the job was taken can go
 * to the next account; one after it cannot (the job ran on this one).
 */
async function nvcf(call: Call, req: Request): Promise<Response> {
  const origin = new URL(req.url).origin;
  let res = await send(call, req, NAME);
  const deadline = Date.now() + pollTiming.timeoutMs;
  for (let i = 0; res.status === 202 && i < pollTiming.maxPolls && Date.now() < deadline; i++) {
    const id = res.headers.get("nvcf-reqid") ?? "";
    if (!/^[A-Za-z0-9-]{8,100}$/.test(id)) throw new MediaError(502, `${NAME} answered 202 with no request id`, { final: true });
    await res.body?.cancel();
    await sleep(pollTiming.intervalMs);
    res = await send(call, new Request(`${origin}/v1/status/${id}`, { headers: { authorization: `Bearer ${call.key}`, accept: "application/json" } }), NAME).catch((e: unknown) => {
      throw e instanceof MediaError ? new MediaError(e.status, e.message, { final: true }) : e;
    });
    if (!res.ok && res.status !== 202) throw await upstreamError(res, call.key, NAME, true);
  }
  if (res.status === 202) throw new MediaError(504, `${NAME} did not finish in time`, { final: true });
  if (!res.ok) throw await upstreamError(res, call.key, NAME);
  return res;
}

const jsonReq = (url: string, call: Call, body: unknown) =>
  new Request(url, { method: "POST", headers: { authorization: `Bearer ${call.key}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });

async function nvcfJson<T>(call: Call, req: Request): Promise<T> {
  const res = await nvcf(call, req);
  const j = (await res.json().catch(() => null)) as T | null;
  if (j === null) throw new MediaError(502, `${NAME} answered something that is not JSON`, { final: true });
  return j;
}

// ---- images: /v1/genai/<org>/<model>

const SD3_RATIOS = ["1:1", "16:9", "9:16", "5:4", "4:5", "3:2", "2:3"];
/** FLUX takes 768 to 1344 pixels a side, in steps of 64. */
const fluxSide = (v: number) => Math.min(1344, Math.max(768, Math.round(v / 64) * 64));

function nearest(size: unknown, ratios: string[]): string {
  const s = sizeOf(size);
  if (!s) return ratios[0]!;
  const want = Math.log(s.width / s.height);
  return ratios.reduce((best, r) => {
    const [w, h] = r.split(":").map(Number);
    const [bw, bh] = best.split(":").map(Number);
    return Math.abs(Math.log(w! / h!) - want) < Math.abs(Math.log(bw! / bh!) - want) ? r : best;
  });
}

export const nvidiaImages: ImageAdapter = async (data, call) => {
  const prompt = data.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) throw badRequest("prompt: what to draw");
  if (data.n !== undefined && data.n !== 1) throw badRequest(`n: ${NAME} makes one image per request`);
  const model = call.model;
  if (!/^[a-z0-9-]+\/[A-Za-z0-9._-]+$/.test(model)) throw badRequest("model: <org>/<model>, such as black-forest-labs/flux.1-schnell");
  const s = sizeOf(data.size);
  let body: Record<string, unknown>;
  if (model.startsWith("black-forest-labs/")) {
    body = { prompt, samples: 1, steps: model.includes("schnell") ? 4 : 30, seed: 0 };
    if (s) Object.assign(body, { width: fluxSide(s.width), height: fluxSide(s.height) });
  } else if (model === "stabilityai/sdxl") {
    body = { text_prompts: [{ text: prompt, weight: 1 }], samples: 1, steps: 25, seed: 0 };
  } else {
    body = { prompt, aspect_ratio: nearest(data.size, SD3_RATIOS), output_format: "jpeg" };
  }
  const j = await nvcfJson<{ artifacts?: { base64?: unknown; finishReason?: unknown }[]; image?: unknown; finish_reason?: unknown }>(call, jsonReq(`${AI}/v1/genai/${model}`, call, body));
  const a = j.artifacts?.[0];
  const b64 = typeof a?.base64 === "string" ? a.base64 : typeof j.image === "string" ? j.image : null;
  const reason = String(a?.finishReason ?? j.finish_reason ?? "");
  if (/filter|content/i.test(reason) && !/success/i.test(reason)) throw new MediaError(400, `${NAME} filtered the image`, { final: true });
  if (!b64) throw new MediaError(502, `${NAME} answered no image`, { final: true });
  // A JPEG, whatever response_format asked: there is no URL to give.
  return { res: jsonResponse({ created: Math.floor(Date.now() / 1000), data: [{ b64_json: b64 }] }) };
};

// ---- speech: Magpie TTS Multilingual (NVCF function, multipart, WAV back)

/** The NVCF function of each hosted speech model [Unverified: from the model pages on 2026-11-30; they can change]. */
const SPEECH_FUNCTIONS: Record<string, string> = { "magpie-tts-multilingual": "877104f7-e885-42b9-8de8-f6e4c6303969" };
const TRANSCRIBE_FUNCTIONS: Record<string, string> = {
  "parakeet-ctc-1.1b-asr": "1598d209-5e27-4d3c-8079-4751568b1081",
  "parakeet-tdt-0.6b": "2b940e91-a70e-4483-a958-d50408b96589",
};
const fn = (table: Record<string, string>, model: string) => {
  const id = table[model];
  if (!id) throw badRequest(`model: one of ${Object.keys(table).join(", ")}`);
  return `https://${id}.invocation.api.nvcf.nvidia.com`;
};

/**
 * `voice` is a Magpie voice (`Magpie-Multilingual.VI-VN.<speaker>`; the list is at the function's /v1/audio/list_voices),
 * its language taken from it; `language` says it otherwise. No voice: the language's default, Vietnamese when none.
 * WAV only, up to 2,000 characters a call.
 */
export const nvidiaSpeech: SpeechAdapter = async (data, call) => {
  const text = data.input;
  if (typeof text !== "string" || !text.trim()) throw badRequest("input: the text to speak");
  if (text.length > 2000) throw badRequest(`input: at most 2000 characters for ${NAME}`);
  const voice = voiceOf(data.voice);
  const fromVoice = voice ? /\.([A-Za-z]{2})-([A-Za-z]{2})\./.exec(voice) : null;
  const language = typeof data.language === "string" && /^[a-z]{2}-[A-Z]{2}$/.test(data.language) ? data.language : fromVoice ? `${fromVoice[1]!.toLowerCase()}-${fromVoice[2]!.toUpperCase()}` : "vi-VN";
  const f = new FormData();
  f.set("text", text);
  f.set("language", language);
  if (voice) f.set("voice", voice);
  f.set("encoding", "LINEAR_PCM");
  f.set("sample_rate_hz", "44100");
  const res = await nvcf(call, new Request(`${fn(SPEECH_FUNCTIONS, call.model)}/v1/audio/synthesize`, { method: "POST", headers: { authorization: `Bearer ${call.key}` }, body: f }));
  return { res: audioResponse(res.body, "audio/wav") };
};

export const nvidiaTranscription: TranscriptionAdapter = async (form, call) => {
  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) throw badRequest("file: the audio to transcribe");
  const f = new FormData();
  f.set("file", file, file.name || "audio.wav");
  const lang = form.get("language");
  f.set("language", typeof lang === "string" && /^[a-z]{2}(-[A-Z]{2})?$/.test(lang) ? (lang.includes("-") ? lang : `${lang}-${lang === "en" ? "US" : lang.toUpperCase()}`) : "en-US");
  const fmt = form.get("response_format");
  const res = await nvcf(call, new Request(`${fn(TRANSCRIBE_FUNCTIONS, call.model)}/v1/audio/transcriptions`, { method: "POST", headers: { authorization: `Bearer ${call.key}`, accept: "application/json" }, body: f }));
  const j = (await res.json().catch(() => null)) as { text?: unknown } | null;
  if (typeof j?.text !== "string") throw new MediaError(502, `${NAME} answered no transcript`, { final: true });
  if (fmt === "text") return { res: new Response(j.text, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }) };
  return { res: jsonResponse({ text: j.text }) };
};

// ---- video: Cosmos 3 Nano, waited for and answered at once (the video in the create answer, as Clip Studio takes)

const COSMOS_RESOLUTIONS = ["720_16_9", "720_9_16", "480"];

export const nvidiaVideo: VideoAdapter = {
  async create(data, call) {
    const prompt = data.prompt;
    if (typeof prompt !== "string" || !prompt.trim()) throw badRequest("prompt: what the video shows");
    if (!/^[a-z0-9-]+\/[A-Za-z0-9._-]+$/.test(call.model)) throw badRequest("model: <org>/<model>, such as nvidia/cosmos3-nano");
    const ref = data.input_reference;
    const s = sizeOf(data.size);
    const body: Record<string, unknown> = {
      model_mode: typeof ref === "string" && ref ? "image2video" : "text2video",
      prompt,
      resolution: s ? (s.width > s.height ? COSMOS_RESOLUTIONS[0] : s.width < s.height ? COSMOS_RESOLUTIONS[1] : COSMOS_RESOLUTIONS[2]) : COSMOS_RESOLUTIONS[0],
    };
    if (typeof ref === "string" && ref) body.input_reference = ref;
    const secs = Number(data.seconds);
    if (Number.isFinite(secs) && secs > 0) body.num_frames = Math.min(397, Math.max(25, Math.round(secs * 24) + 1));
    const j = await nvcfJson<{ b64_video?: unknown }>(call, jsonReq(`${AI}/v1/cosmos/${call.model}`, call, body));
    if (typeof j.b64_video !== "string" || !j.b64_video) throw new MediaError(502, `${NAME} answered no video`, { final: true });
    const id = `nvidia-${crypto.randomUUID()}`;
    return { res: jsonResponse({ id, object: "video", status: "completed", progress: 100, model: call.model, data: [{ b64_json: j.b64_video }] }) };
  },
  // The video came with the create answer: there is no job to ask about afterwards.
  status: (id) => Promise.resolve(jsonResponse({ error: { message: `video ${id} was answered when it was made; it is not kept`, type: "invalid_request_error", code: "not_found" } }, 404)),
  content: (id) => Promise.resolve(jsonResponse({ error: { message: `video ${id} was answered when it was made; it is not kept`, type: "invalid_request_error", code: "not_found" } }, 404)),
};

