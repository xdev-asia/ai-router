import { createHash, randomBytes } from "node:crypto";
import { callJson, form, type Field, type PublishContext } from "./publishers/types.ts";

/**
 * Signing a channel in with the platform's own page (OAuth 2.0 authorization code), instead of pasting tokens. The
 * owner gives the app's id and secret (their app on the platform) and registers the gateway's callback URL there;
 * the console sends the browser to the platform; the platform sends it back to the gateway's public
 * /studio/oauth/callback, which hands the code here (`finish`). What a channel needs is stored sealed, as for a
 * channel added by hand. A sign-in waits here, in memory, for 15 minutes; a restart forgets it.
 */

export interface Grant {
  /** The channel's secret fields, as its publisher reads them. */
  secret: Record<string, string>;
  /** Config fields the sign-in learned (a Page id, an Instagram user id). */
  config: Record<string, string>;
  /** A name for the channel, from the account (a Page's or channel's name). */
  name?: string;
}

/** One choice when the account has several (Facebook Pages, Instagram accounts). */
export interface Option {
  id: string;
  name: string;
  grant: Grant;
}

export interface OAuthKind {
  kind: string;
  /** The app's fields the owner types: its id and secret on the platform. */
  appFields: Field[];
  /** Config fields the sign-in fills, left out of the form. */
  fills: string[];
  /** PKCE (S256) in the authorize URL and the code exchange. */
  pkce: boolean;
  authorizeUrl(app: Record<string, string>, p: { redirectUri: string; state: string; challenge: string | null }): string;
  /** The code for what the channel needs: one grant, or a choice of several. */
  exchange(app: Record<string, string>, p: { code: string; redirectUri: string; verifier: string | null }, ctx: PublishContext): Promise<Grant | Option[]>;
}

const b64url = (b: Buffer) => b.toString("base64url");
export const newState = () => b64url(randomBytes(32));
export const challengeOf = (verifier: string) => b64url(createHash("sha256").update(verifier).digest());
/**
 * A 43-character PKCE verifier whose S256 challenge has no `-` or `_`, so it reads the same in base64url and in
 * plain base64 without padding (Zalo's docs say "Base64", without saying which).
 */
export function newVerifier(): string {
  for (;;) {
    const v = b64url(randomBytes(32));
    if (!/[-_]/.test(challengeOf(v))) return v;
  }
}

const url = (base: string, q: Record<string, string>) => `${base}?${new URLSearchParams(q).toString()}`;

// ---- the platforms: endpoints, params and fields from each one's developer docs, checked 2026-12-01

/** Meta's Graph API version for sign-in (the current one on 2026-12-01). Posting keeps its own (graph_version). */
const META_VERSION = "v27.0";
const GRAPH = (v: string | undefined) => `https://graph.facebook.com/${v || META_VERSION}`;

/** Facebook Login's code for a long-lived user token (Pages: their tokens from it do not expire). */
async function facebookUserToken(app: Record<string, string>, p: { code: string; redirectUri: string }, ctx: PublishContext, version: string | undefined): Promise<string> {
  const { json: short } = await callJson<{ access_token?: string }>(ctx, "Facebook", url(`${GRAPH(version)}/oauth/access_token`, { client_id: app.app_id!, client_secret: app.app_secret!, redirect_uri: p.redirectUri, code: p.code }), { method: "GET" });
  if (!short.access_token) throw new Error("Facebook answered no access token");
  const { json: long } = await callJson<{ access_token?: string }>(
    ctx,
    "Facebook",
    url(`${GRAPH(version)}/oauth/access_token`, { grant_type: "fb_exchange_token", client_id: app.app_id!, client_secret: app.app_secret!, fb_exchange_token: short.access_token }),
    { method: "GET" },
  );
  if (!long.access_token) throw new Error("Facebook answered no long-lived token");
  return long.access_token;
}

interface FbPage {
  id?: string;
  name?: string;
  access_token?: string;
  instagram_business_account?: { id?: string; username?: string };
}

async function facebookPages(token: string, ctx: PublishContext, version: string | undefined, fields: string): Promise<FbPage[]> {
  const { json } = await callJson<{ data?: FbPage[] }>(ctx, "Facebook", url(`${GRAPH(version)}/me/accounts`, { fields, limit: "100" }), { method: "GET", headers: { authorization: `Bearer ${token}` } });
  return Array.isArray(json.data) ? json.data : [];
}

const appId: Field = { key: "app_id", label: "App ID" };
const appSecret: Field = { key: "app_secret", label: "App secret" };

export const OAUTH_KINDS: OAuthKind[] = [
  {
    kind: "youtube",
    appFields: [
      { key: "client_id", label: "OAuth client ID", help: "Google Cloud, a Web application client" },
      { key: "client_secret", label: "OAuth client secret" },
    ],
    fills: [],
    // Google's web-server flow, a confidential client: no PKCE in its docs for it.
    pkce: false,
    // access_type=offline and prompt=consent: Google hands a refresh token on every consent, not only the first.
    // (It keeps 100 refresh tokens per account and client; signing in again only to add a channel stays far below.)
    authorizeUrl: (app, p) =>
      url("https://accounts.google.com/o/oauth2/v2/auth", {
        client_id: app.client_id!,
        redirect_uri: p.redirectUri,
        response_type: "code",
        scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state: p.state,
        ...(p.challenge ? { code_challenge: p.challenge, code_challenge_method: "S256" } : {}),
      }),
    async exchange(app, p, ctx) {
      const { json } = await callJson<{ access_token?: string; refresh_token?: string }>(ctx, "Google OAuth", "https://oauth2.googleapis.com/token", {
        method: "POST",
        body: form({ client_id: app.client_id!, client_secret: app.client_secret!, code: p.code, redirect_uri: p.redirectUri, grant_type: "authorization_code", ...(p.verifier ? { code_verifier: p.verifier } : {}) }),
      });
      if (!json.refresh_token) throw new Error("Google answered no refresh token: remove the app's access at myaccount.google.com/permissions and sign in again");
      let name: string | undefined;
      if (json.access_token) {
        const { json: ch } = await callJson<{ items?: { snippet?: { title?: string } }[] }>(ctx, "YouTube", "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
          method: "GET",
          headers: { authorization: `Bearer ${json.access_token}` },
        }).catch(() => ({ json: {} as { items?: { snippet?: { title?: string } }[] } }));
        name = ch.items?.[0]?.snippet?.title;
      }
      return { secret: { client_id: app.client_id!, client_secret: app.client_secret!, refresh_token: json.refresh_token }, config: {}, name };
    },
  },
  {
    kind: "tiktok",
    appFields: [
      { key: "client_key", label: "Client key" },
      { key: "client_secret", label: "Client secret" },
    ],
    fills: [],
    // TikTok documents PKCE for mobile and desktop apps, not for web.
    pkce: false,
    authorizeUrl: (app, p) =>
      url("https://www.tiktok.com/v2/auth/authorize/", {
        client_key: app.client_key!,
        redirect_uri: p.redirectUri,
        response_type: "code",
        // Direct Post needs video.publish (video.upload is for drafts). Access tokens last 2 hours, refresh tokens 180
        // days and rotate on each refresh (the publisher stores the new one).
        scope: "user.info.basic,video.publish",
        state: p.state,
        ...(p.challenge ? { code_challenge: p.challenge, code_challenge_method: "S256" } : {}),
      }),
    async exchange(app, p, ctx) {
      const { json } = await callJson<{ refresh_token?: string; open_id?: string; error?: string; error_description?: string }>(ctx, "TikTok", "https://open.tiktokapis.com/v2/oauth/token/", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ client_key: app.client_key!, client_secret: app.client_secret!, code: p.code, grant_type: "authorization_code", redirect_uri: p.redirectUri, ...(p.verifier ? { code_verifier: p.verifier } : {}) }),
      });
      if (json.error) throw new Error(`TikTok: ${json.error_description || json.error}`);
      if (!json.refresh_token) throw new Error("TikTok answered no refresh token");
      return { secret: { client_key: app.client_key!, client_secret: app.client_secret!, refresh_token: json.refresh_token }, config: {} };
    },
  },
  {
    kind: "facebook",
    appFields: [appId, appSecret],
    fills: ["page_id"],
    pkce: false,
    authorizeUrl: (app, p) =>
      url(`https://www.facebook.com/${META_VERSION}/dialog/oauth`, {
        client_id: app.app_id!,
        redirect_uri: p.redirectUri,
        response_type: "code",
        // What Meta's Reels publishing guide asks for. A Page token from a long-lived user token does not expire.
        scope: "pages_show_list,pages_read_engagement,pages_manage_posts",
        state: p.state,
      }),
    async exchange(app, p, ctx) {
      const token = await facebookUserToken(app, p, ctx, undefined);
      const pages = (await facebookPages(token, ctx, undefined, "id,name,access_token")).filter((x) => x.id && x.access_token);
      if (!pages.length) throw new Error("Facebook: this account manages no Page the app was allowed to");
      return pages.map((pg) => ({ id: pg.id!, name: pg.name ?? pg.id!, grant: { secret: { page_access_token: pg.access_token! }, config: { page_id: pg.id! }, name: pg.name } }));
    },
  },
  {
    kind: "instagram",
    appFields: [appId, appSecret],
    fills: ["ig_user_id"],
    pkce: false,
    // Through Facebook Login: an Instagram professional account linked to a Page (Meta still lists it with publishing;
    // its newer Unified Login for new integrations is not used here).
    authorizeUrl: (app, p) =>
      url(`https://www.facebook.com/${META_VERSION}/dialog/oauth`, {
        client_id: app.app_id!,
        redirect_uri: p.redirectUri,
        response_type: "code",
        scope: "instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement",
        state: p.state,
      }),
    async exchange(app, p, ctx) {
      const token = await facebookUserToken(app, p, ctx, undefined);
      const pages = await facebookPages(token, ctx, undefined, "id,name,access_token,instagram_business_account{id,username}");
      const linked = pages.filter((x) => x.instagram_business_account?.id && x.access_token);
      if (!linked.length) throw new Error("Instagram: no Page of this account has an Instagram professional account linked");
      return linked.map((pg) => {
        const ig = pg.instagram_business_account!;
        const label = ig.username ? `@${ig.username}` : ig.id!;
        return { id: ig.id!, name: `${label} (${pg.name ?? pg.id})`, grant: { secret: { access_token: pg.access_token! }, config: { ig_user_id: ig.id! }, name: label } };
      });
    },
  },
  {
    kind: "zalo",
    appFields: [
      { key: "app_id", label: "App ID" },
      { key: "secret_key", label: "App secret key" },
    ],
    fills: [],
    // Zalo needs PKCE. The OA docs tell to build this link in the developer console; its form here is [Unverified]
    // against them (it is the one Zalo's OA API answers to). Zalo also wants the callback's domain verified.
    pkce: true,
    authorizeUrl: (app, p) =>
      url("https://oauth.zaloapp.com/v4/oa/permission", { app_id: app.app_id!, redirect_uri: p.redirectUri, state: p.state, ...(p.challenge ? { code_challenge: p.challenge } : {}) }),
    async exchange(app, p, ctx) {
      const { json } = await callJson<{ refresh_token?: string; error?: number | string; message?: string; error_name?: string }>(ctx, "Zalo", "https://oauth.zaloapp.com/v4/oa/access_token", {
        method: "POST",
        headers: { secret_key: app.secret_key!, "content-type": "application/x-www-form-urlencoded" },
        body: form({ app_id: app.app_id!, code: p.code, grant_type: "authorization_code", ...(p.verifier ? { code_verifier: p.verifier } : {}) }),
      });
      if (json.error && json.error !== 0) throw new Error(`Zalo: ${json.message || json.error_name || json.error}`);
      if (!json.refresh_token) throw new Error("Zalo answered no refresh token");
      return { secret: { app_id: app.app_id!, secret_key: app.secret_key!, refresh_token: json.refresh_token }, config: {} };
    },
  },
];

export const oauthKind = (kind: string): OAuthKind | undefined => OAUTH_KINDS.find((k) => k.kind === kind);

// ---- sign-ins waiting for their callback

export interface Pending {
  kind: string;
  name: string;
  app: Record<string, string>;
  config: Record<string, string>;
  redirectUri: string;
  verifier: string | null;
  expires: number;
  /** After the callback: done (the channel made), a choice to make, or why it failed. */
  result?: { status: "done"; channelId: string; name: string } | { status: "choose"; options: Option[] } | { status: "error"; message: string };
}

const TTL_MS = 15 * 60 * 1000;

export class PendingLogins {
  private map = new Map<string, Pending>();
  constructor(private now: () => number = Date.now) {}
  add(p: Omit<Pending, "expires">): string {
    this.sweep();
    const state = newState();
    this.map.set(state, { ...p, expires: this.now() + TTL_MS });
    return state;
  }
  get(state: string): Pending | null {
    this.sweep();
    return this.map.get(state) ?? null;
  }
  delete(state: string): void {
    this.map.delete(state);
  }
  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.map) if (v.expires <= t) this.map.delete(k);
  }
}
