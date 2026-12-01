import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { AiRouter } from "../src/ai-router.ts";
import type { Config } from "../src/config.ts";
import { open } from "../src/crypto.ts";
import { Store } from "../src/db.ts";
import { PendingLogins, challengeOf } from "../src/oauth.ts";
import { createApp } from "../src/server.ts";
import { fakeServer, type Reply, type Seen } from "./fake-server.ts";

// Every id, secret, code and token below is a made-up value for these tests.

const tmp = mkdtempSync(join(tmpdir(), "clip-oauth-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const key = Buffer.alloc(32, 7);
const SECRET = "studio-secret-for-tests-only";
const auth = { authorization: `Bearer ${SECRET}`, "content-type": "application/json" };
const REDIRECT = "https://gw.example/studio/oauth/callback";

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.map((c) => c()));
  closers = [];
});

async function setup(handle: (r: Seen) => Reply, now: () => number = Date.now) {
  const s = await fakeServer(handle);
  closers.push(s.close);
  const config: Config = { port: 0, dataDir: tmp, aiRouterUrl: "http://127.0.0.1:9", aiRouterToken: "t", channelsKey: key, secret: SECRET, publicBaseUrl: null, subtitleFont: "DejaVu Sans", fontsDir: null };
  const store = new Store(":memory:");
  const app = createApp({ store, ai: new AiRouter({ baseUrl: config.aiRouterUrl, token: "t" }), config, logins: new PendingLogins(now), oauth: { fetch, base: s.url } });
  const call = async (method: string, path: string, body?: unknown): Promise<Response> => app.request(path, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
  const anonymous = async (path: string): Promise<Response> => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  return { s, store, call, anonymous };
}

const start = async (call: (m: string, p: string, b?: unknown) => Promise<Response>, body: Record<string, unknown>) => {
  const r = await call("POST", "/api/oauth/start", { redirect_uri: REDIRECT, ...body });
  expect(r.status, await r.clone().text()).toBe(200);
  return (await r.json()) as { state: string; authorize_url: string };
};

describe("channel sign-in (OAuth)", () => {
  it("YouTube: an authorize URL with offline access and consent; the code becomes a sealed channel", async () => {
    const { s, store, call } = await setup((r) =>
      r.path.startsWith("/token")
        ? { json: { access_token: "ya29.fake", refresh_token: "1//fake-refresh", expires_in: 3599 } }
        : { json: { items: [{ snippet: { title: "Kênh Học Tiếng Anh" } }] } },
    );
    const kinds = (await (await call("GET", "/api/channel-kinds")).json()) as { kinds: { kind: string; oauth: { appFields: { key: string }[] } | null }[] };
    expect(kinds.kinds.find((k) => k.kind === "youtube")!.oauth!.appFields.map((f) => f.key)).toEqual(["client_id", "client_secret"]);
    expect(kinds.kinds.find((k) => k.kind === "telegram")!.oauth).toBeNull();

    const { state, authorize_url } = await start(call, { kind: "youtube", app: { client_id: "cid.apps.googleusercontent.com", client_secret: "GOCSPX-fake" }, config: { privacy: "unlisted" } });
    const u = new URL(authorize_url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: "cid.apps.googleusercontent.com", redirect_uri: REDIRECT, response_type: "code", access_type: "offline", prompt: "consent", state });
    expect(u.searchParams.has("code_challenge")).toBe(false);
    expect(u.searchParams.get("scope")).toContain("https://www.googleapis.com/auth/youtube.upload");
    expect(authorize_url).not.toContain("GOCSPX-fake");

    expect(await (await call("POST", "/api/oauth/finish", { state, code: "4/fake-code" })).json()).toEqual({ state, status: "done" });
    const tokenReq = s.seen.find((x) => x.path.startsWith("/token"))!;
    const sent = Object.fromEntries(new URLSearchParams(tokenReq.text));
    expect(sent).toMatchObject({ client_id: "cid.apps.googleusercontent.com", client_secret: "GOCSPX-fake", code: "4/fake-code", redirect_uri: REDIRECT, grant_type: "authorization_code" });
    expect(sent.code_verifier).toBeUndefined();

    const result = (await (await call("GET", `/api/oauth/${state}`)).json()) as { status: string; channel: { name: string } };
    expect(result).toMatchObject({ status: "done", channel: { name: "Kênh Học Tiếng Anh" } });
    const [ch] = store.channels();
    expect(ch).toMatchObject({ kind: "youtube", name: "Kênh Học Tiếng Anh", config: { privacy: "unlisted" } });
    expect(open(key, ch!.secret)).toEqual({ client_id: "cid.apps.googleusercontent.com", client_secret: "GOCSPX-fake", refresh_token: "1//fake-refresh" });
    // Nothing secret in what the console reads.
    expect(JSON.stringify(result)).not.toMatch(/fake-refresh|GOCSPX/);
    // A code is used once.
    expect(await (await call("POST", "/api/oauth/finish", { state, code: "4/again" })).json()).toEqual({ state, status: "done" });
    expect(store.channels()).toHaveLength(1);
  });

  it("Facebook: several Pages are a choice; the chosen Page's token and id are stored", async () => {
    const { s, store, call } = await setup((r) => {
      if (r.path.includes("fb_exchange_token")) return { json: { access_token: "EAAlong", token_type: "bearer" } };
      if (r.path.includes("/oauth/access_token")) return { json: { access_token: "EAAshort" } };
      return { json: { data: [{ id: "111", name: "Say It OK", access_token: "EAApage111" }, { id: "222", name: "xDev", access_token: "EAApage222" }] } };
    });
    const { state, authorize_url } = await start(call, { kind: "facebook", app: { app_id: "1234567890", app_secret: "fb-secret" }, name: "" });
    expect(new URL(authorize_url).pathname).toBe("/v27.0/dialog/oauth");
    expect(new URL(authorize_url).searchParams.get("scope")).toBe("pages_show_list,pages_read_engagement,pages_manage_posts");
    expect(await (await call("POST", "/api/oauth/finish", { state, code: "fb-code" })).json()).toEqual({ state, status: "choose" });
    expect(s.seen[0]!.path).toContain("redirect_uri=" + encodeURIComponent(REDIRECT));
    expect(s.seen[2]!.headers.authorization).toBe("Bearer EAAlong");
    const r = (await (await call("GET", `/api/oauth/${state}`)).json()) as { options: unknown };
    expect(r.options).toEqual([
      { id: "111", name: "Say It OK" },
      { id: "222", name: "xDev" },
    ]);
    expect(JSON.stringify(r)).not.toContain("EAApage");
    expect((await call("POST", `/api/oauth/${state}/choose`, { id: "999" })).status).toBe(400);
    expect((await call("POST", `/api/oauth/${state}/choose`, { id: "222" })).status).toBe(201);
    const [ch] = store.channels();
    expect(ch).toMatchObject({ kind: "facebook", name: "xDev", config: { page_id: "222" } });
    expect(open(key, ch!.secret)).toEqual({ page_access_token: "EAApage222" });
  });

  it("Instagram: one linked account is saved at once, with its user id", async () => {
    const { store, call } = await setup((r) =>
      r.path.includes("/oauth/access_token")
        ? { json: { access_token: "EAAtoken" } }
        : { json: { data: [{ id: "111", name: "Page", access_token: "EAApage", instagram_business_account: { id: "1784", username: "sayitok" } }, { id: "333", name: "No IG", access_token: "x" }] } },
    );
    const { state } = await start(call, { kind: "instagram", app: { app_id: "1", app_secret: "s" } });
    expect(await (await call("POST", "/api/oauth/finish", { state, code: "c" })).json()).toEqual({ state, status: "done" });
    expect(store.channels()[0]).toMatchObject({ kind: "instagram", name: "@sayitok", config: { ig_user_id: "1784" } });
  });

  it("TikTok and Zalo: their token calls, PKCE, and an error in a 200 answer", async () => {
    const { s, store, call } = await setup((r) =>
      r.path.startsWith("/v2/oauth/token")
        ? { json: { access_token: "act.fake", refresh_token: "rft.fake", open_id: "o1", expires_in: 86400 } }
        : { json: { error: -14019, message: "Invalid code" } },
    );
    let { state, authorize_url } = await start(call, { kind: "tiktok", app: { client_key: "awkey", client_secret: "tt-secret" }, config: { privacy_level: "SELF_ONLY" } });
    expect(new URL(authorize_url).searchParams.get("client_key")).toBe("awkey");
    expect(new URL(authorize_url).searchParams.get("scope")).toBe("user.info.basic,video.publish");
    await call("POST", "/api/oauth/finish", { state, code: "tt-code" });
    expect(Object.fromEntries(new URLSearchParams(s.seen[0]!.text))).toMatchObject({ client_key: "awkey", client_secret: "tt-secret", code: "tt-code", grant_type: "authorization_code" });
    expect(open(key, store.channels()[0]!.secret)).toEqual({ client_key: "awkey", client_secret: "tt-secret", refresh_token: "rft.fake" });

    ({ state, authorize_url } = await start(call, { kind: "zalo", app: { app_id: "zl1", secret_key: "zl-secret" } }));
    const challenge = new URL(authorize_url).searchParams.get("code_challenge")!;
    // The same in base64url and in plain base64 without padding.
    expect(challenge).toMatch(/^[A-Za-z0-9]{43}$/);
    await call("POST", "/api/oauth/finish", { state, code: "zl-code" });
    expect(s.seen[1]!.headers.secret_key).toBe("zl-secret");
    const zalo = Object.fromEntries(new URLSearchParams(s.seen[1]!.text));
    expect(zalo).toMatchObject({ app_id: "zl1", code: "zl-code", grant_type: "authorization_code" });
    expect(zalo.code_verifier).toHaveLength(43);
    expect(challengeOf(zalo.code_verifier!)).toBe(challenge);
    const r = (await (await call("GET", `/api/oauth/${state}`)).json()) as { status: string; message: string };
    expect(r).toMatchObject({ status: "error", message: "Zalo: Invalid code" });
    expect(store.channels()).toHaveLength(1);
  });

  it("refuses a bad start, a refusal from the platform, an unknown or expired state", async () => {
    let t = 1_000_000;
    const { call, anonymous } = await setup(() => ({ json: {} }), () => t);
    expect((await call("POST", "/api/oauth/start", { kind: "telegram", redirect_uri: REDIRECT, app: {} })).status).toBe(400);
    expect((await call("POST", "/api/oauth/start", { kind: "youtube", redirect_uri: "http://evil.example/studio/oauth/callback", app: { client_id: "a", client_secret: "b" } })).status).toBe(400);
    expect((await call("POST", "/api/oauth/start", { kind: "youtube", redirect_uri: "https://gw.example/elsewhere", app: { client_id: "a", client_secret: "b" } })).status).toBe(400);
    expect((await call("POST", "/api/oauth/start", { kind: "youtube", redirect_uri: REDIRECT, app: { client_id: "a" } })).status).toBe(400);
    const { state } = await start(call, { kind: "youtube", app: { client_id: "a", client_secret: "b" } });
    await call("POST", "/api/oauth/finish", { state, error: "access_denied" });
    expect(await (await call("GET", `/api/oauth/${state}`)).json()).toMatchObject({ status: "error", message: "the platform said: access_denied" });
    expect((await call("POST", "/api/oauth/finish", { state: "x".repeat(43), code: "c" })).status).toBe(404);
    const late = await start(call, { kind: "youtube", app: { client_id: "a", client_secret: "b" } });
    t += 16 * 60 * 1000;
    expect((await call("GET", `/api/oauth/${late.state}`)).status).toBe(404);
    // The whole sign-in API needs the shared secret: only the gateway calls finish.
    for (const path of ["/api/oauth/start", "/api/oauth/finish"]) expect((await anonymous(path)).status).toBe(401);
  });
});
