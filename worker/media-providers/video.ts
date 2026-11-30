/**
 * Video generation through a media-only provider, in the shape of OpenAI's videos API: `POST /v1/videos`
 * ({model, prompt, seconds, size, input_reference?}) starts a job and answers the video object
 * ({id, object: "video", status, ...}); `GET /v1/videos/<id>` answers it again with the job's state, and
 * `GET /v1/videos/<id>/content` the MP4. media.ts notes which provider and account made each job.
 */
import { MediaError, badRequest, jsonResponse, nearestRatio, send, sendJson, sizeOf, type Call, type Result } from "./common";

export interface VideoAdapter {
  /** Starts the job: the video object, with the provider's job id as `id`. */
  create: (data: Record<string, unknown>, call: Call) => Promise<Result>;
  /** The job's state as a video object. `call.model` is empty: the job's id says which job. */
  status: (id: string, call: Call) => Promise<Response>;
  /** The finished video's bytes, or a 409 while it is not done. */
  content: (id: string, call: Call) => Promise<Response>;
}

type VideoStatus = "queued" | "in_progress" | "completed" | "failed";

const videoObject = (id: string, status: VideoStatus, extra: Record<string, unknown> = {}) => ({
  id,
  object: "video",
  status,
  progress: status === "completed" ? 100 : 0,
  ...extra,
});

function promptOf(data: Record<string, unknown>, max: number): string {
  const p = data.prompt;
  if (typeof p !== "string" || !p.trim()) throw badRequest("prompt: what the video shows");
  if (p.length > max) throw badRequest(`prompt: at most ${max} characters`);
  return p;
}

const MAX_VIDEO = 200 * 1024 * 1024;

/** A finished video left at a URL, fetched without the key and passed on as it streams. */
async function videoAt(call: Call, url: unknown, provider: string): Promise<Response> {
  let u: URL | null = null;
  try {
    u = typeof url === "string" ? new URL(url) : null;
  } catch {
    u = null;
  }
  if (!u || u.protocol !== "https:") throw new MediaError(502, `${provider} answered a video URL that is not https`, { final: true });
  const res = await send(call, new Request(u.toString()), provider);
  if (!res.ok) throw new MediaError(502, `could not fetch the video from ${provider} (${res.status})`, { final: true });
  if (Number(res.headers.get("content-length") ?? 0) > MAX_VIDEO) throw new MediaError(502, `the video from ${provider} is larger than 200 MB`, { final: true });
  const type = res.headers.get("content-type") ?? "";
  return new Response(res.body, { headers: { "content-type": type.startsWith("video/") ? type : "video/mp4", "cache-control": "no-store" } });
}

// Zhipu BigModel (open.bigmodel.cn): POST /videos/generations answers {id, task_status}; GET /async-result/<id>
// answers task_status PROCESSING, SUCCESS or FAIL, and video_result[{url, cover_image_url}] when done.
const ZHIPU = "https://open.bigmodel.cn/api/paas/v4";
/** The sizes CogVideoX takes, as `W:H` for nearestRatio and back. */
const ZHIPU_VIDEO_SIZES = ["1920:1080", "1080:1920", "1024:1024", "1280:960", "960:1280", "720:480", "2048:1080", "3840:2160"];

type ZhipuResult = { id?: unknown; task_status?: unknown; video_result?: { url?: unknown; cover_image_url?: unknown }[]; error?: unknown };

const zhipuStatus = (s: unknown): VideoStatus => (s === "SUCCESS" ? "completed" : s === "FAIL" ? "failed" : s === "PROCESSING" ? "in_progress" : "queued");

async function zhipuResult(id: string, call: Call): Promise<ZhipuResult> {
  return sendJson<ZhipuResult>(call, new Request(`${ZHIPU}/async-result/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${call.key}`, accept: "application/json" } }), "Zhipu", true);
}

export const zhipuVideo: VideoAdapter = {
  async create(data, call) {
    const prompt = promptOf(data, 512);
    // A 720x1280 ask (the OpenAI default for portrait) becomes 1080x1920: the nearest shape Zhipu has.
    const size = sizeOf(data.size) ? nearestRatio(data.size, ZHIPU_VIDEO_SIZES).replace(":", "x") : undefined;
    const body: Record<string, unknown> = { model: call.model, prompt };
    if (size) body.size = size;
    const ref = data.input_reference ?? data.image_url;
    if (typeof ref === "string" && ref) body.image_url = ref;
    if (typeof data.with_audio === "boolean") body.with_audio = data.with_audio;
    const j = await sendJson<{ id?: unknown; task_status?: unknown }>(
      call,
      new Request(`${ZHIPU}/videos/generations`, { method: "POST", headers: { authorization: `Bearer ${call.key}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) }),
      "Zhipu",
    );
    if (typeof j.id !== "string" || !j.id) throw new MediaError(502, "Zhipu answered no job id", { final: true });
    return { res: jsonResponse(videoObject(j.id, j.task_status === "FAIL" ? "failed" : "queued", { model: call.model, size: size ?? null, created_at: Math.floor(Date.now() / 1000) })) };
  },
  async status(id, call) {
    const j = await zhipuResult(id, call);
    const status = zhipuStatus(j.task_status);
    return jsonResponse(videoObject(id, status, status === "failed" ? { error: { message: "Zhipu could not make the video" } } : {}));
  },
  async content(id, call) {
    const j = await zhipuResult(id, call);
    if (zhipuStatus(j.task_status) !== "completed") return jsonResponse({ error: { message: `video ${id} is not ready`, type: "invalid_request_error", code: "video_not_ready" } }, 409);
    return videoAt(call, j.video_result?.[0]?.url, "Zhipu");
  },
};
