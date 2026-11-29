import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAuth } from "../api";
import { resetLang, t } from "../i18n";
import { TelegramCard, looksLikeBotToken, type TelegramView } from "../pages/TelegramCard";

const json = (body: unknown, status = 200) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let calls: { method: string; url: string; body: unknown }[];
let routes: Record<string, (body?: unknown) => Response>;

const OFF: TelegramView = { configured: false, bot: null, chat: null, pairing: null, alerts: { limits: true, auth: true, provider_down: true, digest: true }, digest_at: "08:00", utc_offset: 0, lang: "en", ask: { enabled: false, model: null, image_model: null, stt_model: null }, system: "telegram" };
const PAIRING: TelegramView = { ...OFF, configured: true, bot: { username: "xdev_router_bot" }, pairing: { code: "K7M2QX9P", expires_at: 9_999_999_999 } };
const PAIRED: TelegramView = { ...OFF, configured: true, bot: { username: "xdev_router_bot" }, chat: { name: "Duy" } };

beforeEach(() => {
  localStorage.setItem("ai-router.lang", "en");
  resetLang();
  calls = [];
  routes = {};
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${String(input)}`];
    return route ? route(calls[calls.length - 1]!.body) : json({ error: "not_found" }, 404);
  });
});

afterEach(() => {
  cleanup();
  act(() => setAuth(null));
  vi.unstubAllGlobals();
});

describe("bot token shape", () => {
  it("is digits, a colon and a secret part", () => {
    expect(looksLikeBotToken("123456:ABCdef_ghi-JKL")).toBe(true);
    expect(looksLikeBotToken("  123456:ABCdef_ghi-JKL ")).toBe(true);
    for (const bad of ["", "abc", "123456", "123456:", "x:ABCdefghijkl", "123456:short"]) expect(looksLikeBotToken(bad), bad).toBe(false);
  });
});

describe("Telegram card", () => {
  it("connects a bot with its token, then shows how to pair a chat", async () => {
    routes["GET /admin/telegram"] = () => json(OFF);
    routes["PUT /admin/telegram"] = () => json(PAIRING);
    render(<TelegramCard />);
    const field = (await screen.findByLabelText(t("telegram.token"))) as HTMLInputElement;
    expect(field.type).toBe("password");
    // A wrong shape is caught before anything is sent.
    fireEvent.change(field, { target: { value: "not-a-token" } });
    fireEvent.click(screen.getByRole("button", { name: t("telegram.connect") }));
    expect(screen.getByText(t("telegram.tokenBad"))).toBeTruthy();
    expect(calls.some((c) => c.method === "PUT")).toBe(false);

    fireEvent.change(field, { target: { value: "123456:ABCdef_ghi-JKL" } });
    fireEvent.click(screen.getByRole("button", { name: t("telegram.connect") }));
    await screen.findByText("@xdev_router_bot");
    expect(calls.find((c) => c.method === "PUT")!.body).toMatchObject({ bot_token: "123456:ABCdef_ghi-JKL", lang: "en" });
    expect(typeof (calls.find((c) => c.method === "PUT")!.body as { utc_offset: unknown }).utc_offset).toBe("number");
    expect(screen.getByText("/start K7M2QX9P")).toBeTruthy();
    expect(screen.getByLabelText(t("telegram.pairCommand")).textContent).toContain("K7M2QX9P");
    const open = screen.getByRole("link", { name: t("telegram.openBot") });
    expect(open.getAttribute("href")).toBe("https://t.me/xdev_router_bot?start=K7M2QX9P");
    // No alert switches before a chat is paired.
    expect(screen.queryByRole("switch", { name: t("telegram.alert.limits") })).toBeNull();
  });

  it("says what Telegram answered when it refuses", async () => {
    routes["GET /admin/telegram"] = () => json(OFF);
    routes["PUT /admin/telegram"] = () => json({ error: "invalid_token", hint: "Telegram does not know this bot token" }, 400);
    render(<TelegramCard />);
    fireEvent.change(await screen.findByLabelText(t("telegram.token")), { target: { value: "123456:ABCdef_ghi-JKL" } });
    fireEvent.click(screen.getByRole("button", { name: t("telegram.connect") }));
    await screen.findByText(t("telegram.failed"));
  });

  it("a paired bot: alerts switch one by one, a test message, and disconnect after a confirmation", async () => {
    routes["GET /admin/telegram"] = () => json(PAIRED);
    routes["PUT /admin/telegram"] = (body) => json({ ...PAIRED, alerts: { ...PAIRED.alerts, ...(body as { alerts?: object }).alerts } });
    routes["POST /admin/telegram/test"] = () => json({ ok: true });
    routes["DELETE /admin/telegram"] = () => new Response(null, { status: 204 });
    render(<TelegramCard />);
    await screen.findByText(t("telegram.chatWith", { name: "Duy" }));
    const limits = screen.getByRole("switch", { name: t("telegram.alert.limits") }) as HTMLInputElement;
    expect(limits.checked).toBe(true);
    fireEvent.click(limits);
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ alerts: { limits: false } }));
    await waitFor(() => expect((screen.getByRole("switch", { name: t("telegram.alert.limits") }) as HTMLInputElement).checked).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: t("telegram.test") }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url === "/admin/telegram/test")).toBe(true));

    fireEvent.click(screen.getByRole("button", { name: t("telegram.disconnect") }));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click([...dialog.querySelectorAll("button")].find((b) => b.textContent === t("telegram.disconnect"))!);
    await screen.findByLabelText(t("telegram.token"));
    expect(calls.some((c) => c.method === "DELETE" && c.url === "/admin/telegram")).toBe(true);
  });

  it("chat with a model: off by default; on, it offers the system's models for chat, speech and images", async () => {
    let view: TelegramView = PAIRED;
    routes["GET /admin/telegram"] = () => json(view);
    routes["PUT /admin/telegram"] = (body) => {
      const ask = (body as { ask?: Partial<TelegramView["ask"]> }).ask ?? {};
      view = { ...view, ask: { ...view.ask, ...ask } };
      return json(view);
    };
    routes["GET /admin/chat/models?system=telegram"] = () => json({ object: "list", data: [{ id: "groq/openai/gpt-oss-20b" }, { id: "groq/whisper-large-v3-turbo" }] });
    render(<TelegramCard />);
    const sw = (await screen.findByRole("switch", { name: t("telegram.ask") })) as HTMLInputElement;
    expect(sw.checked).toBe(false);
    expect(screen.queryByRole("combobox", { name: t("telegram.ask.model") })).toBeNull();
    fireEvent.click(sw);
    await waitFor(() => expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ ask: { enabled: true } }));
    const box = (await screen.findByRole("combobox", { name: t("telegram.ask.model") })) as HTMLInputElement;
    expect(screen.getByRole("combobox", { name: t("telegram.ask.stt") })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: t("telegram.ask.image") })).toBeTruthy();
    await waitFor(() => expect(calls.some((c) => c.url === "/admin/chat/models?system=telegram")).toBe(true));
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: "gpt-oss" } });
    fireEvent.click(await screen.findByRole("option", { name: "groq/openai/gpt-oss-20b" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PUT").at(-1)!.body).toEqual({ ask: { model: "groq/openai/gpt-oss-20b" } }));
  });
});
