/**
 * Providers whose own API says what an account has left, read with the same key that calls the models, by a GET
 * that runs no model. Endpoints and fields from each provider's API reference, checked 2026-11-30; none has been
 * called with a real key from here. A provider not here is shown from the limits its answers carried (quota.ts).
 */
import { cloudflareKeyParts } from "./media-providers/common";
import type { QuotaReport, QuotaWindow } from "./quota";

type Fetch = (req: Request) => Promise<Response>;
type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number) => Math.min(100, Math.max(0, n));
const nowS = () => Math.floor(Date.now() / 1000);
const seconds = (v: unknown): number | null => {
  const n = num(v);
  if (n !== null) return n >= 1e12 ? Math.floor(n / 1000) : Math.floor(n);
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Math.floor(Date.parse(v) / 1000) : null;
};

const report = (p: Partial<QuotaReport>): QuotaReport => ({
  plan: null,
  tier: null,
  seat: null,
  windows: [],
  limit_reached: false,
  reset_credits: null,
  scope: null,
  checked_at: nowS(),
  message: null,
  error: null,
  ...p,
});
const failed = (status: number, message: string) => report({ error: { status, message } });

/** Money or credits left: a balance row (100% while there is some). */
const balance = (name: string, left: number, currency: string, used = 0): QuotaWindow => ({
  name,
  kind: "balance",
  used: round2(used),
  total: round2(left),
  remaining_percent: left > 0 ? 100 : 0,
  reset_at: null,
  period_seconds: null,
  currency,
});
/** A count used of a limit. */
const count = (name: string, used: number, total: number, reset_at: number | null, period_seconds: number | null): QuotaWindow => ({
  name,
  kind: "count",
  used,
  total,
  remaining_percent: total > 0 ? round2(clamp(((total - used) / total) * 100)) : 0,
  reset_at,
  period_seconds,
});

/** A GET with these headers; the JSON answer, or a failed report. An error body is never read (it may quote the key). */
async function getJson(upstream: Fetch, name: string, url: string, headers: Record<string, string>): Promise<Json | QuotaReport> {
  let res: Response;
  try {
    res = await upstream(new Request(url, { headers: { accept: "application/json", ...headers } }));
  } catch {
    return failed(502, `could not reach ${name}`);
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    return failed(res.status, `${name} refused the key for this (it may need a key with billing access)`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    return failed(res.status, `${name} answered ${res.status}`);
  }
  const j = await res.json().catch(() => null);
  return isObj(j) ? j : failed(502, `${name} answered something that is not JSON`);
}
const isReport = (v: Json | QuotaReport): v is QuotaReport => "windows" in v && "checked_at" in v && "error" in v;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

/** `{credits}` from one GET: Stability AI, Black Forest Labs, Recraft. */
const creditsAt =
  (name: string, url: string, headers: (key: string) => Record<string, string>) =>
  async (upstream: Fetch, key: string): Promise<QuotaReport> => {
    const j = await getJson(upstream, name, url, headers(key));
    if (isReport(j)) return j;
    const c = num(j.credits);
    return c === null ? report({ message: `${name} answered no credits` }) : report({ windows: [balance("credits", c, "credits")], limit_reached: c <= 0 });
  };

const MONTH_S = 30 * 86400;

/**
 * Workers AI: neurons used since 00:00 UTC, from the GraphQL Analytics API, against the 10,000 a day every plan
 * gets free (Workers Paid goes on past it, billed). Cloudflare's docs name the dataset (`aiInferenceAdaptive`); the
 * query's field names are [Unverified] against them (taken from an open-source gateway that reads it the same way),
 * so a query the API refuses is said as it is. The token needs Account Analytics Read besides Workers AI.
 */
const WORKERS_AI_FREE_NEURONS = 10_000;
const WORKERS_AI_QUERY = `query WorkersAiDailyUsage($accountTag: string!, $since: Time!) {
  viewer { accounts(filter: { accountTag: $accountTag }) { aiInferenceAdaptiveGroups(filter: { datetime_geq: $since }, limit: 100) { count sum { totalNeurons } } } }
}`;

async function workersAi(upstream: Fetch, key: string): Promise<QuotaReport> {
  const parts = cloudflareKeyParts(key);
  if (!parts) return failed(0, "the key is not ACCOUNT_ID:API_TOKEN");
  const day = new Date();
  day.setUTCHours(0, 0, 0, 0);
  const since = day.toISOString();
  const resetAt = Math.floor(day.getTime() / 1000) + 86400;
  let res: Response;
  try {
    res = await upstream(
      new Request("https://api.cloudflare.com/client/v4/graphql", {
        method: "POST",
        headers: { authorization: `Bearer ${parts.token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query: WORKERS_AI_QUERY, variables: { accountTag: parts.accountId, since } }),
      }),
    );
  } catch {
    return failed(502, "could not reach Cloudflare");
  }
  const noAnalytics = "Cloudflare: the token needs Account Analytics Read to show neurons used";
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    return failed(res.status, noAnalytics);
  }
  if (!res.ok) {
    await res.body?.cancel();
    return failed(res.status, `Cloudflare analytics answered ${res.status}`);
  }
  const j = (await res.json().catch(() => null)) as { data?: unknown; errors?: unknown } | null;
  const errors = Array.isArray(j?.errors) ? j.errors.filter(isObj) : [];
  if (errors.length) {
    const msg = typeof errors[0]!.message === "string" ? errors[0]!.message : "";
    return /authori[sz]|permission|forbidden|authenticat/i.test(msg) ? failed(403, noAnalytics) : failed(502, `Cloudflare analytics: ${msg.slice(0, 200) || "the query failed"}`);
  }
  const accounts = isObj(j?.data) && isObj(j.data.viewer) && Array.isArray(j.data.viewer.accounts) ? j.data.viewer.accounts : null;
  const groups = accounts && isObj(accounts[0]) && Array.isArray(accounts[0].aiInferenceAdaptiveGroups) ? accounts[0].aiInferenceAdaptiveGroups.filter(isObj) : null;
  if (!groups) return report({ message: "Cloudflare answered no Workers AI analytics for this account" });
  const used = Math.round(groups.reduce((n, g) => n + (isObj(g.sum) ? (num(g.sum.totalNeurons) ?? 0) : 0), 0));
  return report({ plan: "Workers AI", windows: [count("neurons", used, WORKERS_AI_FREE_NEURONS, resetAt, 86400)] });
}

/**
 * MiniMax (platform.minimax.io Token Plan FAQ; MiniMax's own CLI, github.com/MiniMax-AI/cli). A pay-as-you-go key
 * (`sk-api-...`) has a balance at `/account/query_balance`; any other key is a Token Plan key, whose 5-hour and weekly
 * windows per model are at `/v1/token_plan/remains`. MiniMax's CLI says the `*_usage_count` fields are remaining
 * counts in older answers and used counts in newer ones, so the `*_remaining_percent` they come with is trusted first;
 * with none, the count is read as remaining, as the CLI does. Times are milliseconds. The currency of the balance is
 * not named in the answer [Inference: USD on api.minimax.io, CNY on api.minimaxi.com].
 */
const minimax =
  (host: string, currency: string) =>
  async (upstream: Fetch, key: string): Promise<QuotaReport> => {
    const name = "MiniMax";
    const auth = { ...bearer(key), "content-type": "application/json" };
    const statusOf = (j: Json): QuotaReport | null => {
      const b = isObj(j.base_resp) ? j.base_resp : {};
      const code = num(b.status_code) ?? 0;
      if (code === 0) return null;
      const msg = typeof b.status_msg === "string" && b.status_msg ? b.status_msg.slice(0, 200) : `error ${code}`;
      return failed(code === 1004 ? 401 : 502, `${name}: ${msg}`);
    };
    if (key.startsWith("sk-api-")) {
      const j = await getJson(upstream, name, `https://${host}/account/query_balance`, auth);
      if (isReport(j)) return j;
      const bad = statusOf(j);
      if (bad) return bad;
      const left = num(j.available_amount);
      return left === null ? report({ message: `${name} answered no balance` }) : report({ plan: "Pay as you go", tier: "paid", windows: [balance(`Balance (${currency})`, left, currency)], limit_reached: left <= 0 });
    }
    const j = await getJson(upstream, name, `https://${host}/v1/token_plan/remains`, auth);
    if (isReport(j)) return j;
    const bad = statusOf(j);
    if (bad) return bad;
    const windows: QuotaWindow[] = [];
    for (const m of (Array.isArray(j.model_remains) ? j.model_remains : []).filter(isObj)) {
      const model = typeof m.model_name === "string" && m.model_name ? m.model_name : "model";
      for (const [label, prefix, start, end] of [
        ["5 hours", "current_interval", "start_time", "end_time"],
        ["Weekly", "current_weekly", "weekly_start_time", "weekly_end_time"],
      ] as const) {
        const total = num(m[`${prefix}_total_count`]);
        // 3: unlimited; a total of 0 is a window the plan does not have.
        if (total === null || total <= 0 || num(m[`${prefix}_status`]) === 3) continue;
        const pct = num(m[`${prefix}_remaining_percent`]);
        const countField = num(m[`${prefix}_usage_count`]) ?? 0;
        const left = pct !== null ? (total * clamp(pct)) / 100 : countField;
        const used = Math.max(0, Math.round(total - left));
        const s0 = seconds(m[start]);
        const e0 = seconds(m[end]);
        windows.push({ ...count(`${model} · ${label}`, used, total, e0, s0 !== null && e0 !== null && e0 > s0 ? e0 - s0 : null), ...(num(m[`${prefix}_status`]) === 2 ? { remaining_percent: 0 } : {}) });
      }
    }
    return report({ plan: "Token Plan", tier: "paid", windows, limit_reached: windows.some((w) => w.remaining_percent <= 0), message: windows.length ? null : `${name} answered no limited window for this key` });
  };

export const BALANCE_READERS: Record<string, (upstream: Fetch, key: string) => Promise<QuotaReport>> = {
  async elevenlabs(upstream, key) {
    const j = await getJson(upstream, "ElevenLabs", "https://api.elevenlabs.io/v1/user/subscription", { "xi-api-key": key });
    if (isReport(j)) return j;
    const used = num(j.character_count);
    const total = num(j.character_limit);
    const tier = typeof j.tier === "string" ? j.tier : null;
    const windows = used !== null && total !== null && total > 0 ? [count("characters", used, total, seconds(j.next_character_count_reset_unix), MONTH_S)] : [];
    return report({ plan: tier, tier: tier === null ? null : tier === "free" ? "free" : "paid", windows, limit_reached: windows.some((w) => w.remaining_percent <= 0) });
  },

  async deepgram(upstream, key) {
    const auth = { authorization: `Token ${key}` };
    const projects = await getJson(upstream, "Deepgram", "https://api.deepgram.com/v1/projects", auth);
    if (isReport(projects)) return projects;
    const first = Array.isArray(projects.projects) ? projects.projects.find(isObj) : undefined;
    const id = typeof first?.project_id === "string" ? first.project_id : null;
    if (!id || !/^[A-Za-z0-9-]{1,100}$/.test(id)) return report({ message: "Deepgram answered no project" });
    const b = await getJson(upstream, "Deepgram", `https://api.deepgram.com/v1/projects/${id}/balances`, auth);
    if (isReport(b)) return b;
    const windows = (Array.isArray(b.balances) ? b.balances : []).filter(isObj).flatMap((x) => {
      const amount = num(x.amount);
      const unit = typeof x.units === "string" && x.units ? x.units.toUpperCase() : "USD";
      return amount === null ? [] : [balance(`Balance (${unit})`, amount, unit)];
    });
    return report({ plan: typeof first?.name === "string" ? first.name : null, windows, message: windows.length ? null : "Deepgram answered no balance" });
  },

  "stability-ai": creditsAt("Stability AI", "https://api.stability.ai/v1/user/balance", bearer),
  "black-forest-labs": creditsAt("Black Forest Labs", "https://api.bfl.ai/v1/credits", (key) => ({ "x-key": key })),
  recraft: creditsAt("Recraft", "https://external.api.recraft.ai/v1/users/me", bearer),

  async runwayml(upstream, key) {
    const j = await getJson(upstream, "Runway", "https://api.dev.runwayml.com/v1/organization", { ...bearer(key), "x-runway-version": "2024-11-06" });
    if (isReport(j)) return j;
    const c = num(j.creditBalance);
    return c === null ? report({ message: "Runway answered no credit balance" }) : report({ windows: [balance("credits", c, "credits")], limit_reached: c <= 0 });
  },

  async huggingface(upstream, key) {
    const [me, credits] = await Promise.all([
      getJson(upstream, "Hugging Face", "https://huggingface.co/api/whoami-v2", bearer(key)),
      getJson(upstream, "Hugging Face", "https://huggingface.co/api/settings/billing/credits", bearer(key)),
    ]);
    if (isReport(me)) return me;
    const pro = me.isPro === true;
    const left = isReport(credits) ? null : num(credits.balanceUsd);
    return report({
      plan: pro ? "PRO" : "Free",
      tier: pro ? "paid" : "free",
      windows: left === null ? [] : [balance("Balance (USD)", left, "USD")],
      message: left === null ? "Hugging Face did not say the credits left for this key" : null,
    });
  },

  async "fish-audio"(upstream, key) {
    const j = await getJson(upstream, "Fish Audio", "https://api.fish.audio/wallet/self/api-credit", bearer(key));
    if (isReport(j)) return j;
    const c = num(j.available_credit) ?? num(j.credit);
    return c === null ? report({ message: "Fish Audio answered no credit" }) : report({ windows: [balance("credits", c, "credits")], limit_reached: j.has_credit === false || c <= 0 });
  },

  async siliconflow(upstream, key) {
    const j = await getJson(upstream, "SiliconFlow", "https://api.siliconflow.com/v1/user/info", bearer(key));
    if (isReport(j)) return j;
    const d = isObj(j.data) ? j.data : {};
    const total = num(d.totalBalance) ?? num(d.balance);
    // SiliconFlow's reference does not name the currency.
    return total === null ? report({ message: "SiliconFlow answered no balance" }) : report({ windows: [balance("Balance", total, "credits")], limit_reached: total <= 0 });
  },

  async venice(upstream, key) {
    const j = await getJson(upstream, "Venice", "https://api.venice.ai/api/v1/api_keys/rate_limits", bearer(key));
    if (isReport(j)) return j;
    const d = isObj(j.data) ? j.data : {};
    const tier = isObj(d.apiTier) && typeof d.apiTier.id === "string" ? d.apiTier.id : null;
    const b = isObj(d.balances) ? d.balances : {};
    const windows = Object.entries(b).flatMap(([cur, v]) => {
      const n = num(v);
      return n === null ? [] : [balance(`Balance (${cur.toUpperCase()})`, n, cur.toUpperCase())];
    });
    return report({ plan: tier, tier: tier === null ? null : isObj(d.apiTier) && d.apiTier.isCharged === true ? "paid" : "free", windows });
  },

  async synthetic(upstream, key) {
    const j = await getJson(upstream, "Synthetic", "https://api.synthetic.new/v2/quotas", bearer(key));
    if (isReport(j)) return j;
    const s = isObj(j.subscription) ? j.subscription : null;
    const limit = num(s?.limit);
    const used = num(s?.requests);
    const windows = limit !== null && used !== null && limit > 0 ? [count("Requests", used, limit, seconds(s?.renewsAt), null)] : [];
    return report({ plan: s ? "Subscription" : null, windows, limit_reached: windows.some((w) => w.remaining_percent <= 0), message: windows.length ? null : "Synthetic answered no subscription" });
  },

  "workers-ai": workersAi,
  minimax: minimax("api.minimax.io", "USD"),
  "minimax-cn": minimax("api.minimaxi.com", "CNY"),

  async "vercel-ai-gateway"(upstream, key) {
    const j = await getJson(upstream, "Vercel AI Gateway", "https://ai-gateway.vercel.sh/v1/credits", bearer(key));
    if (isReport(j)) return j;
    const left = num(j.balance);
    const used = num(j.total_used) ?? 0;
    return left === null ? report({ message: "Vercel AI Gateway answered no balance" }) : report({ windows: [balance("Balance (USD)", left, "USD", used)], limit_reached: left <= 0 });
  },
};

export const hasBalanceReader = (provider: string): boolean => Object.hasOwn(BALANCE_READERS, provider);
