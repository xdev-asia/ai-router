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
});
