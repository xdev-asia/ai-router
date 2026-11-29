import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ADMIN_TOKEN, BASE, addSystem, call, fakeUpstream, reset, type FakeUpstream } from "./helpers";
import { telegramTick } from "../telegram";

// The owner's Telegram bot (telegram.ts): set up from the console, paired with one chat, read-only commands,
// alerts and a daily summary. Every token and id here is made up; nothing reaches Telegram.

const TOKEN = "123456:fake-bot-token-AAAA";
const API = `https://api.telegram.org/bot${TOKEN}`;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const now = () => Math.floor(Date.now() / 1000);

/** Telegram as the gateway sees it; `sent` collects every sendMessage. */
function telegram(extra?: (req: Request) => Response | undefined): FakeUpstream & { sent: { chat_id: number; text: string }[] } {
  const sent: { chat_id: number; text: string }[] = [];
  const up = fakeUpstream((req) => {
    const other = extra?.(req);
    if (other) return other;
    if (req.url === `${API}/getMe`) return json({ ok: true, result: { id: 123456, is_bot: true, username: "xdev_router_bot", first_name: "Router" } });
    if (req.url.startsWith(API)) return json({ ok: true, result: true });
    return json({ ok: false, description: "Unauthorized" }, 401);
  }) as FakeUpstream & { sent: { chat_id: number; text: string }[] };
  const fn = up.fn;
  up.fn = async (req) => {
    if (req.url === `${API}/sendMessage`) sent.push((await req.clone().json()) as { chat_id: number; text: string });
    return fn(req);
  };
  up.sent = sent;
  return up;
}

const admin = (up: FakeUpstream, method: string, path: string, body?: unknown) =>
  call(up, `/admin${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const state = async (up: FakeUpstream) => JSON.parse((await admin(up, "GET", "/telegram")).text) as Record<string, any>;
const stored = async () => JSON.parse((await env.DB.prepare("SELECT value FROM setting WHERE key = 'telegram'").first<{ value: string }>())!.value) as Record<string, any>;

let updateId = 1000;
/** An update from Telegram to the webhook, signed with the webhook secret unless `secret` says otherwise. */
async function update(up: FakeUpstream, fields: Record<string, unknown>, chat: { id: number; type?: string; first_name?: string } = { id: 777, first_name: "Duy" }, secret?: string | null, id = ++updateId) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const s = secret === undefined ? (await stored()).secret : secret;
  if (s) headers["x-telegram-bot-api-secret-token"] = s;
  return call(up, "/telegram/webhook", { method: "POST", headers, body: JSON.stringify({ update_id: id, message: { message_id: 1, date: now(), ...fields, chat: { type: "private", ...chat }, from: { id: chat.id } } }) });
}
const message = (up: FakeUpstream, text: string, chat?: { id: number; type?: string; first_name?: string }, secret?: string | null) => update(up, { text }, chat, secret);

/** Sets the bot up and pairs chat 777; returns the fake Telegram with nothing sent yet. */
async function paired(extra?: (req: Request) => Response | undefined) {
  const up = telegram(extra);
  expect((await admin(up, "PUT", "/telegram", { bot_token: TOKEN, lang: "en", utc_offset: 420 })).res.status).toBe(200);
  await message(up, `/start ${(await state(up)).pairing.code}`);
  up.sent.length = 0;
  up.calls.length = 0;
  return up;
}

async function connect(provider: string, name: string, apiKey: string): Promise<string> {
  const r = await admin(fakeUpstream(() => json({})), "POST", "/connections", { provider, name, api_key: apiKey });
  expect(r.res.status, r.text).toBe(201);
  return (JSON.parse(r.text) as { id: string }).id;
}

beforeEach(reset);

describe("setting the bot up", () => {
  it("checks the token, points the webhook at this gateway and gives a pairing code; the token never comes back", async () => {
    const up = telegram();
    expect(await state(up)).toMatchObject({ configured: false, bot: null, chat: null, pairing: null });
    const put = await admin(up, "PUT", "/telegram", { bot_token: TOKEN, lang: "vi", utc_offset: 420 });
    expect(put.res.status, put.text).toBe(200);
    expect(up.calls.map((r) => r.url)).toEqual([`${API}/getMe`, `${API}/setWebhook`]);
    const hook = JSON.parse(up.bodies[1]!);
    expect(hook).toMatchObject({ url: `${BASE}/telegram/webhook`, allowed_updates: ["message"] });
    expect(hook.secret_token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    const s = JSON.parse(put.text);
    expect(s).toMatchObject({ configured: true, bot: { username: "xdev_router_bot" }, chat: null, lang: "vi", utc_offset: 420, digest_at: "08:00", alerts: { limits: true, auth: true, provider_down: true, digest: true } });
    expect(s.pairing.code).toMatch(/^[A-Z2-9]{8}$/);
    expect(s.pairing.expires_at).toBeGreaterThan(now());
    expect(put.text).not.toContain(TOKEN);
    expect(put.text).not.toContain(hook.secret_token);
    // Sealed at rest.
    const raw = (await env.DB.prepare("SELECT value FROM setting WHERE key = 'telegram'").first<{ value: string }>())!.value;
    expect(raw).not.toContain(TOKEN);
  });

  it("refuses a token Telegram does not know, or a webhook Telegram will not take, and keeps nothing", async () => {
    const bad = await admin(telegram(), "PUT", "/telegram", { bot_token: "999:wrong" });
    expect(bad.res.status).toBe(400);
    expect(JSON.parse(bad.text)).toMatchObject({ error: "invalid_token" });
    expect(bad.text).not.toContain("999:wrong");
    const noHook = await admin(telegram((req) => (req.url.endsWith("/setWebhook") ? json({ ok: false, description: `Bad Request: bad webhook: HTTPS url must be provided for webhook ${TOKEN}` }, 400) : undefined)), "PUT", "/telegram", { bot_token: TOKEN });
    expect(noHook.res.status).toBe(400);
    expect(JSON.parse(noHook.text).error).toBe("webhook_refused");
    expect(noHook.text).toContain("HTTPS url must be provided");
    expect(noHook.text).not.toContain(TOKEN);
    for (const body of [{}, { bot_token: 5 }, { bot_token: "no-colon" }]) expect((await admin(telegram(), "PUT", "/telegram", body)).res.status, JSON.stringify(body)).toBe(400);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM setting WHERE key = 'telegram'").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("changes the alerts, the summary time and the language without the token again", async () => {
    const up = await paired();
    const r = await admin(up, "PUT", "/telegram", { alerts: { limits: false }, digest_at: "21:30", lang: "vi", utc_offset: -300 });
    expect(r.res.status, r.text).toBe(200);
    expect(JSON.parse(r.text)).toMatchObject({ alerts: { limits: false, auth: true, provider_down: true, digest: true }, digest_at: "21:30", lang: "vi", utc_offset: -300, chat: { name: "Duy" } });
    expect(up.calls).toHaveLength(0);
    for (const body of [{ digest_at: "25:00" }, { lang: "fr" }, { utc_offset: 5000 }, { alerts: { limits: "yes" } }]) expect((await admin(up, "PUT", "/telegram", body)).res.status, JSON.stringify(body)).toBe(400);
  });

  it("disconnects: Telegram is told to drop the webhook and everything is forgotten", async () => {
    const up = await paired();
    expect((await admin(up, "DELETE", "/telegram")).res.status).toBe(204);
    expect(up.calls.map((r) => r.url)).toEqual([`${API}/deleteWebhook`]);
    expect(await state(up)).toMatchObject({ configured: false });
    expect((await message(up, "/status", { id: 777 }, "anything")).res.status).toBe(404);
  });
});

describe("the webhook", () => {
  it("answers 404 without the webhook secret, and does nothing", async () => {
    const up = telegram();
    await admin(up, "PUT", "/telegram", { bot_token: TOKEN });
    up.calls.length = 0;
    for (const secret of [null, "wrong-secret"]) expect((await message(up, "/status", { id: 777 }, secret)).res.status).toBe(404);
    expect(up.calls).toHaveLength(0);
    expect((await call(up, "/telegram/webhook", { method: "GET" })).res.status).toBe(404);
  });

  it("pairs the chat that sends the code, once, while the code is fresh", async () => {
    const up = telegram();
    await admin(up, "PUT", "/telegram", { bot_token: TOKEN, lang: "en" });
    const code = (await state(up)).pairing.code as string;
    up.sent.length = 0;
    // A wrong code, and a group chat: no answer, not paired.
    await message(up, "/start AAAAAAAA");
    await message(up, `/start ${code}`, { id: -100, type: "group" });
    expect(up.sent).toEqual([]);
    expect((await state(up)).chat).toBeNull();
    const ok = await message(up, `/start ${code}`, { id: 777, first_name: "Duy" });
    expect(ok.res.status).toBe(200);
    expect(up.sent).toHaveLength(1);
    expect(up.sent[0]).toMatchObject({ chat_id: 777 });
    expect(up.sent[0]!.text).toContain("Connected");
    expect(await state(up)).toMatchObject({ chat: { name: "Duy" }, pairing: null });
    // The code is spent: another chat cannot take over with it.
    await message(up, `/start ${code}`, { id: 888, first_name: "Eve" });
    expect((await state(up)).chat).toEqual({ name: "Duy" });
  });

  it("does not pair with a code past its time; a new code can be asked for", async () => {
    const up = telegram();
    await admin(up, "PUT", "/telegram", { bot_token: TOKEN });
    const s = await stored();
    s.pairing.expires_at = now() - 1;
    await env.DB.prepare("UPDATE setting SET value = ? WHERE key = 'telegram'").bind(JSON.stringify(s)).run();
    await message(up, `/start ${s.pairing.code}`);
    expect((await state(up)).chat).toBeNull();
    const fresh = JSON.parse((await admin(up, "POST", "/telegram/pairing")).text);
    expect(fresh.pairing.code).not.toBe(s.pairing.code);
    await message(up, `/start ${fresh.pairing.code}`);
    expect((await state(up)).chat).toEqual({ name: "Duy" });
  });

  it("answers commands only in the paired chat", async () => {
    const up = await paired();
    await message(up, "/status", { id: 888, first_name: "Eve" });
    await message(up, "/quota", { id: 888 });
    expect(up.calls).toHaveLength(0);
    await message(up, "/help");
    expect(up.sent).toHaveLength(1);
    expect(up.sent[0]!.text).toContain("/quota");
    expect(up.sent[0]!.text).toContain("/usage");
    // Anything else gets the same list; a command for another bot in the same chat is this bot's too.
    await message(up, "hello?");
    await message(up, "/help@xdev_router_bot");
    expect(up.sent).toHaveLength(3);
  });
});

describe("commands", () => {
  it("/status: the build, the accounts and the ones that are set aside", async () => {
    const up = await paired();
    const a = await connect("groq", "main", "gsk-test-telegram-0001");
    await connect("groq", "spare", "gsk-test-telegram-0002");
    await env.DB.prepare("UPDATE connection SET disabled = 1 WHERE name = 'spare'").run();
    await env.DB.prepare("UPDATE connection SET cooldown_until = ?, last_error = ? WHERE id = ?").bind(now() + 300, "429 Rate limit reached", a).run();
    await message(up, "/status");
    const text = up.sent[0]!.text;
    expect(text).toContain("dev");
    expect(text).toContain("Accounts: 2 (1 on, 1 off)");
    expect(text).toContain("Groq · main");
    expect(text).toContain("429 Rate limit reached");
    expect(text).not.toContain("gsk-test");
  });

  it("/usage: requests, tokens and errors of today and yesterday by provider", async () => {
    const up = await paired();
    await addSystem("chat");
    const row = (provider: string, status: number, tokens: number, at: number) =>
      env.DB.prepare("INSERT INTO usage (system_id, provider, model, status, streamed, input_tokens, output_tokens, at) VALUES ('chat', ?, 'm', ?, 0, ?, 0, ?)").bind(provider, status, tokens, at).run();
    await row("groq", 200, 1000, now() - 60);
    await row("groq", 429, 0, now() - 50);
    await row("openrouter", 200, 2500, now() - 40);
    await message(up, "/usage");
    const text = up.sent[0]!.text;
    expect(text).toContain("Today");
    expect(text).toMatch(/groq: 2 requests, 1,000 tokens, 1 error/);
    expect(text).toMatch(/openrouter: 1 request, 2,500 tokens/);
    expect(text).toContain("Yesterday");
  });

  it("/quota: each account's plan, what is used and when it starts again", async () => {
    const up = await paired((req) => (req.url === "https://api.deepseek.com/user/balance" ? json({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "4.20" }] }) : undefined));
    const g = await connect("groq", "main", "gsk-test-telegram-0003");
    await connect("deepseek", "pay", "sk-test-telegram-0004");
    await env.DB.prepare("INSERT INTO connection_limit (connection, model, requests_limit, requests_remaining, requests_reset_at, tokens_limit, tokens_remaining, tokens_reset_at, seen_at) VALUES (?, 'openai/gpt-oss-20b', 1000, 250, ?, NULL, NULL, NULL, ?)")
      .bind(g, now() + 7200, now())
      .run();
    await message(up, "/quota");
    const text = up.sent.map((m) => m.text).join("\n");
    expect(text).toContain("Groq");
    expect(text).toMatch(/main: Requests 750\/1,000 \(75%\), resets in 2h 0m/);
    expect(text).toContain("DeepSeek");
    expect(text).toContain("$4.20 left");
    expect(text).not.toContain("gsk-test");
    // No request was spent at Groq: the kept numbers were used.
    expect(up.calls.some((r) => r.url.includes("api.groq.com"))).toBe(false);
  });

  it("escapes what it quotes, so a provider's message cannot break the text", async () => {
    const up = await paired();
    const a = await connect("groq", "a<b>&c", "gsk-test-telegram-0005");
    await env.DB.prepare("UPDATE connection SET cooldown_until = ?, last_error = ? WHERE id = ?").bind(now() + 300, "500 <html>oops</html>", a).run();
    await message(up, "/status");
    expect(up.sent[0]).toMatchObject({ parse_mode: "HTML" });
    expect(up.sent[0]!.text).toContain("a&lt;b&gt;&amp;c");
    expect(up.sent[0]!.text).toContain("&lt;html&gt;oops");
  });
});

describe("the test message", () => {
  it("goes to the paired chat; 409 before a chat is paired", async () => {
    const up = telegram();
    await admin(up, "PUT", "/telegram", { bot_token: TOKEN });
    expect((await admin(up, "POST", "/telegram/test")).res.status).toBe(409);
    const ready = await paired();
    expect((await admin(ready, "POST", "/telegram/test")).res.status).toBe(200);
    expect(ready.sent).toHaveLength(1);
    expect(ready.sent[0]!.chat_id).toBe(777);
    const down = await paired((req) => (req.url.endsWith("/sendMessage") ? json({ ok: false, description: "Forbidden: bot was blocked by the user" }, 403) : undefined));
    const r = await admin(down, "POST", "/telegram/test");
    expect(r.res.status).toBe(502);
    expect(r.text).toContain("bot was blocked by the user");
  });
});

describe("alerts", () => {
  const T0 = 1_900_000_000;

  it("says nothing before a chat is paired, and checks at most once a minute", async () => {
    const up = telegram();
    await telegramTick(env, up.fn, T0);
    await admin(up, "PUT", "/telegram", { bot_token: TOKEN });
    up.calls.length = 0;
    const a = await connect("groq", "main", "gsk-test-telegram-0010");
    await env.DB.prepare("UPDATE connection SET last_error = '401 Invalid API Key', last_error_at = ? WHERE id = ?").bind(T0, a).run();
    await telegramTick(env, up.fn, T0);
    expect(up.calls).toHaveLength(0);
    const ready = await paired();
    await telegramTick(env, ready.fn, T0 + 100);
    expect(ready.sent).toHaveLength(1);
    await env.DB.prepare("UPDATE connection SET last_error_at = ? WHERE id = ?").bind(T0 + 110, a).run();
    await telegramTick(env, ready.fn, T0 + 130);
    expect(ready.sent).toHaveLength(1);
    await telegramTick(env, ready.fn, T0 + 161);
    expect(ready.sent).toHaveLength(2);
  });

  it("a refused key or sign-in: once for each time it happens", async () => {
    const up = await paired();
    const a = await connect("groq", "main", "gsk-test-telegram-0011");
    await env.DB.prepare("UPDATE connection SET last_error = '401 Invalid API Key', last_error_at = ? WHERE id = ?").bind(T0, a).run();
    await telegramTick(env, up.fn, T0);
    expect(up.sent).toHaveLength(1);
    expect(up.sent[0]!.text).toContain("Groq · main");
    expect(up.sent[0]!.text).toContain("401 Invalid API Key");
    await telegramTick(env, up.fn, T0 + 60);
    await telegramTick(env, up.fn, T0 + 120);
    expect(up.sent).toHaveLength(1);
    // Fixed, then refused again later: said again.
    await env.DB.prepare("UPDATE connection SET last_error = NULL, last_error_at = NULL WHERE id = ?").bind(a).run();
    await telegramTick(env, up.fn, T0 + 180);
    await env.DB.prepare("UPDATE connection SET last_error = '403 Forbidden', last_error_at = ? WHERE id = ?").bind(T0 + 200, a).run();
    await telegramTick(env, up.fn, T0 + 240);
    expect(up.sent).toHaveLength(2);
    // A rate limit or a 5xx is not this alert; an account that is off is left alone.
    await env.DB.prepare("UPDATE connection SET last_error = '429 slow down', last_error_at = ? WHERE id = ?").bind(T0 + 300, a).run();
    await telegramTick(env, up.fn, T0 + 300);
    await env.DB.prepare("UPDATE connection SET last_error = '401 nope', last_error_at = ?, disabled = 1 WHERE id = ?").bind(T0 + 400, a).run();
    await telegramTick(env, up.fn, T0 + 400);
    expect(up.sent).toHaveLength(2);
  });

  it("an account out of requests: once per reset, with the time it is back; a short token window is not news", async () => {
    const up = await paired();
    const a = await connect("groq", "main", "gsk-test-telegram-0012");
    const limit = (model: string, left: number, reset: number | null, tokensLeft: number | null = null, tokensReset: number | null = null) =>
      env.DB.prepare("INSERT OR REPLACE INTO connection_limit (connection, model, requests_limit, requests_remaining, requests_reset_at, tokens_limit, tokens_remaining, tokens_reset_at, seen_at) VALUES (?, ?, 1000, ?, ?, 8000, ?, ?, ?)")
        .bind(a, model, left, reset, tokensLeft, tokensReset, T0)
        .run();
    await limit("m1", 5, T0 + 3600, 0, T0 + 30);
    await telegramTick(env, up.fn, T0);
    expect(up.sent).toHaveLength(0);
    await limit("m1", 0, T0 + 3600);
    await telegramTick(env, up.fn, T0 + 60);
    await telegramTick(env, up.fn, T0 + 120);
    expect(up.sent).toHaveLength(1);
    expect(up.sent[0]!.text).toContain("Groq · main");
    expect(up.sent[0]!.text).toContain("m1");
    // T0 + 3600 is 18:46 UTC: 01:46 at UTC+7.
    expect(up.sent[0]!.text).toContain("01:46");
    // Back, then out again with a later reset.
    await limit("m1", 900, T0 + 90000);
    await telegramTick(env, up.fn, T0 + 4000);
    await limit("m1", 0, T0 + 90000);
    await telegramTick(env, up.fn, T0 + 4100);
    expect(up.sent).toHaveLength(2);
    // Turned off in the console: quiet.
    await admin(up, "PUT", "/telegram", { alerts: { limits: false } });
    await limit("m2", 0, T0 + 90000);
    await telegramTick(env, up.fn, T0 + 4200);
    expect(up.sent).toHaveLength(2);
  });

  it("a provider with every account set aside: after two checks in a row, and once more when it is back", async () => {
    const up = await paired();
    const a = await connect("nvidia", "one", "nv-test-telegram-0013");
    const b = await connect("nvidia", "two", "nv-test-telegram-0014");
    const aside = (id: string, until: number) => env.DB.prepare("UPDATE connection SET cooldown_until = ?, last_error = '503 overloaded' WHERE id = ?").bind(until, id).run();
    await aside(a, T0 + 600);
    await telegramTick(env, up.fn, T0);
    await telegramTick(env, up.fn, T0 + 60);
    expect(up.sent).toHaveLength(0);
    await aside(b, T0 + 600);
    await telegramTick(env, up.fn, T0 + 120);
    // One check is not enough: a short cooldown often clears by itself.
    expect(up.sent).toHaveLength(0);
    await telegramTick(env, up.fn, T0 + 180);
    expect(up.sent).toHaveLength(1);
    expect(up.sent[0]!.text).toContain("NVIDIA NIM");
    expect(up.sent[0]!.text).toContain("no account available");
    await telegramTick(env, up.fn, T0 + 240);
    expect(up.sent).toHaveLength(1);
    await telegramTick(env, up.fn, T0 + 700);
    expect(up.sent).toHaveLength(2);
    expect(up.sent[1]!.text).toContain("available again");
  });

  it("the daily summary: once a day after its hour, with yesterday's use", async () => {
    const up = await paired();
    await addSystem("chat");
    // 08:00 at UTC+7 on 2030-03-18 is 01:00 UTC.
    const eight = Math.floor(Date.UTC(2030, 2, 18, 1, 0, 0) / 1000);
    const yesterdayNoon = eight - 20 * 3600;
    await env.DB.prepare("INSERT INTO usage (system_id, provider, model, status, streamed, input_tokens, output_tokens, at) VALUES ('chat', 'groq', 'm', 200, 0, 1200, 300, ?)").bind(yesterdayNoon).run();
    await connect("groq", "main", "gsk-test-telegram-0015");
    await telegramTick(env, up.fn, eight - 120);
    expect(up.sent).toHaveLength(0);
    await telegramTick(env, up.fn, eight + 5);
    expect(up.sent).toHaveLength(1);
    expect(up.sent[0]!.text).toContain("17/03");
    expect(up.sent[0]!.text).toMatch(/groq: 1 request, 1,500 tokens/);
    expect(up.sent[0]!.text).toContain("Accounts: 1");
    await telegramTick(env, up.fn, eight + 3600);
    expect(up.sent).toHaveLength(1);
    await telegramTick(env, up.fn, eight + 86400 + 60);
    expect(up.sent).toHaveLength(2);
  });

  it("runs from the health check", async () => {
    const up = await paired();
    const a = await connect("groq", "main", "gsk-test-telegram-0016");
    await env.DB.prepare("UPDATE connection SET last_error = '401 Invalid API Key', last_error_at = ? WHERE id = ?").bind(now(), a).run();
    await call(up, "/health");
    expect(up.sent).toHaveLength(1);
  });
});

describe("chat with a model", () => {
  const CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
  const completion = (content: string) => json({ id: "c", object: "chat.completion", model: "m1", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
  /** A paired bot with chat on; the provider's answers come from `provider`. */
  async function chatting(provider: (req: Request) => Response | undefined = (req) => (req.url === CHAT_URL ? completion("hello there") : undefined), ask: Record<string, unknown> = { enabled: true, model: "groq/m1" }) {
    const up = await paired(provider);
    // Each bot in a test starts from the same settings, whatever an earlier one in that test chose.
    const r = await admin(up, "PUT", "/telegram", { ask: { image_model: null, stt_model: null, ...ask } });
    expect(r.res.status, r.text).toBe(200);
    up.sent.length = 0;
    up.calls.length = 0;
    up.bodies.length = 0;
    return up;
  }
  const sentTo = (up: FakeUpstream, url: string) => up.calls.map((r, i) => ({ r, body: up.bodies[i]! })).filter((x) => x.r.url === url);

  it("is off until the owner turns it on; turning it on makes the system the bot's requests run as", async () => {
    const up = await paired();
    expect((await state(up)).ask).toEqual({ enabled: false, model: null, image_model: null, stt_model: null });
    await message(up, "what is 2+2?");
    expect(up.sent[0]!.text).toContain("/quota");
    const r = await admin(up, "PUT", "/telegram", { ask: { enabled: true, model: "groq/m1" } });
    expect(JSON.parse(r.text)).toMatchObject({ ask: { enabled: true, model: "groq/m1", image_model: null, stt_model: null }, system: "telegram" });
    const sys = await env.DB.prepare("SELECT name, allowed_models, disabled FROM system WHERE id = 'telegram'").first<{ name: string; allowed_models: string; disabled: number }>();
    expect(sys).toMatchObject({ allowed_models: '["*"]', disabled: 0 });
    // The system's token is the bot's alone: sealed in the settings, never answered.
    expect(r.text).not.toContain("xllm_");
    for (const ask of [{ enabled: "yes" }, { model: "no slash" }, { model: 5 }, { nope: true }]) expect((await admin(up, "PUT", "/telegram", { ask })).res.status, JSON.stringify(ask)).toBe(400);
  });

  it("answers a plain message with the model, and remembers the conversation", async () => {
    const up = await chatting();
    await message(up, "what is 2+2?");
    const first = sentTo(up, CHAT_URL);
    expect(first).toHaveLength(1);
    expect(JSON.parse(first[0]!.body)).toMatchObject({ model: "m1", messages: [{ role: "user", content: "what is 2+2?" }] });
    const answer = up.sent.at(-1)!;
    expect(answer).toMatchObject({ chat_id: 777, text: "hello there" });
    // The model's words go as plain text: its Markdown or angle brackets cannot break the message.
    expect(answer).not.toHaveProperty("parse_mode");
    expect(up.calls.some((r) => r.url === `${API}/sendChatAction`)).toBe(true);
    await message(up, "and times 3?");
    expect(JSON.parse(sentTo(up, CHAT_URL)[1]!.body).messages).toEqual([
      { role: "user", content: "what is 2+2?" },
      { role: "assistant", content: "hello there" },
      { role: "user", content: "and times 3?" },
    ]);
    // Metered on the bot's own system.
    const rows = await env.DB.prepare("SELECT system_id, provider FROM usage").all<{ system_id: string; provider: string }>();
    expect(rows.results).toEqual([{ system_id: "telegram", provider: "groq" }, { system_id: "telegram", provider: "groq" }]);
  });

  it("/new starts over, and a conversation left for six hours is forgotten", async () => {
    const up = await chatting();
    await message(up, "one");
    await message(up, "/new");
    expect(up.sent.at(-1)!.text).toContain("new conversation");
    await message(up, "two");
    expect(JSON.parse(sentTo(up, CHAT_URL).at(-1)!.body).messages).toEqual([{ role: "user", content: "two" }]);
    const kept = JSON.parse((await env.DB.prepare("SELECT value FROM setting WHERE key = 'telegram_chat'").first<{ value: string }>())!.value);
    kept.at = now() - 6 * 3600 - 5;
    await env.DB.prepare("UPDATE setting SET value = ? WHERE key = 'telegram_chat'").bind(JSON.stringify(kept)).run();
    await message(up, "three");
    expect(JSON.parse(sentTo(up, CHAT_URL).at(-1)!.body).messages).toEqual([{ role: "user", content: "three" }]);
  });

  it("/model says which model answers and changes it", async () => {
    const up = await chatting();
    await message(up, "/model");
    expect(up.sent.at(-1)!.text).toContain("groq/m1");
    await message(up, "/model groq/m2");
    expect(up.sent.at(-1)!.text).toContain("groq/m2");
    expect((await state(up)).ask.model).toBe("groq/m2");
    await message(up, "hi");
    expect(JSON.parse(sentTo(up, CHAT_URL).at(-1)!.body).model).toBe("m2");
    await message(up, "/model not a model");
    expect((await state(up)).ask.model).toBe("groq/m2");
  });

  it("says why when the model does not answer, or none is chosen", async () => {
    const failing = await chatting((req) => (req.url === CHAT_URL ? json({ error: { message: "model overloaded" } }, 503) : undefined));
    await message(failing, "hi");
    expect(failing.sent.at(-1)!.text).toContain("groq/m1");
    expect(failing.sent.at(-1)!.text).toContain("model overloaded");
    const none = await chatting(undefined, { enabled: true, model: null });
    await message(none, "hi");
    expect(none.sent.at(-1)!.text).toContain("/model");
    expect(sentTo(none, CHAT_URL)).toHaveLength(0);
  });

  it("tells the bot's own access being refused from a provider's 401", async () => {
    const provider401 = await chatting((req) => (req.url === CHAT_URL ? json({ error: { message: "Invalid API Key" } }, 401) : undefined));
    await message(provider401, "hi");
    expect(provider401.sent.at(-1)!.text).toContain("Invalid API Key");
    // The owner renewed the system's token on the Systems page: the bot's token no longer opens the gateway.
    const up = await chatting();
    await env.DB.prepare("UPDATE system SET token_sha256 = 'changed' WHERE id = 'telegram'").run();
    await message(up, "hi");
    expect(up.sent.at(-1)!.text).toContain("off and on again");
    // Turning chat off and on gives the bot a new token.
    await admin(up, "PUT", "/telegram", { ask: { enabled: false } });
    await admin(up, "PUT", "/telegram", { ask: { enabled: true } });
    await message(up, "hi again");
    expect(up.sent.at(-1)!.text).toBe("hello there");
  });

  it("handles an update once, though Telegram may send it again", async () => {
    const up = await chatting();
    await update(up, { text: "hi" }, undefined, undefined, 5555);
    await update(up, { text: "hi" }, undefined, undefined, 5555);
    expect(sentTo(up, CHAT_URL)).toHaveLength(1);
  });

  it("never runs a stranger's message", async () => {
    const up = await chatting();
    await message(up, "use my quota", { id: 888, first_name: "Eve" });
    expect(up.calls).toHaveLength(0);
  });

  it("a voice message is written out by the speech model, then answered", async () => {
    const STT_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
    const up = await chatting(
      (req) => {
        if (req.url === `${API}/getFile`) return json({ ok: true, result: { file_id: "f1", file_path: "voice/file_1.oga", file_size: 2048 } });
        if (req.url === `https://api.telegram.org/file/bot${TOKEN}/voice/file_1.oga`) return new Response(new Uint8Array([79, 103, 103, 83]), { headers: { "content-type": "audio/ogg" } });
        if (req.url === STT_URL) return json({ text: "xin chào bot" });
        if (req.url === CHAT_URL) return completion("chào bạn");
        return undefined;
      },
      { enabled: true, model: "groq/m1", stt_model: "groq/whisper-large-v3-turbo" },
    );
    await update(up, { voice: { file_id: "f1", duration: 3, file_size: 2048, mime_type: "audio/ogg" } });
    const stt = up.calls.find((r) => r.url === STT_URL)!;
    expect(stt.headers.get("content-type")).toContain("multipart/form-data");
    expect(JSON.parse(sentTo(up, CHAT_URL)[0]!.body).messages).toEqual([{ role: "user", content: "xin chào bot" }]);
    expect(up.sent.map((m) => m.text)).toEqual([expect.stringContaining("xin chào bot"), "chào bạn"]);
    // No speech model chosen: said so, nothing fetched.
    const off = await chatting();
    await update(off, { voice: { file_id: "f1", duration: 3, file_size: 2048 } });
    expect(off.calls.some((r) => r.url === `${API}/getFile`)).toBe(false);
    expect(off.sent.at(-1)!.text).toContain("speech");
  });

  it("/img draws with the image model and sends the picture", async () => {
    const IMG_URL = "https://api.openai.com/v1/images/generations";
    const up = await chatting((req) => (req.url === IMG_URL ? json({ created: 1, data: [{ b64_json: "aGVsbG8=" }] }) : undefined), { enabled: true, model: "groq/m1", image_model: "openai/gpt-image-1" });
    await message(up, "/img a red apple on a table");
    expect(JSON.parse(sentTo(up, IMG_URL)[0]!.body)).toMatchObject({ model: "gpt-image-1", prompt: "a red apple on a table" });
    const photo = up.calls.find((r) => r.url === `${API}/sendPhoto`)!;
    expect(photo.headers.get("content-type")).toContain("multipart/form-data");
    await message(up, "/img");
    expect(up.sent.at(-1)!.text).toContain("/img");
    const off = await chatting();
    await message(off, "/img a cat");
    expect(off.sent.at(-1)!.text).toContain("image model");
  });
});
