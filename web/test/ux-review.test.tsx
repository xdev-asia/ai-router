import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Icon } from "@xdev-asia/ui";
import { setAuth, type Connection } from "../api";
import { resetLang, t } from "../i18n";
import { ProviderModelsCard } from "../pages/ProviderModels";
import { ProviderDetail, Providers } from "../pages/Providers";
import { SignIn } from "../pages/SignIn";
import { Systems } from "../pages/Systems";
import { Combos } from "../pages/Combos";
import { ProxyPools } from "../pages/ProxyPools";
import { Pricing, formatPrice } from "../pages/Pricing";
import { CreditsDialog } from "../pages/Quota";
import { Logs } from "../pages/Logs";
import { RequestDetails } from "../pages/RequestDetails";
import { Usage } from "../pages/Usage";
import { CliTools } from "../pages/CliTools";
import { cliToolFromHash, pageFromHash, providerFromHash } from "../App";
import { hashParams, hashRoute, withHashParams } from "../url-state";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let calls: { method: string; url: string; body: unknown }[];
let routes: Record<string, (body?: unknown) => Response | Promise<Response>>;

beforeEach(() => {
  localStorage.setItem("ai-router.lang", "en");
  resetLang();
  window.location.hash = "";
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const url = String(input);
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${url.split("?")[0]}`];
    return route ? route(calls[calls.length - 1].body) : json({ error: "not_found" }, 404);
  });
});

afterEach(() => {
  cleanup();
  act(() => setAuth(null));
  vi.unstubAllGlobals();
});

/** The svg an IconButton draws for `name`. */
const iconSvg = (name: Parameters<typeof Icon>[0]["name"]) => renderToStaticMarkup(<Icon name={name} />);
const svgOf = (el: HTMLElement) => el.querySelector("svg")?.outerHTML ?? "";
/** The drawing of an icon, whatever its size. */
const drawing = (svg: string) => svg.replace(/^<svg[^>]*>/, "");
const hasIcon = (el: Element, name: Parameters<typeof Icon>[0]["name"]) => drawing(el.querySelector("svg")?.outerHTML ?? "") === drawing(iconSvg(name));

describe("sign-in", () => {
  it("lets a password manager fill the admin token", () => {
    render(<SignIn sso={false} />);
    expect(screen.getByLabelText(t("signin.token")).getAttribute("autocomplete")).toBe("current-password");
  });

  it("drops ?signin_error= from the address once it is shown", async () => {
    window.history.replaceState({}, "", "/?signin_error=expired&keep=1#/usage");
    render(<SignIn sso />);
    expect(screen.getByText(t("signin.error.expired"))).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe("?keep=1"));
    expect(window.location.hash).toBe("#/usage");
    // The message stays on screen after the address changed.
    expect(screen.getByText(t("signin.error.expired"))).toBeTruthy();
    window.history.replaceState({}, "", "/");
  });
});

describe("provider models", () => {
  const MODELS = {
    provider: "openai",
    alias: "oa",
    thinking: null,
    models: [
      { id: "gpt-x", name: "GPT X", custom: false, disabled: false },
      { id: "gpt-off", name: "GPT Off", custom: false, disabled: true },
      { id: "mine", name: "Mine", custom: true, disabled: false },
    ],
  };

  beforeEach(() => {
    routes["GET /admin/providers/openai/models"] = () => json(MODELS);
    routes["GET /admin/models/aliases"] = () => json({ aliases: { fast: "oa/gpt-x" } });
  });

  it("syncs a stale list when it opens, marks new models, and syncs again on the button", async () => {
    const now = Math.floor(Date.now() / 1000);
    let synced: number | null = now - 7 * 3600;
    routes["GET /admin/providers/openai/models"] = () =>
      json({ ...MODELS, models: [{ id: "gpt-7", name: "GPT 7", custom: false, disabled: false, synced: true, new: true }, ...MODELS.models], sync: { supported: true, synced_at: synced, error: null } });
    routes["POST /admin/providers/openai/models/sync"] = () => {
      synced = Math.floor(Date.now() / 1000);
      return json({ provider: "openai", count: 3, added: [], removed: [], synced_at: synced });
    };
    render(<ProviderModelsCard provider="openai" />);
    await waitFor(() => expect(calls.filter((c) => c.method === "POST" && c.url === "/admin/providers/openai/models/sync")).toHaveLength(1));
    expect(await screen.findByText(t("models.new"))).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: t("models.sync") }));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST" && c.url === "/admin/providers/openai/models/sync")).toHaveLength(2));
  });

  it("does not sync a fresh list on its own, and shows the last failure", async () => {
    routes["GET /admin/providers/openai/models"] = () => json({ ...MODELS, sync: { supported: true, synced_at: Math.floor(Date.now() / 1000) - 60, error: "openai answered 401" } });
    render(<ProviderModelsCard provider="openai" />);
    expect(await screen.findByText(t("models.syncError", { error: "openai answered 401" }))).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith("/models/sync"))).toBe(false);
  });

  it("says how many older catalog models the last sync hid", async () => {
    routes["GET /admin/providers/openai/models"] = () =>
      json({ ...MODELS, sync: { supported: true, synced_at: Math.floor(Date.now() / 1000) - 60, error: null, hidden: ["gpt-old", "gpt-older"] } });
    render(<ProviderModelsCard provider="openai" />);
    expect(await screen.findByText(t("models.hiddenStale", { n: "2" }), { exact: false })).toBeTruthy();
  });

  it("asks before removing a custom model, and names it", async () => {
    routes["DELETE /admin/models/custom"] = () => json({ ok: true });
    render(<ProviderModelsCard provider="openai" />);
    fireEvent.click(await screen.findByRole("button", { name: t("models.remove", { name: "oa/mine" }) }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(t("ux.models.removeTitle", { name: "oa/mine" }))).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: t("ux.models.removeConfirm") }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url.includes("/models/custom"))).toBe(true));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("keeps the remove dialog open with the error when the removal fails", async () => {
    routes["DELETE /admin/models/custom"] = () => json({ error: "boom" }, 500);
    render(<ProviderModelsCard provider="openai" />);
    fireEvent.click(await screen.findByRole("button", { name: t("models.remove", { name: "oa/mine" }) }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("ux.models.removeConfirm") }));
    expect(await within(dialog).findByText(t("error.generic"))).toBeTruthy();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("saves a renamed alias before deleting the old one", async () => {
    routes["PUT /admin/models/aliases"] = () => json({ ok: true });
    routes["DELETE /admin/models/aliases"] = () => json({ ok: true });
    render(<ProviderModelsCard provider="openai" />);
    await screen.findByText("GPT X · fast");
    fireEvent.click(screen.getByRole("button", { name: t("models.alias", { name: "oa/gpt-x" }) }));
    const field = await screen.findByLabelText(t("models.aliasField"));
    fireEvent.change(field, { target: { value: "quick" } });
    fireEvent.click(screen.getByRole("button", { name: t("common.save") }));
    await waitFor(() => expect(calls.filter((c) => c.url.startsWith("/admin/models/aliases") && c.method !== "GET")).toHaveLength(2));
    const writes = calls.filter((c) => c.url.startsWith("/admin/models/aliases") && c.method !== "GET").map((c) => c.method);
    expect(writes).toEqual(["PUT", "DELETE"]);
  });

  it("keeps the old alias when saving the new one fails", async () => {
    routes["PUT /admin/models/aliases"] = () => json({ error: "boom" }, 500);
    routes["DELETE /admin/models/aliases"] = () => json({ ok: true });
    render(<ProviderModelsCard provider="openai" />);
    await screen.findByText("GPT X · fast");
    fireEvent.click(screen.getByRole("button", { name: t("models.alias", { name: "oa/gpt-x" }) }));
    fireEvent.change(await screen.findByLabelText(t("models.aliasField")), { target: { value: "quick" } });
    fireEvent.click(screen.getByRole("button", { name: t("common.save") }));
    await screen.findByText(t("error.generic"));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("shows loading and load errors inside the card, under its title", async () => {
    routes["GET /admin/providers/openai/models"] = () => json({ error: "boom" }, 500);
    render(<ProviderModelsCard provider="openai" />);
    expect(screen.getByRole("heading", { name: t("models.title") })).toBeTruthy();
    const retry = await screen.findByRole("button", { name: t("common.retry") });
    expect(retry.closest(".x-card")).toBeTruthy();
    expect(screen.getByRole("heading", { name: t("models.title") })).toBeTruthy();
  });

  it("shows each model's last test result", async () => {
    const at = Math.floor(Date.now() / 1000) - 120;
    routes["GET /admin/providers/openai/models"] = () =>
      json({
        ...MODELS,
        models: [
          { ...MODELS.models[0], test: { ok: true, error: null, latency_ms: 812, tested_at: at } },
          { ...MODELS.models[1], test: null },
          { ...MODELS.models[2], test: { ok: false, error: "HTTP 404: gone", latency_ms: 90, tested_at: at } },
        ],
      });
    render(<ProviderModelsCard provider="openai" />);
    const ok = await screen.findByText(t("models.testOkBadge", { ms: "812" }));
    expect(ok.closest("[title]")?.getAttribute("title")).toBeTruthy();
    const failed = screen.getByText(t("models.testFailedBadge"));
    expect(failed.closest("[title]")?.getAttribute("title")).toContain("HTTP 404: gone");
  });

  it("tests every model that is on after a confirm, then offers to hide the ones that failed", async () => {
    routes["POST /admin/models/test"] = (body) =>
      (body as { model: string }).model === "oa/gpt-x"
        ? json({ ok: true, latency_ms: 300, tested_at: 1 })
        : json({ ok: false, error: "HTTP 404: gone", latency_ms: 50, tested_at: 1 });
    routes["POST /admin/models/disabled"] = () => json({ ok: true });
    render(<ProviderModelsCard provider="openai" />);
    fireEvent.click(await screen.findByRole("button", { name: t("models.testAll") }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(t("models.testAllBody", { n: "2" }))).toBeTruthy();
    expect(calls.some((c) => c.url === "/admin/models/test")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: t("models.testAllConfirm") }));

    await screen.findByText(t("models.testAllSome", { ok: "1", failed: "1" }));
    const tested = calls.filter((c) => c.method === "POST" && c.url === "/admin/models/test").map((c) => (c.body as { model: string }).model);
    expect(tested.sort()).toEqual(["oa/gpt-x", "oa/mine"]);
    expect(screen.getByText(t("models.testOkBadge", { ms: "300" }))).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: t("models.hideFailed") }));
    await waitFor(() => expect(calls.find((c) => c.url === "/admin/models/disabled")?.body).toEqual({ provider: "openai", ids: ["mine"] }));
  });

  it("says so in a toast when every model answered", async () => {
    routes["POST /admin/models/test"] = () => json({ ok: true, latency_ms: 300, tested_at: 1 });
    render(<ProviderModelsCard provider="openai" />);
    fireEvent.click(await screen.findByRole("button", { name: t("models.testAll") }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: t("models.testAllConfirm") }));
    await waitFor(() => expect(calls.filter((c) => c.url === "/admin/models/test")).toHaveLength(2));
    expect(screen.queryByRole("button", { name: t("models.hideFailed") })).toBeNull();
  });

  it("draws the action each model button does: eye-off hides, eye shows", async () => {
    render(<ProviderModelsCard provider="openai" />);
    const hide = await screen.findByRole("button", { name: t("models.hide", { name: "oa/gpt-x" }) });
    const show = screen.getByRole("button", { name: t("models.show", { name: "oa/gpt-off" }) });
    expect(svgOf(hide)).toBe(iconSvg("eye-off"));
    expect(svgOf(show)).toBe(iconSvg("eye"));
    // Same meaning as the card's own buttons.
    expect(svgOf(screen.getByRole("button", { name: t("models.activeAll") }))).toBe(iconSvg("eye"));
    expect(svgOf(screen.getByRole("button", { name: t("models.disableAll") }))).toBe(iconSvg("eye-off"));
  });
});

describe("systems", () => {
  const SYSTEM = { id: "chat", name: "Chat", monthly_token_cap: 1000, disabled: false, created_at: 1, allowed_models: null, rtk: false, caveman: null, ponytail: null };
  const USAGE = {
    month: "2026-11",
    rows: [{ system_id: "chat", provider: "anthropic", model: "m", requests: 3, input_tokens: 400, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }],
  };

  beforeEach(() => {
    routes["GET /admin/systems"] = () => json([SYSTEM]);
    routes["GET /admin/usage"] = () => json(USAGE);
  });

  const openMenu = async (item: string) => {
    fireEvent.click(await screen.findByRole("button", { name: `${t("systems.col.actions")}: chat` }));
    fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  };

  it("keeps the rotate dialog open with the error when rotating fails", async () => {
    routes["POST /admin/systems/chat/rotate"] = () => json({ error: "boom" }, 500);
    render(<Systems />);
    await openMenu(t("systems.rotate"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("systems.rotate") }));
    expect(await within(dialog).findByText(t("error.generic"))).toBeTruthy();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("keeps the disable dialog open with the error when disabling fails", async () => {
    routes["PATCH /admin/systems/chat"] = () => json({ error: "boom" }, 500);
    render(<Systems />);
    await openMenu(t("systems.disable"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("systems.disable") }));
    expect(await within(dialog).findByText(t("error.generic"))).toBeTruthy();
  });

  it("says the month's usage did not load instead of showing zero", async () => {
    routes["GET /admin/usage"] = () => json({ error: "boom" }, 500);
    render(<Systems />);
    expect(await screen.findByText(t("ux.systems.usageFailed"))).toBeTruthy();
    expect(screen.getByRole("button", { name: t("common.retry") })).toBeTruthy();
    const row = screen.getByText("Chat").closest("tr")!;
    expect(row.textContent).not.toContain("0 / 1,000");
    expect(row.textContent).toContain("—");
  });

  it("offers to add the first system from the empty table", async () => {
    routes["GET /admin/systems"] = () => json([]);
    render(<Systems />);
    const empty = (await screen.findByText(t("systems.empty"))).closest(".x-empty")!;
    expect(hasIcon(empty, "key")).toBe(true);
    fireEvent.click(within(empty as HTMLElement).getByRole("button", { name: t("systems.add") }));
    expect(await screen.findByRole("heading", { name: t("create.title") })).toBeTruthy();
  });

  it("says what is wrong with the name", async () => {
    render(<Systems />);
    fireEvent.click(await screen.findByRole("button", { name: t("systems.add") }));
    fireEvent.change(screen.getByLabelText(t("create.id")), { target: { value: "web" } });
    fireEvent.click(screen.getByRole("button", { name: t("create.submit") }));
    expect(await screen.findByText(t("ux.systems.nameBad"))).toBeTruthy();
  });

  it("saves a cap only once it changed (systems)", async () => {
    render(<Systems />);
    await openMenu(t("systems.editCap"));
    const save = screen.getByRole("button", { name: t("common.save") }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(t("create.cap")), { target: { value: "2000" } });
    expect(save.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText(t("create.cap")), { target: { value: " 1000 " } });
    expect(save.disabled).toBe(true);
  });
});

describe("providers", () => {
  const builtin = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    format: "openai",
    auth: ["api_key"],
    env_key: false,
    key_url: null,
    strategy: "fill-first",
    color: "#333333",
    mark: name.slice(0, 2),
    ...extra,
  });
  const conn = (id: string, provider: string, extra: Record<string, unknown> = {}) => ({
    id,
    provider,
    auth_type: "api_key",
    name: `Conn ${id}`,
    hint: "0042",
    disabled: false,
    cooldown_until: 0,
    priority: 1,
    last_error: null,
    proxy_pool: null,
    ...extra,
  });
  const GITHUB = builtin("github", "GitHub Copilot", { auth: ["oauth"] });
  const CODEX = builtin("codex", "OpenAI Codex", { format: "codex", auth: ["oauth"] });

  beforeEach(() => {
    routes["GET /admin/providers"] = () => json([builtin("openai", "OpenAI"), GITHUB, CODEX]);
    routes["GET /admin/connections"] = () => json([conn("c1", "openai"), conn("o1", "codex", { auth_type: "oauth", hint: null })]);
  });

  const openMenu = async (name: string, item: string) => {
    fireEvent.click(await screen.findByRole("button", { name: `${t("systems.col.actions")}: ${name}` }));
    fireEvent.click(await screen.findByRole("menuitem", { name: item }));
  };

  it("keeps the delete dialog open with the error when deleting a connection fails", async () => {
    routes["DELETE /admin/connections/c1"] = () => json({ error: "boom" }, 500);
    render(<ProviderDetail id="openai" />);
    await openMenu("Conn c1", t("providers.delete"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("providers.delete") }));
    expect(await within(dialog).findByText(t("error.generic"))).toBeTruthy();
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });

  it("says in plain words that a key failed its test, with what the provider answered under it", async () => {
    routes["POST /admin/connections/c1/test"] = () => json({ ok: false, status: 401, message: "Invalid API Key" });
    render(<ProviderDetail id="openai" />);
    await openMenu("Conn c1", t("providers.test"));
    const title = await screen.findByText(t("ux.providers.testFailed", { name: "Conn c1" }));
    const banner = title.closest(".banner")!;
    expect(banner.textContent).toContain(t("ux.providers.testAnswer", { answer: "401 Invalid API Key" }));
    // The headline is plain words: the code is in the line under it.
    expect(title.textContent).not.toContain("401");
  });

  it("names the add button of the add-connection dialog for what it does", async () => {
    render(<ProviderDetail id="openai" />);
    await screen.findByText("Conn c1");
    fireEvent.click(screen.getAllByRole("button", { name: t("providers.add") })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: t("providers.add") })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: t("common.save") })).toBeNull();
  });

  it("names the add button of the custom provider dialog for what it does", async () => {
    render(<Providers />);
    const heading = await screen.findByRole("heading", { name: t("providers.section.custom") });
    fireEvent.click(within(heading.closest("section")!).getAllByRole("button", { name: t("providers.custom.addOpenai") })[0]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: t("ux.providers.custom.create") })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: t("common.save") })).toBeNull();
  });

  it("names the search that matched nothing and offers to clear it", async () => {
    render(<Providers />);
    const search = (await screen.findByRole("searchbox", { name: t("providers.search") })) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "zzz" } });
    const empty = (await screen.findByText(t("ux.providers.noMatchQuery", { query: "zzz" }))).closest(".x-empty")!;
    fireEvent.click(within(empty as HTMLElement).getByRole("button", { name: t("ux.clearSearch") }));
    expect(search.value).toBe("");
  });

  it("saves custom headers only once they changed, with a plain headline when the gateway refuses", async () => {
    routes["GET /admin/providers/codex/headers"] = () => json({ headers: { "x-team": "core" } });
    routes["PUT /admin/providers/codex/headers"] = () => json({ error: "invalid_request", message: "header name x bad is not allowed" }, 400);
    render(<ProviderDetail id="codex" />);
    const name = (await screen.findByLabelText(t("providers.headerName"))) as HTMLInputElement;
    const save = screen.getByRole("button", { name: t("providers.headerSave") }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(name, { target: { value: "x bad" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    const title = await screen.findByText(t("ux.providers.headersFailed"));
    expect(title.closest(".banner")!.textContent).toContain("header name x bad is not allowed");
    fireEvent.change(name, { target: { value: "x-team" } });
    expect(save.disabled).toBe(true);
  });

  it("offers a new code when the device sign-in code expires", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    let starts = 0;
    routes["POST /admin/oauth/github/start"] = () =>
      json({ flow: "device", id: `dev-${++starts}`, user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", interval: 1, expires_in: starts === 1 ? 0 : 600 });
    routes["POST /admin/oauth/github/poll"] = () => json({ status: "pending", interval: 5 }, 202);
    routes["GET /admin/connections"] = () => json([]);
    render(<ProviderDetail id="github" />);
    fireEvent.click((await screen.findAllByRole("button", { name: t("providers.add") }))[0]);
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(t("providers.device.expired"), undefined, { timeout: 3000 })).toBeTruthy();
    const restart = within(dialog).getByRole("button", { name: t("ux.providers.device.restart") }) as HTMLButtonElement;
    expect(restart.disabled).toBe(false);
    fireEvent.click(restart);
    await waitFor(() => expect(starts).toBe(2));
    expect(await screen.findByText(t("providers.device.waiting"))).toBeTruthy();
    open.mockRestore();
  });
});

describe("combos", () => {
  const COMBOS = [
    { name: "fast", targets: ["groq/llama"], strategy: null },
    { name: "smart", targets: ["openai/gpt-x"], strategy: null },
  ];

  beforeEach(() => {
    routes["GET /admin/combos"] = () => json(COMBOS);
    routes["GET /admin/vision-adapter"] = () => json({ enabled: false, models: [], applies_to: [] });
    routes["GET /admin/audio-adapter"] = () => json({ enabled: false, models: [], applies_to: [] });
  });

  it("keeps the delete dialog open with the error when deleting fails", async () => {
    routes["DELETE /admin/combos/fast"] = () => json({ error: "boom" }, 500);
    render(<Combos />);
    fireEvent.click(await screen.findByRole("button", { name: t("combos.deleteOne", { name: "fast" }) }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("combos.delete") }));
    expect(await within(dialog).findByText(t("error.generic"))).toBeTruthy();
    expect(screen.getByRole("alertdialog")).toBe(dialog);
  });

  it("drops the row selection when the search changes", async () => {
    render(<Combos />);
    const row = (await screen.findByText("fast")).closest("tr") as HTMLElement;
    fireEvent.click(within(row).getByRole("checkbox"));
    expect(screen.getByRole("button", { name: t("combos.deleteSelected", { n: "1" }) })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(t("combos.searchLabel")), { target: { value: "sm" } });
    expect(screen.queryByRole("button", { name: t("combos.deleteSelected", { n: "1" }) })).toBeNull();
  });

  it("makes the add button of the empty state a secondary one", async () => {
    routes["GET /admin/combos"] = () => json([]);
    const { container } = render(<Combos />);
    await screen.findByText(t("combos.empty"));
    const add = within(container.querySelector(".x-empty") as HTMLElement).getByRole("button", { name: t("combos.add") });
    expect(add.className).toContain("btn-secondary");
  });
});

describe("proxy pools", () => {
  const POOL = { id: "p1", name: "Tokyo", relays: ["https://relay-1.example.com"], hint: "abcd", last_check: null, checked_at: null, connections: 0, created_at: 1, updated_at: 1 };

  beforeEach(() => {
    routes["GET /admin/proxy-pools"] = () => json([POOL]);
  });

  it("keeps the delete dialog open with the error when deleting fails", async () => {
    routes["DELETE /admin/proxy-pools/p1"] = () => json({ error: "boom" }, 500);
    render(<ProxyPools />);
    fireEvent.click(await screen.findByRole("button", { name: t("pools.deleteName", { name: "Tokyo" }) }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("pools.delete") }));
    expect(await within(dialog).findByText(t("error.generic"))).toBeTruthy();
    expect(screen.getByRole("alertdialog")).toBe(dialog);
  });

  it("says in plain words that the pool was not saved, with the gateway's reason under it", async () => {
    routes["PATCH /admin/proxy-pools/p1"] = () => json({ error: "bad_request", message: "relay must use https" }, 400);
    render(<ProxyPools />);
    fireEvent.click(await screen.findByRole("button", { name: t("pools.editName", { name: "Tokyo" }) }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText(t("pools.name")), { target: { value: "Osaka" } });
    fireEvent.click(within(dialog).getByRole("button", { name: t("common.save") }));
    const alert = await within(dialog).findByRole("alert");
    expect(within(alert).getByText(t("ux.pools.saveFailed"))).toBeTruthy();
    expect(alert.textContent).toContain("relay must use https");
  });
});

describe("pricing", () => {
  const ROW = { target: "openai/gpt-x", input: 1234.5, output: 10, cache_read: 0, cache_write: 0, custom: true, default: null };

  it("writes prices the way the owner's language writes numbers", async () => {
    expect(formatPrice(1234.5, "en")).toBe("$1,234.5");
    expect(formatPrice(1.25, "vi")).toMatch(/^1,25\s*US\$$/);
    localStorage.setItem("ai-router.lang", "vi");
    resetLang();
    routes["GET /admin/pricing"] = () => json([ROW]);
    render(<Pricing />);
    const table = await screen.findByRole("table", { name: t("pricing.caption") });
    expect(within(table).getByText(/^1\.234,5\s*US\$$/)).toBeTruthy();
  });

  it("names the add button of the add dialog for what it does", async () => {
    routes["GET /admin/pricing"] = () => json([ROW]);
    render(<Pricing />);
    fireEvent.click(await screen.findByRole("button", { name: t("pricing.add") }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: t("pricing.add") })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: t("common.save") })).toBeNull();
  });

  it("tells an empty price list apart from a search that matched nothing", async () => {
    routes["GET /admin/pricing"] = () => json([]);
    const first = render(<Pricing />);
    expect(await screen.findByText(t("ux.pricing.empty"))).toBeTruthy();
    expect(screen.queryByText(t("pricing.noMatch"))).toBeNull();
    const add = within(first.container.querySelector(".x-empty") as HTMLElement).getByRole("button", { name: t("pricing.add") });
    fireEvent.click(add);
    expect(screen.getByRole("dialog")).toBeTruthy();
    first.unmount();

    routes["GET /admin/pricing"] = () => json([ROW]);
    render(<Pricing />);
    await screen.findByRole("table", { name: t("pricing.caption") });
    fireEvent.change(screen.getByLabelText(t("pricing.searchLabel")), { target: { value: "zzz" } });
    expect(screen.getByText(t("pricing.noMatch"))).toBeTruthy();
    expect(screen.queryByText(t("ux.pricing.empty"))).toBeNull();
  });
});

describe("quota reset credits", () => {
  const conn = { id: "o1", name: "Mine", provider: "codex" } as Connection;
  const PATH = "/admin/quota/o1/reset-credits";
  const credits = () => json({ available_count: 1, credits: [{ status: "available", granted_at: 1_900_000_000, expires_at: 1_900_100_000 }, { status: "redeemed", granted_at: 1_800_000_000, expires_at: null }] });

  it("says in plain words that the credits did not load, with the gateway's reason under it", async () => {
    routes[`GET ${PATH}`] = () => json({ error: "upstream_error", message: "chatgpt answered 403" }, 502);
    render(<CreditsDialog conn={conn} lang="en" onClose={() => {}} onReset={() => {}} />);
    const title = await screen.findByText(t("ux.quota.credits.loadFailed"));
    expect(title.closest(".banner")!.textContent).toContain("chatgpt answered 403");
  });

  it("says in plain words that the reset failed, and keeps the no-credit case short", async () => {
    let status = 502;
    routes[`GET ${PATH}`] = credits;
    routes["POST /admin/quota/o1/reset-credit"] = () => json({ error: "upstream_error", message: "chatgpt answered 500" }, status);
    render(<CreditsDialog conn={conn} lang="en" onClose={() => {}} onReset={() => {}} />);
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("table");
    fireEvent.click(within(dialog).getByRole("button", { name: t("quota.credits.reset") }));
    const title = await within(dialog).findByText(t("ux.quota.credits.resetFailed"));
    expect(title.closest(".banner")!.textContent).toContain("chatgpt answered 500");
    status = 409;
    fireEvent.click(within(dialog).getByRole("button", { name: t("quota.credits.reset") }));
    expect(await within(dialog).findByText(t("quota.credits.none"))).toBeTruthy();
    expect(within(dialog).queryByText(t("ux.quota.credits.resetFailed"))).toBeNull();
  });

  it("names each credit's status in the owner's language", async () => {
    routes[`GET ${PATH}`] = credits;
    render(<CreditsDialog conn={conn} lang="en" onClose={() => {}} onReset={() => {}} />);
    const table = await screen.findByRole("table");
    expect(within(table).getByText(t("ux.quota.credit.available"))).toBeTruthy();
    expect(within(table).getByText(t("ux.quota.credit.other", { status: "redeemed" }))).toBeTruthy();
  });
});

describe("logs and request details", () => {
  const LINE = { id: 1, at: Date.UTC(2026, 10, 13, 9, 30), level: "info", method: "POST", path: "/v1/messages", status: 200, model: "m", system_id: "s", message: null, took_ms: 5 };
  const DETAIL = { id: 7, at: Date.UTC(2026, 10, 13, 9, 30), system_id: "s", model: "m", path: "/v1/messages", status: 200, took_ms: 5, ttft_ms: 1, input_tokens: 1, output_tokens: 1, cached_tokens: 0, request: "{}", response: "ok", thinking: "" };

  it("says in plain words that the log was not cleared, with the status under it", async () => {
    routes["GET /admin/logs"] = () => json({ logs: [LINE], kept: { rows: 500, minutes: 15 } });
    routes["DELETE /admin/logs"] = () => json({ error: "boom" }, 503);
    render(<Logs />);
    await screen.findByText("POST /v1/messages");
    fireEvent.click(screen.getByRole("button", { name: t("logs.clear") }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("logs.clear") }));
    const title = await within(dialog).findByText(t("ux.logs.clearFailed"));
    expect(title.closest(".banner")!.textContent).toContain(t("ux.httpStatus", { status: "503" }));
  });

  it("keeps the clear dialog open with a plain error when clearing request details fails", async () => {
    routes["GET /admin/observability"] = () => json({ enabled: true });
    routes["GET /admin/request-details"] = () => json({ details: [DETAIL], kept: 200 });
    routes["DELETE /admin/request-details"] = () => json({ error: "boom" }, 500);
    render(<RequestDetails />);
    await screen.findByRole("table", { name: t("details.caption") });
    fireEvent.click(screen.getByRole("button", { name: t("details.clear") }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t("details.clear") }));
    const title = await within(dialog).findByText(t("ux.details.clearFailed"));
    expect(title.closest(".banner")!.textContent).toContain(t("ux.httpStatus", { status: "500" }));
  });

  it("says in plain words that recording did not switch", async () => {
    routes["GET /admin/observability"] = () => json({ enabled: false });
    routes["GET /admin/request-details"] = () => json({ details: [], kept: 200 });
    routes["PUT /admin/observability"] = () => json({ error: "boom" }, 500);
    render(<RequestDetails />);
    fireEvent.click(await screen.findByRole("switch", { name: t("details.record") }));
    const title = await screen.findByText(t("ux.details.toggleFailed"));
    expect(title.closest(".banner")!.textContent).toContain(t("ux.httpStatus", { status: "500" }));
  });
});

describe("usage overview load failure", () => {
  const CHART = { period: "24h", step: 3600, buckets: [{ t: 1_790_000_000, requests: 3, tokens: 450, cost: 0.5 }] };
  const SUMMARY = {
    period: "24h",
    from: 1_790_000_000,
    totals: { requests: 4, input_tokens: 500, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cost: 1.5, unpriced_requests: 0 },
    by_provider: [],
    by_model: [],
    by_connection: [],
    by_system: [],
    recent: [],
  };

  it("shows an error with a retry instead of zero totals and empty charts, and draws them once the retry loads", async () => {
    let fail = true;
    routes["GET /admin/usage/summary"] = () => (fail ? json({ error: "internal" }, 500) : json(SUMMARY));
    routes["GET /admin/usage/chart"] = () => json(CHART);
    routes["GET /admin/providers"] = () => json([]);
    routes["GET /admin/systems"] = () => json([]);
    routes["GET /admin/connections"] = () => json([]);
    render(<Usage />);
    const banner = (await screen.findByText(t("error.load"))).closest(".banner") as HTMLElement;
    expect(screen.queryByText(t("usage.successRate"))).toBeNull();
    expect(screen.queryByText(t("usage.byProvider"))).toBeNull();
    expect(screen.queryByText(t("usage.noRequests"))).toBeNull();
    fail = false;
    fireEvent.click(within(banner).getByRole("button", { name: t("common.retry") }));
    await screen.findByText(t("usage.successRate"));
    expect(screen.queryByText(t("error.load"))).toBeNull();
  });
});

describe("page state in the address", () => {
  it("splits a hash route from its query, and leaves defaults and empty values out", () => {
    expect(hashRoute("#/logs?level=error")).toBe("#/logs");
    expect(hashRoute("#/logs")).toBe("#/logs");
    expect(hashParams("#/logs?level=error&q=a%20b").get("q")).toBe("a b");
    expect(withHashParams("#/logs", "#/logs?level=error", { level: "all", q: "boom" }, { level: "all", q: "" })).toBe("#/logs?q=boom");
    expect(withHashParams("#/usage", "", { tab: "details" }, { tab: "overview" })).toBe("#/usage?tab=details");
    expect(withHashParams("#/usage", "#/usage?tab=details", { tab: "overview" }, { tab: "overview" })).toBe("#/usage");
  });

  it("routes a page whose hash carries a query", () => {
    expect(pageFromHash("#/usage?tab=details")).toBe("usage");
    expect(pageFromHash("#/logs?level=error&q=x")).toBe("logs");
    expect(providerFromHash("#/providers/openai?x=1")).toBe("openai");
    expect(cliToolFromHash("#/cli-tools/codex?x=1")).toBe("codex");
  });

  it("keeps the usage tab and period in the address", async () => {
    window.location.hash = "#/usage?period=7d";
    routes["GET /admin/usage/summary"] = () => json({ error: "internal" }, 500);
    routes["GET /admin/usage/chart"] = () => json({ period: "7d", step: 86400, buckets: [] });
    routes["GET /admin/providers"] = () => json([]);
    render(<Usage />);
    await waitFor(() => expect(calls.some((c) => c.url === "/admin/usage/summary?period=7d")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: t("usage.period.30d") }));
    expect(window.location.hash).toBe("#/usage?period=30d");
    fireEvent.click(screen.getByRole("tab", { name: t("usage.tab.details") }));
    expect(hashParams(window.location.hash).get("tab")).toBe("details");
  });

  it("keeps the logs view, level and search in the address", async () => {
    window.location.hash = "#/logs?level=error&q=boom";
    routes["GET /admin/logs"] = () => json({ logs: [], kept: { rows: 500, minutes: 15 } });
    routes["GET /admin/observability"] = () => json({ enabled: false });
    routes["GET /admin/request-details"] = () => json({ details: [], kept: 200 });
    render(<Logs />);
    await waitFor(() => expect(calls.some((c) => c.url === "/admin/logs?level=error&q=boom")).toBe(true));
    expect((screen.getByRole("searchbox", { name: t("logs.filter") }) as HTMLInputElement).value).toBe("boom");
    fireEvent.click(screen.getByRole("button", { name: t("logs.level.warn") }));
    expect(hashParams(window.location.hash).get("level")).toBe("warn");
    fireEvent.click(screen.getByRole("tab", { name: t("logs.tab.details") }));
    expect(hashParams(window.location.hash).get("view")).toBe("details");
  });

  it("keeps the combos search in the address", async () => {
    window.location.hash = "#/combos?q=fast";
    routes["GET /admin/combos"] = () => json([]);
    routes["GET /admin/models"] = () => json({ data: [] });
    render(<Combos />);
    const box = (await screen.findByRole("searchbox", { name: t("combos.searchLabel") })) as HTMLInputElement;
    expect(box.value).toBe("fast");
    fireEvent.change(box, { target: { value: "cheap" } });
    expect(window.location.hash).toBe("#/combos?q=cheap");
  });

  it("keeps the pricing search and provider in the address", async () => {
    window.location.hash = "#/pricing?q=mini";
    routes["GET /admin/pricing"] = () => json([{ target: "openai/gpt-5-mini", input: 1, output: 2, cache_read: 0, cache_write: 0, custom: true, default: null }]);
    routes["GET /admin/providers"] = () => json([]);
    render(<Pricing />);
    const box = (await screen.findByRole("searchbox", { name: t("pricing.searchLabel") })) as HTMLInputElement;
    expect(box.value).toBe("mini");
    fireEvent.change(box, { target: { value: "" } });
    expect(window.location.hash).toBe("#/pricing");
  });

  it("keeps the CLI tools search in the address", () => {
    window.location.hash = "#/cli-tools?q=cla";
    render(<CliTools tool={null} />);
    const box = screen.getByRole("searchbox", { name: t("cli.find") }) as HTMLInputElement;
    expect(box.value).toBe("cla");
    fireEvent.change(box, { target: { value: "co" } });
    expect(window.location.hash).toBe("#/cli-tools?q=co");
  });
});
