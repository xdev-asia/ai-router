import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAuth } from "../api";
import { resetLang, t } from "../i18n";
import type { MediaApiProvider } from "../pages/Media";
import { Providers } from "../pages/Providers";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let routes: Record<string, () => Response>;

const chat = (id: string, name: string) => ({ id, name, format: "openai", auth: ["api_key"], env_key: false, key_url: null, strategy: "fill-first", color: "#000000", mark: name.slice(0, 2) });
const media = (p: Partial<MediaApiProvider> & Pick<MediaApiProvider, "id" | "name" | "kinds">): MediaApiProvider => ({
  color: "#123456",
  mark: p.name.slice(0, 2),
  alias: null,
  key_url: `https://${p.id}.example/keys`,
  key_format: "plain",
  models: {},
  connections: 0,
  env_key: false,
  configured: false,
  ...p,
});

beforeEach(() => {
  localStorage.setItem("ai-router.lang", "en");
  resetLang();
  window.location.hash = "";
  routes = {
    "GET /admin/providers": () => json([chat("openai", "OpenAI"), chat("nvidia", "NVIDIA NIM")]),
    "GET /admin/connections": () =>
      json([{ id: "c1", provider: "elevenlabs", auth_type: "api_key", name: "main", hint: "abcd", disabled: false, cooldown_until: 0, priority: 1 }]),
    "GET /admin/media": () =>
      json({
        kinds: [],
        providers: [],
        media_providers: [
          media({ id: "elevenlabs", name: "ElevenLabs", kinds: ["speech", "transcription"], connections: 1, configured: true }),
          media({ id: "voyage-ai", name: "Voyage AI", kinds: ["embeddings"] }),
          // Also a chat provider: listed once, in its chat section.
          media({ id: "nvidia", name: "NVIDIA NIM", kinds: ["images"] }),
        ],
      }),
  };
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const route = routes[`${init.method ?? "GET"} ${String(input).split("?")[0]}`];
    return route ? route() : json({ error: "not_found" }, 404);
  });
});

afterEach(() => {
  cleanup();
  act(() => setAuth(null));
  vi.unstubAllGlobals();
});

describe("media providers on the Providers page", () => {
  it("lists the media-only providers in their own section, linking to the Media page, with their kinds and key state", async () => {
    render(<Providers />);
    const section = (await screen.findByRole("heading", { name: t("providers.section.media") })).closest("section")!;
    const el = within(section).getByRole("link", { name: /ElevenLabs/ });
    expect(el.getAttribute("href")).toBe("#/media/speech");
    expect(within(section).getByText(t("media.connected", { n: "1" }))).toBeTruthy();
    expect(within(section).getByText(`${t("media.tab.speech")}, ${t("media.tab.transcription")}`)).toBeTruthy();
    expect(within(section).getByRole("link", { name: /Voyage AI/ }).getAttribute("href")).toBe("#/media/embeddings");
    expect(within(section).queryByText("NVIDIA NIM")).toBeNull();
    expect(screen.getAllByText("NVIDIA NIM")).toHaveLength(1);
  });

  it("follows the search and the filter", async () => {
    render(<Providers />);
    await screen.findByRole("heading", { name: t("providers.section.media") });
    fireEvent.change(screen.getByLabelText(t("providers.search")), { target: { value: "voyage" } });
    const section = screen.getByRole("heading", { name: t("providers.section.media") }).closest("section")!;
    expect(within(section).queryByText("ElevenLabs")).toBeNull();
    expect(within(section).getByText("Voyage AI")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(t("providers.filter")), { target: { value: "connected" } });
    expect(screen.queryByRole("heading", { name: t("providers.section.media") })).toBeNull();
  });

  it("leaves the section out when /admin/media does not answer", async () => {
    delete routes["GET /admin/media"];
    render(<Providers />);
    expect(await screen.findByText("OpenAI")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: t("providers.section.media") })).toBeNull();
  });
});
