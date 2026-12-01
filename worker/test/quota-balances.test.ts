import { beforeEach, describe, expect, it } from "vitest";
import { ADMIN_TOKEN, call, fakeUpstream, reset, type FakeUpstream } from "./helpers";

// Every key below is a fake value made up for these tests.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const admin = (up: FakeUpstream, method: string, path: string, body?: unknown) =>
  call(up, `/admin${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const none = fakeUpstream(() => json({}));
async function add(provider: string, key: string, media = false): Promise<string> {
  const r = await admin(none, "POST", media ? "/media/connections" : "/connections", { provider, name: "main", api_key: key });
  expect(r.res.status, r.text).toBe(201);
  return (JSON.parse(r.text) as { id: string }).id;
}
const quota = async (up: FakeUpstream, id: string) => JSON.parse((await admin(up, "GET", `/quota/${id}`)).text) as Record<string, unknown> & { windows: Record<string, unknown>[] };

beforeEach(reset);

describe("balances read from the provider's own API", () => {
  it("ElevenLabs: characters used of the plan's limit, with the reset, by xi-api-key", async () => {
    const id = await add("elevenlabs", "el-fake-key-0001-abcd", true);
    const up = fakeUpstream(() => json({ tier: "creator", character_count: 25000, character_limit: 100000, next_character_count_reset_unix: 1_900_000_000 }));
    const q = await quota(up, id);
    expect(up.calls[0]!.url).toBe("https://api.elevenlabs.io/v1/user/subscription");
    expect(up.calls[0]!.headers.get("xi-api-key")).toBe("el-fake-key-0001-abcd");
    expect(q).toMatchObject({ plan: "creator", tier: "paid", error: null });
    expect(q.windows).toEqual([{ name: "characters", kind: "count", used: 25000, total: 100000, remaining_percent: 75, reset_at: 1_900_000_000, period_seconds: 2592000 }]);
  });

  it("Deepgram: the first project's balances, with Token auth", async () => {
    const id = await add("deepgram", "dg-fake-key-0001-abcd", true);
    const up = fakeUpstream((req) =>
      req.url.endsWith("/v1/projects") ? json({ projects: [{ project_id: "p-123", name: "Main" }] }) : json({ balances: [{ balance_id: "b1", amount: 187.5, units: "usd" }] }),
    );
    const q = await quota(up, id);
    expect(up.calls.map((c) => c.url)).toEqual(["https://api.deepgram.com/v1/projects", "https://api.deepgram.com/v1/projects/p-123/balances"]);
    expect(up.calls[0]!.headers.get("authorization")).toBe("Token dg-fake-key-0001-abcd");
    expect(q).toMatchObject({ plan: "Main", windows: [{ name: "Balance (USD)", kind: "balance", total: 187.5, currency: "USD" }] });
  });

  it("credits: Stability AI, Black Forest Labs (x-key), Recraft, Runway (with its version header)", async () => {
    const cases: [string, string, string, unknown, Record<string, string>][] = [
      ["stability-ai", "sk-fake-stab-0001", "https://api.stability.ai/v1/user/balance", { credits: 42.5 }, { authorization: "Bearer sk-fake-stab-0001" }],
      ["black-forest-labs", "bfl-fake-key-0001", "https://api.bfl.ai/v1/credits", { credits: 10 }, { "x-key": "bfl-fake-key-0001" }],
      ["recraft", "rc-fake-key-0001", "https://external.api.recraft.ai/v1/users/me", { credits: 300, email: "x@example.com" }, { authorization: "Bearer rc-fake-key-0001" }],
      ["runwayml", "rw-fake-key-0001", "https://api.dev.runwayml.com/v1/organization", { creditBalance: 0 }, { "x-runway-version": "2024-11-06" }],
    ];
    for (const [provider, key, url, body, headers] of cases) {
      const id = await add(provider, key, true);
      const up = fakeUpstream(() => json(body));
      const q = await quota(up, id);
      expect(up.calls[0]!.url).toBe(url);
      for (const [h, v] of Object.entries(headers)) expect(up.calls[0]!.headers.get(h)).toBe(v);
      const credits = (body as { credits?: number; creditBalance?: number }).credits ?? (body as { creditBalance: number }).creditBalance;
      expect(q.windows).toEqual([{ name: "credits", kind: "balance", used: 0, total: credits, remaining_percent: credits > 0 ? 100 : 0, reset_at: null, period_seconds: null, currency: "credits" }]);
      expect(q.limit_reached).toBe(credits <= 0);
      expect(JSON.stringify(q)).not.toContain("x@example.com");
    }
  });

  it("Hugging Face: PRO or free from whoami, the USD credits left", async () => {
    const id = await add("huggingface", "hf_fake_key_0001_abcd", true);
    const up = fakeUpstream((req) => (req.url.endsWith("/whoami-v2") ? json({ isPro: true, orgs: [] }) : json({ balanceUsd: 1.75, billingMode: "prepaid" })));
    expect(await quota(up, id)).toMatchObject({ plan: "PRO", tier: "paid", windows: [{ name: "Balance (USD)", total: 1.75, currency: "USD" }] });
  });

  it("chat providers: SiliconFlow, Venice, Synthetic, Vercel AI Gateway", async () => {
    const sf = await add("siliconflow", "sk-fake-sf-0001-abcd");
    let up = fakeUpstream(() => json({ data: { balance: "1.20", chargeBalance: "3.00", totalBalance: "4.20", status: "normal" } }));
    expect((await quota(up, sf)).windows).toEqual([expect.objectContaining({ name: "Balance", total: 4.2, kind: "balance" })]);
    expect(up.calls[0]!.url).toBe("https://api.siliconflow.com/v1/user/info");

    const ve = await add("venice", "ve-fake-key-0001-abcd");
    up = fakeUpstream(() => json({ data: { apiTier: { id: "paid", isCharged: true }, balances: { USD: 12.3, DIEM: 4 }, rateLimits: [] } }));
    expect(await quota(up, ve)).toMatchObject({ plan: "paid", tier: "paid", windows: [{ name: "Balance (USD)", total: 12.3 }, { name: "Balance (DIEM)", total: 4 }] });

    const sy = await add("synthetic", "syn-fake-key-0001-abcd");
    up = fakeUpstream(() => json({ subscription: { limit: 135, requests: 27, renewsAt: "2026-12-01T00:00:00Z" } }));
    expect((await quota(up, sy)).windows).toEqual([{ name: "Requests", kind: "count", used: 27, total: 135, remaining_percent: 80, reset_at: Date.parse("2026-12-01T00:00:00Z") / 1000, period_seconds: null }]);
    expect(up.calls[0]!.url).toBe("https://api.synthetic.new/v2/quotas");

    const vg = await add("vercel-ai-gateway", "vck-fake-key-0001-abcd");
    up = fakeUpstream(() => json({ balance: 8.5, total_used: 1.5, token_pass: null }));
    expect((await quota(up, vg)).windows).toEqual([{ name: "Balance (USD)", kind: "balance", used: 1.5, total: 8.5, remaining_percent: 100, reset_at: null, period_seconds: null, currency: "USD" }]);
  });

  it("a refused key is said without the provider's body; these providers come right after the ones with a quota API", async () => {
    const id = await add("stability-ai", "sk-fake-stab-0002", true);
    const up = fakeUpstream(() => json({ message: "bad key sk-fake-stab-0002" }, 401));
    const q = await quota(up, id);
    expect(q.error).toMatchObject({ status: 401 });
    expect(JSON.stringify(q)).not.toContain("sk-fake-stab-0002");
    await add("openai", "sk-test-no-quota-api-0001");
    const list = JSON.parse((await admin(none, "GET", "/quota")).text) as { providers: string[] };
    expect(list.providers.slice(-2)).toEqual(["stability-ai", "openai"]);
  });

  it("Workers AI: today's neurons from GraphQL Analytics with the account id and token of the key", async () => {
    const account = "0123456789abcdef0123456789abcdef";
    const id = await add("workers-ai", `${account}:cf-fake-token-0001-abcd`, true);
    const up = fakeUpstream(() =>
      json({ data: { viewer: { accounts: [{ aiInferenceAdaptiveGroups: [{ count: 3, sum: { totalNeurons: 2500.4 } }, { count: 1, sum: { totalNeurons: 499.6 } }] }] } }, errors: null }),
    );
    const q = await quota(up, id);
    const req = up.calls[0]!;
    expect(req.url).toBe("https://api.cloudflare.com/client/v4/graphql");
    expect(req.headers.get("authorization")).toBe("Bearer cf-fake-token-0001-abcd");
    const body = JSON.parse(up.bodies[0]!) as { query: string; variables: { accountTag: string; since: string } };
    expect(body.query).toContain("aiInferenceAdaptiveGroups");
    expect(body.variables.accountTag).toBe(account);
    expect(body.variables.since).toMatch(/T00:00:00\.000Z$/);
    const midnight = Math.floor(Date.parse(body.variables.since) / 1000) + 86400;
    expect(q.windows).toEqual([{ name: "neurons", kind: "count", used: 3000, total: 10000, remaining_percent: 70, reset_at: midnight, period_seconds: 86400 }]);
  });

  it("Workers AI: a token without Account Analytics Read is said plainly, from a 403 or a GraphQL error", async () => {
    const id = await add("workers-ai", "0123456789abcdef0123456789abcdef:cf-fake-token-0002-efgh", true);
    let q = await quota(fakeUpstream(() => json({ errors: [{ message: "not authorized for that account" }] }, 403)), id);
    expect(q.error).toMatchObject({ status: 403, message: expect.stringContaining("Account Analytics Read") });
    q = await quota(fakeUpstream(() => json({ data: null, errors: [{ message: "not authorized for that account" }] })), id);
    expect(q.error).toMatchObject({ status: 403 });
    q = await quota(fakeUpstream(() => json({ data: null, errors: [{ message: "unknown field totalNeurons" }] })), id);
    expect(q.error).toMatchObject({ status: 502, message: "Cloudflare analytics: unknown field totalNeurons" });
    expect(JSON.stringify(q)).not.toContain("cf-fake-token");
  });

  it("MiniMax Token Plan: 5-hour and weekly windows per model, the percent trusted over the ambiguous count", async () => {
    const id = await add("minimax", "mm-fake-plan-key-0001-abcd");
    const up = fakeUpstream(() =>
      json({
        base_resp: { status_code: 0, status_msg: "success" },
        model_remains: [
          {
            model_name: "MiniMax-M*",
            start_time: 1776355200000,
            end_time: 1776373200000,
            current_interval_total_count: 1500,
            current_interval_usage_count: 228,
            current_interval_remaining_percent: 80,
            current_weekly_total_count: 0,
            current_weekly_usage_count: 0,
            weekly_start_time: 1776009600000,
            weekly_end_time: 1776614400000,
          },
          // No percent: the count is read as what is left (MiniMax's CLI does the same).
          { model_name: "speech-2.8-hd", start_time: 1776297600000, end_time: 1776384000000, current_interval_total_count: 100, current_interval_usage_count: 75 },
          // Unlimited: no row.
          { model_name: "image-01", current_interval_total_count: 0, current_interval_status: 3 },
        ],
      }),
    );
    const q = await quota(up, id);
    expect(up.calls[0]!.url).toBe("https://api.minimax.io/v1/token_plan/remains");
    expect(up.calls[0]!.headers.get("authorization")).toBe("Bearer mm-fake-plan-key-0001-abcd");
    expect(q).toMatchObject({ plan: "Token Plan", limit_reached: false });
    expect(q.windows).toEqual([
      { name: "MiniMax-M* · 5 hours", kind: "count", used: 300, total: 1500, remaining_percent: 80, reset_at: 1776373200, period_seconds: 18000 },
      { name: "speech-2.8-hd · 5 hours", kind: "count", used: 25, total: 100, remaining_percent: 75, reset_at: 1776384000, period_seconds: 86400 },
    ]);
  });

  it("MiniMax: a pay-as-you-go key reads its balance (CNY on the China host); a status code is an error", async () => {
    const id = await add("minimax-cn", "sk-api-fake-key-0001-abcd");
    let up = fakeUpstream(() => json({ available_amount: "98.00", cash_balance: "0.00", voucher_balance: "98.00", base_resp: { status_code: 0, status_msg: "success" } }));
    let q = await quota(up, id);
    expect(up.calls[0]!.url).toBe("https://api.minimaxi.com/account/query_balance");
    expect(q).toMatchObject({ plan: "Pay as you go", windows: [{ name: "Balance (CNY)", kind: "balance", total: 98, currency: "CNY" }] });
    up = fakeUpstream(() => json({ base_resp: { status_code: 1004, status_msg: "login fail" } }));
    q = await quota(up, id);
    expect(q.error).toEqual({ status: 401, message: "MiniMax: login fail" });
  });
});
