import type { Context, Hono } from "hono";
import { newToken, sha256hex } from "./auth";
import { listConnections } from "./connections";
import type { AppEnv, Env } from "./env";
import { mediaProvider } from "./media-providers/registry";
import { isProvider, parseModel, providerDef } from "./providers";
import { fetchQuota, isQuotaProvider, quotaConnection, type QuotaReport, type QuotaWindow } from "./quota";
import { open, seal } from "./secret-box";

/**
 * The owner's Telegram bot: alerts, a daily summary and read-only commands, in one private chat.
 *
 * Set up from the console: the owner pastes a bot token (from @BotFather); the gateway checks it, points the bot's
 * webhook at `<this origin>/telegram/webhook` with a secret, and shows a pairing code. The chat that sends
 * `/start <code>` to the bot becomes the one chat it talks to. Everyone else gets no answer.
 *
 * - Commands (`/status`, `/quota`, `/usage`, `/help`) only read. Nothing here changes the gateway.
 * - Chat, when the owner turns it on: a plain message is answered by a model, a voice message is written out
 *   first, `/img` draws. The bot calls this gateway like any client, as the system `telegram` (its own gateway
 *   token, sealed here), so routing, fallback, the system's allowed models and its usage rows all apply.
 * - Alerts and the summary come from `telegramTick`, which the health check runs (compose asks /health every
 *   30 s): at most once a minute it compares the accounts with what it said last.
 * - The bot token is sealed like a connection's key and never answered; the Bot API puts it in the URL, so a
 *   Telegram error is scrubbed of it before it goes anywhere.
 */

type Fetch = (req: Request) => Promise<Response>;
type Lang = "en" | "vi";

/** The system the bot's model requests run as; made when chat is first turned on. */
export const TELEGRAM_SYSTEM = "telegram";

interface Ask {
  enabled: boolean;
  /** `<provider>/<model>` or `combo/<name>` that answers plain messages. */
  model: string | null;
  /** Draws for `/img`. */
  image_model: string | null;
  /** Writes voice messages out. */
  stt_model: string | null;
}

interface Alerts {
  /** An account out of requests until a reset at least ten minutes away. */
  limits: boolean;
  /** A key or sign-in the provider refused (401, 403). */
  auth: boolean;
  /** Every account of a provider set aside, for two checks in a row. */
  provider_down: boolean;
  /** The daily summary. */
  digest: boolean;
}

interface Config {
  /** The bot token, sealed (secret-box.ts). */
  token: string;
  /** What Telegram sends back in `x-telegram-bot-api-secret-token`. */
  secret: string;
  bot: { id: number; username: string };
  chat: { id: number; name: string } | null;
  pairing: { code: string; expires_at: number } | null;
  alerts: Alerts;
  /** Local time of the daily summary, "HH:MM". */
  digest_at: string;
  /** The owner's offset from UTC in minutes (420: UTC+7); times in messages use it. */
  utc_offset: number;
  lang: Lang;
  ask: Ask;
  /** The gateway token of the system `telegram`, sealed; null until chat is first turned on. */
  ask_token: string | null;
}

interface State {
  tick_at: number;
  /** The local day ("2026-11-29") the last summary was sent on. */
  digest_day: string | null;
  /** What was last said about each standing condition: `auth:<connection>` or `limit:<connection>:<model>`. */
  sent: Record<string, string>;
  /** Providers seen with every account set aside. */
  down: Record<string, { since: number; alerted: boolean }>;
}

const DEFAULT_ALERTS: Alerts = { limits: true, auth: true, provider_down: true, digest: true };
const DEFAULT_ASK: Ask = { enabled: false, model: null, image_model: null, stt_model: null };
/** A conversation left this long starts over. */
const CHAT_IDLE_S = 6 * 3600;
const CHAT_MAX_MESSAGES = 20;
const CHAT_MAX_CHARS = 24_000;
const VOICE_MAX_BYTES = 10 * 1024 * 1024;
const SEEN_UPDATES = 50;
const PAIRING_TTL_S = 15 * 60;
const TICK_EVERY_S = 60;
/** A reset nearer than this is a short window (tokens a minute): not worth a message. */
const MIN_OUT_S = 600;
const NO_RESET_TRUST_S = 3600;
const LOW_SHARE = 0.3;
const MAX_TEXT = 3500;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const nowS = () => Math.floor(Date.now() / 1000);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// --- Storage ---------------------------------------------------------------------------------------------------

async function readSetting<T>(db: D1Database, key: string): Promise<T | null> {
  const row = await db.prepare("SELECT value FROM setting WHERE key = ?").bind(key).first<{ value: string }>();
  if (!row) return null;
  try {
    const v = JSON.parse(row.value) as unknown;
    return isObj(v) ? (v as T) : null;
  } catch {
    return null;
  }
}

async function writeSetting(db: D1Database, key: string, value: unknown): Promise<void> {
  await db
    .prepare("INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(key, JSON.stringify(value), nowS())
    .run();
}

/** A bot set up before chat existed has no `ask`: it reads as off. */
async function loadConfig(db: D1Database): Promise<Config | null> {
  const c = await readSetting<Config>(db, "telegram");
  return c ? { ...c, ask: { ...DEFAULT_ASK, ...(isObj(c.ask) ? c.ask : {}) }, ask_token: typeof c.ask_token === "string" ? c.ask_token : null } : null;
}
const saveConfig = (db: D1Database, cfg: Config) => writeSetting(db, "telegram", cfg);

async function loadState(db: D1Database): Promise<State> {
  const s = await readSetting<Partial<State>>(db, "telegram_state");
  return { tick_at: typeof s?.tick_at === "number" ? s.tick_at : 0, digest_day: typeof s?.digest_day === "string" ? s.digest_day : null, sent: isObj(s?.sent) ? (s.sent as Record<string, string>) : {}, down: isObj(s?.down) ? (s.down as State["down"]) : {} };
}

// --- Telegram ----------------------------------------------------------------------------------------------------

type TgAnswer = { ok: true; result: unknown } | { ok: false; status: number; description: string };

/** One Bot API call. The token is in the URL, so anything Telegram says back is scrubbed of it. */
async function tg(upstream: Fetch, token: string, method: string, body?: unknown): Promise<TgAnswer> {
  let res: Response;
  try {
    res = await upstream(new Request(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }));
  } catch {
    return { ok: false, status: 502, description: "could not reach Telegram" };
  }
  const data = (await res.json().catch(() => null)) as { ok?: unknown; result?: unknown; description?: unknown } | null;
  if (res.ok && data?.ok === true) return { ok: true, result: data.result };
  const description = typeof data?.description === "string" ? data.description : `Telegram answered ${res.status}`;
  return { ok: false, status: res.status, description: description.split(token).join("***").slice(0, 300) };
}

/**
 * Sends `text` to the paired chat, in pieces when it is long. The bot's own words are HTML; a model's answer goes
 * `plain`, so its Markdown or angle brackets cannot break the message. The first failure is returned.
 */
async function send(env: Env, upstream: Fetch, cfg: Config, text: string, plain = false): Promise<TgAnswer> {
  const token = await open(env, cfg.token);
  if (token === null) return { ok: false, status: 0, description: "the stored bot token cannot be opened (CONNECTIONS_KEY changed)" };
  if (!cfg.chat) return { ok: false, status: 409, description: "no chat is paired" };
  let last: TgAnswer = { ok: true, result: null };
  for (const part of pieces(text)) {
    last = await tg(upstream, token, "sendMessage", plain ? { chat_id: cfg.chat.id, text: part, disable_web_page_preview: true } : { chat_id: cfg.chat.id, text: part, parse_mode: "HTML", disable_web_page_preview: true });
    if (!last.ok) return last;
  }
  return last;
}

/** "typing…" or "sending a photo…" in the chat while the model works. Best effort. */
async function action(env: Env, upstream: Fetch, cfg: Config, what: "typing" | "upload_photo"): Promise<void> {
  const token = await open(env, cfg.token);
  if (token !== null && cfg.chat) await tg(upstream, token, "sendChatAction", { chat_id: cfg.chat.id, action: what });
}

/** A long text as pieces under Telegram's limit, cut between lines. */
export function pieces(text: string, max = MAX_TEXT): string[] {
  const out: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    const next = cur ? `${cur}\n${line}` : line;
    if (next.length > max && cur) {
      out.push(cur);
      cur = line.slice(0, max);
    } else cur = next.slice(0, max);
  }
  if (cur) out.push(cur);
  return out;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// --- Words -------------------------------------------------------------------------------------------------------

const WORDS = {
  en: {
    connected: "Connected. This chat now gets the gateway's alerts and daily summary.",
    help: "Commands:\n/status — the gateway and its accounts\n/quota — what each account has used\n/usage — requests today and yesterday\n/help — this list",
    test: "Test message from ai-router. Alerts and the daily summary will arrive here.",
    helpChat: "\nAnything else you write is answered by the model.\n/model — which model answers; /model provider/name changes it\n/new — start a new conversation\n/img what to draw — a picture\nA voice message is written out, then answered.",
    noModel: "No chat model is chosen. Send /model provider/name, or choose one in the console.",
    modelNow: (m: string) => `Model: ${m}\nChange it with /model provider/name`,
    modelSet: (m: string) => `Model is now ${m}. Send /new to start a new conversation.`,
    modelBad: "That is not a model name. Use provider/model or combo/name.",
    newChat: "Started a new conversation.",
    failed: (m: string, e: string) => `${m} did not answer: ${e}`,
    empty: "The model answered nothing.",
    reconnect: "The bot's access to the gateway was changed. Turn chat off and on again in the console.",
    youSaid: "You said:",
    noStt: "No speech model is chosen, so voice messages cannot be read. Choose one in the console.",
    voiceBig: "That voice message is too long.",
    noImage: "No image model is chosen. Choose one in the console.",
    imgUsage: "Say what to draw: /img a red apple on a table",
    build: "build",
    accounts: (n: number, on: number, off: number) => `Accounts: ${n} (${on} on, ${off} off)`,
    asideNow: (n: number) => `Set aside now: ${n}`,
    backIn: "back in",
    today: "Today",
    yesterday: "Yesterday",
    noRequests: "No requests.",
    requests: (n: string, one: boolean) => `${n} ${one ? "request" : "requests"}`,
    tokens: (n: string) => `${n} tokens`,
    errors: (n: string, one: boolean) => `${n} ${one ? "error" : "errors"}`,
    noQuota: "No account reports a plan or a quota.",
    off: "off",
    left: "left",
    used: "used",
    resetsIn: "resets in",
    planOnly: "plan only, no limits reported",
    authTitle: "Key or sign-in refused",
    outTitle: "Out of requests",
    model: "model",
    freeModels: "free models",
    backAt: (t: string) => `Back at ${t}.`,
    noReset: "The provider gave no reset time.",
    downTitle: (p: string) => `${p}: no account available`,
    downBody: (n: number) => (n === 1 ? "Its only account is set aside." : `All ${n} accounts are set aside.`),
    upTitle: (p: string) => `${p}: available again`,
    digest: "Daily summary",
    runningLow: "Running low:",
    percentLeft: (n: number) => `${n}% left`,
    windows: { session: "Session", weekly: "Weekly", Requests: "Requests", Tokens: "Tokens", free_requests: "Free requests", key_limit: "Key limit", credits: "Credits", premium_interactions: "Premium requests" } as Record<string, string>,
  },
  vi: {
    connected: "Đã kết nối. Chat này sẽ nhận cảnh báo và bản tóm tắt hằng ngày của gateway.",
    help: "Lệnh:\n/status — gateway và các tài khoản\n/quota — mỗi tài khoản đã dùng bao nhiêu\n/usage — request hôm nay và hôm qua\n/help — danh sách này",
    test: "Tin nhắn thử từ ai-router. Cảnh báo và bản tóm tắt hằng ngày sẽ gửi về đây.",
    helpChat: "\nMọi tin nhắn khác sẽ được model trả lời.\n/model — model nào đang trả lời; /model provider/tên để đổi\n/new — bắt đầu cuộc trò chuyện mới\n/img mô tả — vẽ một bức ảnh\nTin nhắn thoại được chuyển thành chữ rồi trả lời.",
    noModel: "Chưa chọn model chat. Gửi /model provider/tên, hoặc chọn trong console.",
    modelNow: (m: string) => `Model: ${m}\nĐổi bằng /model provider/tên`,
    modelSet: (m: string) => `Đã đổi sang ${m}. Gửi /new để bắt đầu cuộc trò chuyện mới.`,
    modelBad: "Đó không phải tên model. Dùng provider/model hoặc combo/tên.",
    newChat: "Đã bắt đầu cuộc trò chuyện mới.",
    failed: (m: string, e: string) => `${m} không trả lời: ${e}`,
    empty: "Model không trả lời gì.",
    reconnect: "Quyền truy cập gateway của bot đã bị đổi. Tắt rồi bật lại chat trong console.",
    youSaid: "Bạn nói:",
    noStt: "Chưa chọn model chuyển giọng nói thành chữ, nên chưa đọc được tin nhắn thoại. Chọn trong console.",
    voiceBig: "Tin nhắn thoại này quá dài.",
    noImage: "Chưa chọn model vẽ ảnh. Chọn trong console.",
    imgUsage: "Hãy nói cần vẽ gì: /img quả táo đỏ trên bàn",
    build: "bản",
    accounts: (n: number, on: number, off: number) => `Tài khoản: ${n} (${on} đang bật, ${off} đã tắt)`,
    asideNow: (n: number) => `Đang tạm gác: ${n}`,
    backIn: "dùng lại sau",
    today: "Hôm nay",
    yesterday: "Hôm qua",
    noRequests: "Không có request nào.",
    requests: (n: string, _one: boolean) => `${n} request`,
    tokens: (n: string) => `${n} token`,
    errors: (n: string, _one: boolean) => `${n} lỗi`,
    noQuota: "Không tài khoản nào báo gói hay hạn mức.",
    off: "đã tắt",
    left: "còn lại",
    used: "đã dùng",
    resetsIn: "reset sau",
    planOnly: "chỉ báo gói, không báo hạn mức",
    authTitle: "Key hoặc đăng nhập bị từ chối",
    outTitle: "Hết request",
    model: "model",
    freeModels: "các model miễn phí",
    backAt: (t: string) => `Dùng lại lúc ${t}.`,
    noReset: "Nhà cung cấp không báo giờ reset.",
    downTitle: (p: string) => `${p}: không còn tài khoản nào dùng được`,
    downBody: (n: number) => `Cả ${n} tài khoản đang bị tạm gác.`,
    upTitle: (p: string) => `${p}: đã dùng lại được`,
    digest: "Tóm tắt hằng ngày",
    runningLow: "Sắp hết:",
    percentLeft: (n: number) => `còn ${n}%`,
    windows: { session: "Phiên", weekly: "Tuần", Requests: "Request", Tokens: "Token", free_requests: "Request miễn phí", key_limit: "Hạn mức key", credits: "Credit", premium_interactions: "Premium request" } as Record<string, string>,
  },
} as const;

const num = (n: number, lang: Lang) => Math.round(n).toLocaleString(lang === "vi" ? "vi-VN" : "en-US");
const money = (n: number, currency: string | undefined) => (currency === "USD" || !currency ? `$${n.toFixed(2)}` : `${n.toFixed(2)} ${currency}`);
const providerName = (id: string) => (isProvider(id) ? providerDef(id).name : (mediaProvider(id)?.name ?? id));

/** "3h 15m", "2d 4h", "12m": how long until `at`. */
export function span(at: number, now: number): string {
  const mins = Math.max(1, Math.ceil((at - now) / 60));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const two = (n: number) => String(n).padStart(2, "0");
/** The owner's clock at `at`: a Date whose UTC fields are the local ones. */
const local = (at: number, offset: number) => new Date((at + offset * 60) * 1000);
const clock = (at: number, offset: number) => `${two(local(at, offset).getUTCHours())}:${two(local(at, offset).getUTCMinutes())}`;
const dayMonth = (at: number, offset: number) => `${two(local(at, offset).getUTCDate())}/${two(local(at, offset).getUTCMonth() + 1)}`;
const isoDay = (at: number, offset: number) => local(at, offset).toISOString().slice(0, 10);
/** Unix seconds of the start of the owner's day that holds `at`. */
const dayStart = (at: number, offset: number) => Math.floor((at + offset * 60) / 86400) * 86400 - offset * 60;

// --- What the messages say ---------------------------------------------------------------------------------------

async function accountLines(db: D1Database, lang: Lang, now: number): Promise<string[]> {
  const w = WORDS[lang];
  const all = await listConnections(db);
  const on = all.filter((c) => !c.disabled);
  const aside = on.filter((c) => c.cooldown_until > now);
  const lines = [w.accounts(all.length, on.length, all.length - on.length), w.asideNow(aside.length)];
  for (const c of aside.slice(0, 15)) lines.push(`• ${esc(providerName(c.provider))} · ${esc(c.name)} — ${w.backIn} ${span(c.cooldown_until, now)}${c.last_error ? `: ${esc(c.last_error)}` : ""}`);
  return lines;
}

async function statusText(env: Env, cfg: Config, now: number): Promise<string> {
  const w = WORDS[cfg.lang];
  const version = env.APP_VERSION?.trim().slice(0, 7) || "dev";
  return [`<b>ai-router</b> · ${w.build} <code>${esc(version)}</code>`, ...(await accountLines(env.DB, cfg.lang, now))].join("\n");
}

async function usageLines(db: D1Database, lang: Lang, from: number, to: number): Promise<string[]> {
  const w = WORDS[lang];
  const r = await db
    .prepare(
      `SELECT provider, COUNT(*) AS n, SUM(input_tokens + output_tokens + cache_creation_input_tokens + cache_read_input_tokens) AS tokens, SUM(status >= 400) AS errors
       FROM usage WHERE at >= ? AND at < ? GROUP BY provider ORDER BY n DESC LIMIT 12`,
    )
    .bind(from, to)
    .all<{ provider: string; n: number; tokens: number | null; errors: number | null }>();
  if (r.results.length === 0) return [w.noRequests];
  return r.results.map((x) => {
    const parts = [w.requests(num(x.n, lang), x.n === 1), w.tokens(num(x.tokens ?? 0, lang))];
    if (x.errors) parts.push(w.errors(num(x.errors, lang), x.errors === 1));
    return `${esc(x.provider)}: ${parts.join(", ")}`;
  });
}

async function usageText(env: Env, cfg: Config, now: number): Promise<string> {
  const w = WORDS[cfg.lang];
  const start = dayStart(now, cfg.utc_offset);
  return [
    `<b>${w.today}</b> (${dayMonth(now, cfg.utc_offset)})`,
    ...(await usageLines(env.DB, cfg.lang, start, now + 1)),
    "",
    `<b>${w.yesterday}</b> (${dayMonth(start - 1, cfg.utc_offset)})`,
    ...(await usageLines(env.DB, cfg.lang, start - 86400, start)),
  ].join("\n");
}

function windowText(win: QuotaWindow, lang: Lang, now: number): string {
  const w = WORDS[lang];
  const label = (() => {
    const group = win.name.startsWith("review_") ? "Review " : win.name.startsWith("spark_") ? "Spark " : "";
    const base = group ? win.name.slice(win.name.indexOf("_") + 1) : win.name;
    return esc(group + (w.windows[base] ?? base));
  })();
  const used = Math.round(Math.min(100, Math.max(0, 100 - win.remaining_percent)));
  const reset = win.reset_at !== null && win.reset_at > now ? `, ${w.resetsIn} ${span(win.reset_at, now)}` : "";
  if (win.kind === "balance") return `${label} ${money(win.total, win.currency)} ${w.left}`;
  if (win.kind === "spend") return `${label} ${money(win.used, win.currency)}/${money(win.total, win.currency)} (${used}%)${reset}`;
  if (win.kind === "count") return `${label} ${num(win.used, lang)}/${num(win.total, lang)} (${used}%)${reset}`;
  return `${label} ${used}% ${w.used}${reset}`;
}

function quotaLine(name: string, disabled: boolean, r: QuotaReport, lang: Lang, now: number): string {
  const w = WORDS[lang];
  const plan = r.plan && r.plan !== "unknown" ? ` (${esc(r.plan.replace(/_/g, " "))})` : "";
  const head = `${esc(name)}${plan}${disabled ? ` [${w.off}]` : ""}: `;
  if (r.error) return head + esc(r.error.message);
  if (r.windows.length === 0) return head + (r.message ? esc(r.message) : w.planOnly);
  return head + r.windows.map((x) => windowText(x, lang, now)).join("; ");
}

async function quotaText(env: Env, upstream: Fetch, cfg: Config, now: number): Promise<string> {
  const conns = (await listConnections(env.DB)).filter((c) => isQuotaProvider(c.provider));
  if (conns.length === 0) return WORDS[cfg.lang].noQuota;
  // Kept answers are used where asking costs a request (quota.ts): the command spends nothing at Groq.
  const reports = await Promise.all(
    conns.map(async (c) => {
      const access = await quotaConnection(env, upstream, c.id);
      return access ? fetchQuota(env, upstream, access).catch(() => null) : null;
    }),
  );
  const lines: string[] = [];
  let provider = "";
  conns.forEach((c, i) => {
    const r = reports[i];
    if (!r) return;
    if (c.provider !== provider) {
      provider = c.provider;
      if (lines.length) lines.push("");
      lines.push(`<b>${esc(providerName(provider))}</b>`);
    }
    lines.push(quotaLine(c.name, c.disabled, r, cfg.lang, now));
  });
  return lines.join("\n");
}

// --- Commands ----------------------------------------------------------------------------------------------------

// --- Chat with a model ---------------------------------------------------------------------------------------------

/** Sends a request to this gateway itself, as any client would. */
type Inner = (req: Request) => Promise<Response>;

interface Gateway {
  inner: Inner;
  origin: string;
}

/** Makes the system `telegram` (every model allowed; the owner can narrow it on the Systems page) with a new gateway token, sealed for the bot. */
async function makeSystem(env: Env): Promise<string | null> {
  const token = newToken();
  const hash = await sha256hex(token);
  const existing = await env.DB.prepare("SELECT id FROM system WHERE id = ?").bind(TELEGRAM_SYSTEM).first();
  if (existing) await env.DB.prepare("UPDATE system SET token_sha256 = ? WHERE id = ?").bind(hash, TELEGRAM_SYSTEM).run();
  else
    await env.DB.prepare("INSERT INTO system (id, name, token_sha256, monthly_token_cap, disabled, allowed_models, created_at) VALUES (?, ?, ?, NULL, 0, ?, ?)")
      .bind(TELEGRAM_SYSTEM, "Telegram bot", hash, JSON.stringify(["*"]), nowS())
      .run();
  return seal(env, token);
}

/**
 * `cfg` with a usable gateway token when chat is on: made when chat is turned on (`renew`, so turning it off and
 * on repairs a token the owner changed on the Systems page), and again if the system was deleted.
 */
async function withSystem(env: Env, cfg: Config, renew: boolean): Promise<Config | null> {
  if (!cfg.ask.enabled) return cfg;
  const row = await env.DB.prepare("SELECT id FROM system WHERE id = ?").bind(TELEGRAM_SYSTEM).first();
  if (cfg.ask_token && row && !renew) return cfg;
  const sealed = await makeSystem(env);
  return sealed ? { ...cfg, ask_token: sealed } : null;
}

/** One call to the gateway as the system `telegram`. Null: the bot has no token it can open. */
async function gateway(env: Env, gw: Gateway, cfg: Config, path: string, body: BodyInit, contentType?: string): Promise<Response | null> {
  const token = cfg.ask_token ? await open(env, cfg.ask_token) : null;
  if (token === null) return null;
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (contentType) headers["content-type"] = contentType;
  return gw.inner(new Request(`${gw.origin}${path}`, { method: "POST", headers, body }));
}

/**
 * Why the gateway did not answer, in the bot's words. The gateway refusing the bot's own token (the system was
 * renewed or deleted) is told apart from a provider's 401 that the gateway passed on.
 */
async function refusal(res: Response, model: string, lang: Lang): Promise<string> {
  const b = (await res.json().catch(() => null)) as { error?: { message?: unknown } | string } | null;
  const e = b?.error;
  const message = (typeof e === "string" ? e : typeof e?.message === "string" ? e.message : `error ${res.status}`).slice(0, 300);
  return res.status === 401 && message === "invalid gateway token" ? WORDS[lang].reconnect : WORDS[lang].failed(model, message);
}

type Turn = { role: "user" | "assistant"; content: string };

async function history(db: D1Database, now: number): Promise<Turn[]> {
  const kept = await readSetting<{ at?: unknown; messages?: unknown }>(db, "telegram_chat");
  if (!kept || typeof kept.at !== "number" || now - kept.at > CHAT_IDLE_S || !Array.isArray(kept.messages)) return [];
  return kept.messages.filter((m): m is Turn => isObj(m) && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
}

/** The conversation kept for the next message: the last turns, within a size the model can take. */
export function trimTurns(turns: Turn[]): Turn[] {
  let kept = turns.slice(-CHAT_MAX_MESSAGES);
  while (kept.length > 1 && kept.reduce((n, m) => n + m.content.length, 0) > CHAT_MAX_CHARS) kept = kept.slice(1);
  // A conversation starts with what the user said.
  while (kept.length > 0 && kept[0]!.role !== "user") kept = kept.slice(1);
  return kept;
}

/** A plain message: the model's answer, with the conversation so far. */
async function chat(env: Env, upstream: Fetch, gw: Gateway, cfg: Config, text: string, now: number): Promise<void> {
  const w = WORDS[cfg.lang];
  const model = cfg.ask.model;
  if (!model) return void (await send(env, upstream, cfg, esc(w.noModel)));
  await action(env, upstream, cfg, "typing");
  const messages: Turn[] = [...(await history(env.DB, now)), { role: "user", content: text.slice(0, CHAT_MAX_CHARS) }];
  const res = await gateway(env, gw, cfg, "/openai/v1/chat/completions", JSON.stringify({ model, messages }), "application/json");
  if (!res) return void (await send(env, upstream, cfg, w.reconnect, true));
  if (!res.ok) return void (await send(env, upstream, cfg, await refusal(res, model, cfg.lang), true));
  const body = (await res.json().catch(() => null)) as { choices?: { message?: { content?: unknown } }[] } | null;
  const answer = typeof body?.choices?.[0]?.message?.content === "string" ? body.choices[0].message.content.trim() : "";
  if (!answer) return void (await send(env, upstream, cfg, esc(w.empty)));
  await writeSetting(env.DB, "telegram_chat", { at: now, messages: trimTurns([...messages, { role: "assistant", content: answer }]) });
  await send(env, upstream, cfg, answer, true);
}

/** A voice message: fetched from Telegram, written out by the speech model, then answered like a typed one. */
async function voice(env: Env, upstream: Fetch, gw: Gateway, cfg: Config, file: { file_id?: unknown; file_size?: unknown }, now: number): Promise<void> {
  const w = WORDS[cfg.lang];
  if (!cfg.ask.stt_model) return void (await send(env, upstream, cfg, esc(w.noStt)));
  if (typeof file.file_id !== "string") return;
  if (typeof file.file_size === "number" && file.file_size > VOICE_MAX_BYTES) return void (await send(env, upstream, cfg, esc(w.voiceBig)));
  const token = await open(env, cfg.token);
  if (token === null) return;
  await action(env, upstream, cfg, "typing");
  const info = await tg(upstream, token, "getFile", { file_id: file.file_id });
  const path = info.ok && isObj(info.result) && typeof info.result.file_path === "string" ? info.result.file_path : null;
  if (!path) return void (await send(env, upstream, cfg, w.failed("Telegram", info.ok ? "no file" : info.description), true));
  let audio: ArrayBuffer;
  try {
    const got = await upstream(new Request(`https://api.telegram.org/file/bot${token}/${path}`));
    if (!got.ok) throw new Error(String(got.status));
    audio = await got.arrayBuffer();
  } catch {
    return void (await send(env, upstream, cfg, w.failed("Telegram", "could not fetch the voice message"), true));
  }
  if (audio.byteLength > VOICE_MAX_BYTES) return void (await send(env, upstream, cfg, esc(w.voiceBig)));
  const form = new FormData();
  form.set("model", cfg.ask.stt_model);
  form.set("file", new File([audio], "voice.ogg", { type: "audio/ogg" }));
  const res = await gateway(env, gw, cfg, "/openai/v1/audio/transcriptions", form);
  if (!res) return void (await send(env, upstream, cfg, w.reconnect, true));
  if (!res.ok) return void (await send(env, upstream, cfg, await refusal(res, cfg.ask.stt_model, cfg.lang), true));
  const heard = ((await res.json().catch(() => null)) as { text?: unknown } | null)?.text;
  if (typeof heard !== "string" || !heard.trim()) return void (await send(env, upstream, cfg, esc(w.empty)));
  await send(env, upstream, cfg, `${w.youSaid} ${heard.trim()}`, true);
  await chat(env, upstream, gw, cfg, heard.trim(), now);
}

function b64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** `/img <what>`: drawn by the image model, sent as a photo. */
async function draw(env: Env, upstream: Fetch, gw: Gateway, cfg: Config, prompt: string): Promise<void> {
  const w = WORDS[cfg.lang];
  if (!cfg.ask.image_model) return void (await send(env, upstream, cfg, esc(w.noImage)));
  if (!prompt) return void (await send(env, upstream, cfg, esc(w.imgUsage)));
  await action(env, upstream, cfg, "upload_photo");
  const res = await gateway(env, gw, cfg, "/openai/v1/images/generations", JSON.stringify({ model: cfg.ask.image_model, prompt: prompt.slice(0, 4000), n: 1, size: "1024x1024" }), "application/json");
  if (!res) return void (await send(env, upstream, cfg, w.reconnect, true));
  if (!res.ok) return void (await send(env, upstream, cfg, await refusal(res, cfg.ask.image_model, cfg.lang), true));
  const first = ((await res.json().catch(() => null)) as { data?: { b64_json?: unknown; url?: unknown }[] } | null)?.data?.[0];
  const token = await open(env, cfg.token);
  if (token === null || !cfg.chat) return;
  const form = new FormData();
  form.set("chat_id", String(cfg.chat.id));
  form.set("caption", prompt.slice(0, 200));
  if (typeof first?.b64_json === "string") form.set("photo", new File([b64Bytes(first.b64_json)], "image.png", { type: "image/png" }));
  else if (typeof first?.url === "string") form.set("photo", first.url);
  else return void (await send(env, upstream, cfg, esc(w.empty)));
  let sent: Response | null = null;
  try {
    sent = await upstream(new Request(`https://api.telegram.org/bot${token}/sendPhoto`, { method: "POST", body: form }));
  } catch {
    // reported below
  }
  if (!sent?.ok) await send(env, upstream, cfg, w.failed("Telegram", "could not send the picture"), true);
}

// --- Commands ----------------------------------------------------------------------------------------------------

interface Update {
  update_id?: unknown;
  message?: {
    text?: unknown;
    voice?: { file_id?: unknown; file_size?: unknown };
    audio?: { file_id?: unknown; file_size?: unknown };
    chat?: { id?: unknown; type?: unknown; first_name?: unknown; username?: unknown; title?: unknown };
  };
}

/** True the first time an update id is seen. Telegram sends an update again when the answer was slow. */
async function firstTime(db: D1Database, id: unknown): Promise<boolean> {
  if (typeof id !== "number") return true;
  const seen = await readSetting<{ ids?: unknown }>(db, "telegram_seen");
  const ids = Array.isArray(seen?.ids) ? seen.ids.filter((x): x is number => typeof x === "number") : [];
  if (ids.includes(id)) return false;
  await writeSetting(db, "telegram_seen", { ids: [...ids, id].slice(-SEEN_UPDATES) });
  return true;
}

async function handleUpdate(env: Env, upstream: Fetch, gw: Gateway, cfg: Config, update: Update): Promise<void> {
  const msg = update.message;
  const chatId = msg?.chat?.id;
  if (!msg || typeof chatId !== "number") return;
  const now = nowS();
  const text = typeof msg.text === "string" ? msg.text.trim() : "";
  const [first = "", ...rest] = text.split(/\s+/);
  const arg = rest[0] ?? "";
  const command = first.startsWith("/") ? first.split("@")[0]!.toLowerCase() : "";

  if (command === "/start" && arg) {
    const p = cfg.pairing;
    // Only a private chat, only the code on the console, only while it is fresh. Anything else: no answer.
    if (msg.chat?.type !== "private" || !p || p.expires_at <= now || !safeEqual(arg.toUpperCase(), p.code)) return;
    const name = [msg.chat.first_name, msg.chat.username, msg.chat.title].find((x): x is string => typeof x === "string" && x !== "") ?? String(chatId);
    const next: Config = { ...cfg, chat: { id: chatId, name: name.slice(0, 100) }, pairing: null };
    await saveConfig(env.DB, next);
    // The first summary is tomorrow's, not one sent the minute the chat is paired.
    const st = await loadState(env.DB);
    await writeSetting(env.DB, "telegram_state", { ...st, digest_day: isoDay(now, next.utc_offset) });
    await send(env, upstream, next, `${WORDS[next.lang].connected}\n\n${helpText(next)}`);
    return;
  }
  // Nobody but the paired chat gets an answer, and nothing a stranger writes reaches a model.
  if (!cfg.chat || cfg.chat.id !== chatId) return;
  if (!(await firstTime(env.DB, update.update_id))) return;

  const w = WORDS[cfg.lang];
  if (command === "/status") return void (await send(env, upstream, cfg, await statusText(env, cfg, now)));
  if (command === "/quota") return void (await send(env, upstream, cfg, await quotaText(env, upstream, cfg, now)));
  if (command === "/usage") return void (await send(env, upstream, cfg, await usageText(env, cfg, now)));
  if (cfg.ask.enabled) {
    if (command === "/new") {
      await env.DB.prepare("DELETE FROM setting WHERE key = 'telegram_chat'").run();
      return void (await send(env, upstream, cfg, esc(w.newChat)));
    }
    if (command === "/model") {
      if (!arg) return void (await send(env, upstream, cfg, esc(cfg.ask.model ? w.modelNow(cfg.ask.model) : w.noModel)));
      if (rest.length !== 1 || !parseModel(arg)) return void (await send(env, upstream, cfg, esc(w.modelBad)));
      await saveConfig(env.DB, { ...cfg, ask: { ...cfg.ask, model: arg } });
      return void (await send(env, upstream, cfg, esc(w.modelSet(arg))));
    }
    if (command === "/img") return draw(env, upstream, gw, cfg, rest.join(" "));
    const spoken = msg.voice ?? msg.audio;
    if (spoken) return voice(env, upstream, gw, cfg, spoken, now);
    if (text && !command) return chat(env, upstream, gw, cfg, text, now);
  }
  if (text) await send(env, upstream, cfg, helpText(cfg));
}

const helpText = (cfg: Config) => WORDS[cfg.lang].help + (cfg.ask.enabled ? WORDS[cfg.lang].helpChat : "");

// --- Alerts and the daily summary ----------------------------------------------------------------------------------

async function digestText(env: Env, cfg: Config, now: number): Promise<string> {
  const w = WORDS[cfg.lang];
  const start = dayStart(now, cfg.utc_offset);
  const lines = [`<b>${w.digest}</b> · ${dayMonth(start - 1, cfg.utc_offset)}`, ...(await usageLines(env.DB, cfg.lang, start - 86400, start)), "", ...(await accountLines(env.DB, cfg.lang, now))];
  const low = await env.DB.prepare(
    `SELECT c.provider, c.name, l.model, l.requests_limit AS lim, l.requests_remaining AS rem, l.requests_reset_at AS reset, l.seen_at
     FROM connection_limit l JOIN connection c ON c.id = l.connection WHERE c.disabled = 0 AND l.requests_limit > 0 AND l.requests_remaining IS NOT NULL`,
  ).all<{ provider: string; name: string; model: string; lim: number; rem: number; reset: number | null; seen_at: number }>();
  const still = low.results.filter((x) => (x.reset !== null ? x.reset > now : now - x.seen_at <= NO_RESET_TRUST_S) && x.rem / x.lim < LOW_SHARE);
  if (still.length) {
    lines.push("", w.runningLow);
    for (const x of still.slice(0, 12)) lines.push(`• ${esc(providerName(x.provider))} · ${esc(x.name)} (${esc(x.model === ":free" ? w.freeModels : x.model)}): ${w.percentLeft(Math.round((x.rem / x.lim) * 100))}`);
  }
  return lines.join("\n");
}

/**
 * Compares the accounts with what was last said and sends what is new: refused keys, accounts out of requests,
 * providers with no account left, and the daily summary. Runs at most once a minute; does nothing until a chat is
 * paired. The state is written before anything is sent, so a failed send is not repeated forever.
 */
export async function telegramTick(env: Env, upstream: Fetch, now = nowS()): Promise<void> {
  const cfg = await loadConfig(env.DB);
  if (!cfg?.chat) return;
  const st = await loadState(env.DB);
  if (now - st.tick_at < TICK_EVERY_S) return;
  const w = WORDS[cfg.lang];
  const out: string[] = [];
  const sent: Record<string, string> = {};
  const say = (key: string, marker: string, text: string) => {
    if (st.sent[key] !== marker) out.push(text);
    sent[key] = marker;
  };

  if (cfg.alerts.auth) {
    const r = await env.DB.prepare("SELECT id, provider, name, last_error, last_error_at FROM connection WHERE disabled = 0 AND (last_error LIKE '401%' OR last_error LIKE '403%')").all<{
      id: string;
      provider: string;
      name: string;
      last_error: string;
      last_error_at: number | null;
    }>();
    for (const c of r.results) say(`auth:${c.id}`, String(c.last_error_at ?? 0), `<b>${w.authTitle}</b>\n${esc(providerName(c.provider))} · ${esc(c.name)}: ${esc(c.last_error)}`);
  } else for (const k of Object.keys(st.sent)) if (k.startsWith("auth:")) sent[k] = st.sent[k]!;

  if (cfg.alerts.limits) {
    const r = await env.DB.prepare(
      `SELECT l.connection, l.model, l.requests_reset_at AS reset, l.seen_at, c.provider, c.name
       FROM connection_limit l JOIN connection c ON c.id = l.connection WHERE c.disabled = 0 AND l.requests_remaining = 0`,
    ).all<{ connection: string; model: string; reset: number | null; seen_at: number; provider: string; name: string }>();
    for (const x of r.results) {
      const standing = x.reset !== null ? x.reset - now >= MIN_OUT_S : now - x.seen_at <= NO_RESET_TRUST_S;
      if (!standing) continue;
      const what = x.model === ":free" ? w.freeModels : `${w.model} ${esc(x.model)}`;
      const when = x.reset !== null ? w.backAt(clock(x.reset, cfg.utc_offset)) : w.noReset;
      say(`limit:${x.connection}:${x.model}`, x.reset !== null ? String(x.reset) : `day:${isoDay(x.seen_at, 0)}`, `<b>${w.outTitle}</b>\n${esc(providerName(x.provider))} · ${esc(x.name)}, ${what}. ${when}`);
    }
  } else for (const k of Object.keys(st.sent)) if (k.startsWith("limit:")) sent[k] = st.sent[k]!;

  const down: State["down"] = {};
  if (cfg.alerts.provider_down) {
    const r = await env.DB.prepare("SELECT provider, COUNT(*) AS n, SUM(cooldown_until > ?) AS aside FROM connection WHERE disabled = 0 GROUP BY provider").bind(now).all<{ provider: string; n: number; aside: number }>();
    const isDown = new Map(r.results.map((x) => [x.provider, x.n > 0 && x.aside === x.n ? x.n : 0]));
    for (const [provider, n] of isDown) {
      if (!n) continue;
      const before = st.down[provider];
      // One check is not enough: a short cooldown often clears by itself.
      if (before && !before.alerted) out.push(`<b>${esc(w.downTitle(providerName(provider)))}</b>\n${w.downBody(n)}`);
      down[provider] = before ? { since: before.since, alerted: true } : { since: now, alerted: false };
    }
    for (const [provider, before] of Object.entries(st.down)) if (before.alerted && !down[provider]) out.push(`<b>${esc(w.upTitle(providerName(provider)))}</b>`);
  }

  let digestDay = st.digest_day;
  if (cfg.alerts.digest) {
    const today = isoDay(now, cfg.utc_offset);
    const [h, m] = cfg.digest_at.split(":").map(Number) as [number, number];
    const minutes = local(now, cfg.utc_offset).getUTCHours() * 60 + local(now, cfg.utc_offset).getUTCMinutes();
    if (digestDay !== today && minutes >= h * 60 + m) {
      out.push(await digestText(env, cfg, now));
      digestDay = today;
    }
  }

  await writeSetting(env.DB, "telegram_state", { tick_at: now, digest_day: digestDay, sent, down } satisfies State);
  for (const text of out) await send(env, upstream, cfg, text);
}

// --- Routes ------------------------------------------------------------------------------------------------------

const view = (cfg: Config | null) => ({
  configured: cfg !== null,
  bot: cfg ? { username: cfg.bot.username } : null,
  chat: cfg?.chat ? { name: cfg.chat.name } : null,
  pairing: cfg?.pairing && cfg.pairing.expires_at > nowS() ? cfg.pairing : null,
  alerts: cfg?.alerts ?? DEFAULT_ALERTS,
  digest_at: cfg?.digest_at ?? "08:00",
  utc_offset: cfg?.utc_offset ?? 0,
  lang: cfg?.lang ?? "en",
  ask: cfg?.ask ?? DEFAULT_ASK,
  /** The system the bot's model requests run as (Systems page: its allowed models, cap and usage). */
  system: TELEGRAM_SYSTEM,
});

const newPairing = () => ({ code: randomCode(), expires_at: nowS() + PAIRING_TTL_S });

/** The settings a body may change, checked; null when one is not valid. */
type Settings = Pick<Config, "alerts" | "digest_at" | "utc_offset" | "lang" | "ask">;

function settingsOf(b: Record<string, unknown>, base: Settings): Settings | null {
  const next: Settings = { alerts: { ...base.alerts }, digest_at: base.digest_at, utc_offset: base.utc_offset, lang: base.lang, ask: { ...base.ask } };
  if ("ask" in b) {
    if (!isObj(b.ask)) return null;
    for (const [k, v] of Object.entries(b.ask)) {
      if (k === "enabled") {
        if (typeof v !== "boolean") return null;
        next.ask.enabled = v;
      } else if (k === "model" || k === "image_model" || k === "stt_model") {
        // Empty clears it. A model is `<provider>/<model>` or `combo/<name>`; whether the system may use it is checked when it runs.
        if (v === null || v === "") next.ask[k] = null;
        else if (typeof v === "string" && v.length <= 200 && parseModel(v.trim())) next.ask[k] = v.trim();
        else return null;
      } else return null;
    }
  }
  if ("lang" in b) {
    if (b.lang !== "en" && b.lang !== "vi") return null;
    next.lang = b.lang;
  }
  if ("utc_offset" in b) {
    if (typeof b.utc_offset !== "number" || !Number.isInteger(b.utc_offset) || b.utc_offset < -720 || b.utc_offset > 840) return null;
    next.utc_offset = b.utc_offset;
  }
  if ("digest_at" in b) {
    if (typeof b.digest_at !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(b.digest_at)) return null;
    next.digest_at = b.digest_at;
  }
  if ("alerts" in b) {
    if (!isObj(b.alerts)) return null;
    for (const [k, v] of Object.entries(b.alerts)) {
      if (!(k in DEFAULT_ALERTS) || typeof v !== "boolean") return null;
      next.alerts[k as keyof Alerts] = v;
    }
  }
  return next;
}

/** The console's Telegram card: set up, change, pair, test, disconnect. */
export function telegramAdminRoutes(a: Hono<AppEnv>, upstream: Fetch): void {
  const body = async (c: Context<AppEnv>) => {
    const v = (await c.req.json().catch(() => null)) as unknown;
    return isObj(v) ? v : null;
  };

  a.get("/telegram", async (c) => c.json(view(await loadConfig(c.env.DB))));

  a.put("/telegram", async (c) => {
    const b = await body(c);
    const cur = await loadConfig(c.env.DB);
    if (!b) return c.json({ error: "invalid_input", hint: "body: a JSON object" }, 400);
    const settings = settingsOf(b, cur ?? { alerts: DEFAULT_ALERTS, digest_at: "08:00", utc_offset: 0, lang: "en", ask: DEFAULT_ASK });
    if (!settings)
      return c.json({ error: "invalid_input", hint: "lang: en or vi; utc_offset: minutes, -720 to 840; digest_at: HH:MM; alerts: {limits, auth, provider_down, digest} as booleans; ask: {enabled, model, image_model, stt_model} with models as provider/model or combo/name" }, 400);
    const sealMissing = () => c.json({ error: "not_configured", hint: "set the CONNECTIONS_KEY secret: 32 random bytes, base64" }, 500);
    if (!("bot_token" in b)) {
      if (!cur) return c.json({ error: "invalid_input", hint: "bot_token: the token @BotFather gave" }, 400);
      const next = await withSystem(c.env, { ...cur, ...settings }, !cur.ask.enabled);
      if (!next) return sealMissing();
      await saveConfig(c.env.DB, next);
      return c.json(view(next));
    }
    const token = typeof b.bot_token === "string" ? b.bot_token.trim() : "";
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) return c.json({ error: "invalid_input", hint: "bot_token: the token @BotFather gave, like 123456:ABC..." }, 400);
    const me = await tg(upstream, token, "getMe");
    if (!me.ok) return me.status === 401 || me.status === 404 ? c.json({ error: "invalid_token", hint: "Telegram does not know this bot token" }, 400) : c.json({ error: "upstream_error", message: me.description }, 502);
    const bot = me.result as { id?: unknown; username?: unknown };
    if (typeof bot.id !== "number" || typeof bot.username !== "string") return c.json({ error: "upstream_error", message: "Telegram answered no bot" }, 502);
    const sealed = await seal(c.env, token);
    if (!sealed) return c.json({ error: "not_configured", hint: "set the CONNECTIONS_KEY secret: 32 random bytes, base64" }, 500);
    const secret = randomSecret();
    const hook = await tg(upstream, token, "setWebhook", { url: `${new URL(c.req.url).origin}/telegram/webhook`, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: true });
    if (!hook.ok) return c.json({ error: "webhook_refused", message: hook.description, hint: "Telegram must reach this gateway over https on a public domain" }, 400);
    // The same bot again keeps its chat; another bot starts unpaired.
    const next = await withSystem(c.env, { token: sealed, secret, bot: { id: bot.id, username: bot.username }, chat: cur?.bot.id === bot.id ? cur.chat : null, pairing: newPairing(), ask_token: cur?.ask_token ?? null, ...settings }, !cur?.ask.enabled);
    if (!next) return sealMissing();
    await saveConfig(c.env.DB, next);
    return c.json(view(next));
  });

  /** A new pairing code (15 minutes), to pair the first chat or move to another one. */
  a.post("/telegram/pairing", async (c) => {
    const cur = await loadConfig(c.env.DB);
    if (!cur) return c.json({ error: "not_found" }, 404);
    const next: Config = { ...cur, pairing: newPairing() };
    await saveConfig(c.env.DB, next);
    return c.json(view(next));
  });

  a.post("/telegram/test", async (c) => {
    const cur = await loadConfig(c.env.DB);
    if (!cur) return c.json({ error: "not_found" }, 404);
    if (!cur.chat) return c.json({ error: "not_paired", hint: "send /start <code> to the bot first" }, 409);
    const r = await send(c.env, upstream, cur, WORDS[cur.lang].test);
    return r.ok ? c.json({ ok: true }) : c.json({ error: "upstream_error", message: r.description }, 502);
  });

  a.delete("/telegram", async (c) => {
    const cur = await loadConfig(c.env.DB);
    if (cur) {
      const token = await open(c.env, cur.token);
      // Best effort: the settings go even when Telegram cannot be told.
      if (token !== null) await tg(upstream, token, "deleteWebhook", { drop_pending_updates: true });
    }
    await c.env.DB.prepare("DELETE FROM setting WHERE key IN ('telegram', 'telegram_state', 'telegram_chat', 'telegram_seen')").run();
    return c.body(null, 204);
  });
}

/**
 * Telegram's side: updates for the bot, accepted only with the webhook secret. The work is done before the answer
 * (and kept alive past it), so a slow model is not cut off; Telegram sends an update again when the answer is
 * slow, and a second copy is dropped (`firstTime`).
 */
export function telegramRoutes(app: Hono<AppEnv>, upstream: Fetch): void {
  app.post("/telegram/webhook", async (c) => {
    const cfg = await loadConfig(c.env.DB);
    const given = c.req.header("x-telegram-bot-api-secret-token") ?? "";
    if (!cfg || !given || !safeEqual(given, cfg.secret)) return c.json({ error: "not_found" }, 404);
    const update = (await c.req.json().catch(() => null)) as Update | null;
    if (update) {
      // The bot's model requests are requests to this gateway, each with its own lifetime, not this one's.
      const gw: Gateway = { inner: (req) => Promise.resolve(app.fetch(req, c.env, c.executionCtx)), origin: new URL(c.req.url).origin };
      const work = handleUpdate(c.env, upstream, gw, cfg, update).catch(() => undefined);
      c.executionCtx.waitUntil(work);
      await work;
    }
    return c.json({ ok: true });
  });
}
