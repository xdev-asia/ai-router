import { Hono, type Context } from "hono";
import { mcpRoutes } from "./mcp";
import { cors } from "hono/cors";
import { adminRoutes } from "./admin";
import { consoleAuthRoutes, type Idp } from "./console-auth";
import { withCustomProviders } from "./custom-providers";
import type { AppEnv } from "./env";
import { anthropicError } from "./errors";
import { geminiRoutes } from "./gemini";
import { finishLogin, isPendingState } from "./oauth";
import { openaiRoutes } from "./openai";
import { logRequest } from "./logs";
import { anthropicRoutes, type Upstream } from "./proxy";
import { skillRoutes } from "./skills";
import { studioFileRoutes, studioOAuthRoutes } from "./studio";
import { telegramRoutes, telegramTick } from "./telegram";
import { withDeadlines, withTimeouts } from "./timeouts";

/**
 * Security response headers, on every Worker response (and, via dist/_headers, on the static console too).
 * Only headers that stop framing, MIME sniffing and referrer leaks, and ask for HTTPS: never CORP/COOP/COEP,
 * which would break the gateway's cross-origin use from other apps' SDKs.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "frame-ancestors 'none'",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** The page a provider's sign-in ends on: one sentence, no script, no token. */
function loginPage(r: { ok: true; name: string } | { ok: false; message: string }): string {
  const text = r.ok ? `Signed in as ${escapeHtml(r.name)}. You can close this tab and go back to the console.` : `The sign-in did not finish: ${escapeHtml(r.message)}. Go back to the console and try again.`;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>ai-router</title><body style="font-family: system-ui, sans-serif; margin: 3rem auto; max-width: 32rem; padding: 0 1rem; line-height: 1.5"><p>${text}</p></body></html>`;
}

export interface Deps {
  /** Sends a request to the provider. `fetch` in production; a fake in tests. */
  upstream: Upstream;
  /** Sends a request to xDev ID (console sign-in). `fetch` in production; a fake in tests. */
  idp?: Idp;
  /** How long one second of an upstream timeout lasts (timeouts.ts): 1000; tests shorten it. */
  secondMs?: number;
}

/**
 * LLM gateway. Each calling system keeps using its provider's official SDK and only changes the base URL:
 * `new Anthropic({ apiKey: <gateway token>, baseURL: "https://<host>/anthropic" })`.
 * A provider is a path prefix, so another one can be added beside `/anthropic` without touching it.
 */
export function makeApp(deps: Deps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Every provider request waits at most the owner's first-byte and idle limits (timeouts.ts).
  const upstream = withDeadlines(deps.upstream);
  app.use("*", async (c, next) => {
    c.set("startedAt", Date.now());
    await next();
    // A passed-through upstream response can have immutable headers; then rebuild around the same body.
    try {
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(k, v);
    } catch {
      const headers = new Headers(c.res.headers);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) headers.set(k, v);
      c.res = new Response(c.res.body, { status: c.res.status, statusText: c.res.statusText, headers });
    }
  });
  // One log line per gateway request (logs.ts): never a body, a key or a token.
  // The logged path is the pathname only, so a Gemini `?key=<token>` never reaches the log.
  for (const path of ["/v1", "/v1/*", "/v1beta/*", "/openai/*", "/anthropic/*"]) app.use(path, logRequest);
  // The owner's providers (custom-providers.ts), read once per request so routing and the console see them.
  const timeouts = withTimeouts(deps.secondMs);
  for (const path of ["/v1", "/v1/*", "/v1beta/*", "/openai/*", "/anthropic/*", "/admin/*", "/mcp", "/mcp/*"]) {
    app.use(path, withCustomProviders);
    app.use(path, timeouts);
  }
  // No token: compose's healthcheck and the console's new-build check (web/version.ts) read it. The build is a
  // commit of the repository and a time, nothing secret.
  // It is also the gateway's clock: compose asks it every 30 s, and each call lets the Telegram bot check for
  // alerts and its daily summary (telegram.ts; at most once a minute, nothing when no bot is set up).
  const health = (c: Context<AppEnv>) => {
    c.executionCtx.waitUntil(telegramTick(c.env, upstream).catch(() => undefined));
    return c.json({ ok: true, version: c.env.APP_VERSION?.trim() || "dev", built_at: c.env.APP_BUILT_AT?.trim() || null });
  };
  app.get("/health", health);
  app.get("/api/health", health);
  // A provider's sign-in page sends the browser back here (Codex: http://localhost:1455/auth/callback, so only
  // when that port reaches this Worker). Anything that is not one of our pending logins is the console's own
  // sign-in with xDev ID, handled below.
  app.get("/auth/callback", async (c, next) => {
    const state = c.req.query("state");
    if (!state || !(await isPendingState(c.env.DB, state))) return next();
    const code = c.req.query("code");
    const result = code
      ? await finishLogin(c.env, upstream, null, code, state)
      : ({ ok: false, status: 400, error: "provider_refused", message: c.req.query("error_description") ?? c.req.query("error") ?? "the sign-in was not completed" } as const);
    return c.html(loginPage(result.ok ? { ok: true, name: result.name } : { ok: false, message: result.message }), result.ok ? 200 : result.status);
  });
  const idp: Idp = deps.idp ?? ((req) => fetch(req));
  app.route("/auth", consoleAuthRoutes(idp));
  const admin = adminRoutes(upstream, idp, { studio: deps.upstream });
  app.route("/admin", admin);
  // MCP (mcp.ts): the admin API as tools, for any AI client, with the admin token.
  app.route("/mcp", mcpRoutes(adminRoutes(upstream, idp, { trusted: true })));
  app.route("/skills", skillRoutes());
  studioFileRoutes(app, deps.upstream);
  studioOAuthRoutes(app, deps.upstream);
  // The owner's Telegram bot: Telegram posts the bot's updates here (telegram.ts).
  telegramRoutes(app, upstream);
  const anthropic = anthropicRoutes(upstream);
  const openai = openaiRoutes(upstream);
  app.route("/anthropic", anthropic);
  app.route("/openai", openai);

  // /v1/* with no provider prefix. Same handlers, same gateway token, same metering.
  // Any origin may call them (CORS *); the gateway token is still required.
  // Allowed headers mirror the preflight's: a "*" there would not cover Authorization.
  const v1Cors = cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], maxAge: 86400 });
  app.use("/v1", v1Cors);
  app.use("/v1/*", v1Cors);
  // Gemini API (Gemini CLI: GOOGLE_GEMINI_BASE_URL=https://<host>, the gateway token as GEMINI_API_KEY).
  app.use("/v1beta/*", v1Cors);
  app.route("/v1beta", geminiRoutes(upstream));
  app.all("/v1/v1/*", (c) => {
    const url = new URL(c.req.url);
    url.pathname = url.pathname.replace(/^(\/v1)+\/v1\//, "/v1/");
    return app.fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
  });
  app.all("/v1/messages", (c) => anthropic.fetch(c.req.raw, c.env, c.executionCtx));
  app.all("/v1/messages/*", (c) => anthropic.fetch(c.req.raw, c.env, c.executionCtx));
  app.all("/v1", (c) => openai.fetch(c.req.raw, c.env, c.executionCtx));
  app.all("/v1/*", (c) => openai.fetch(c.req.raw, c.env, c.executionCtx));
  app.notFound((c) => anthropicError(c, 404, "not_found_error", "not found"));
  return app;
}
