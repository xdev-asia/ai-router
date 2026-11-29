import { useEffect, useState } from "react";
import { Banner, Button, Card, Combobox, Dialog, Field, PairingCode, Select, SettingRow, Skeleton, Stack, StatusDot, Switch } from "@xdev-asia/ui";
import { ApiError, api, useLoad } from "../api";
import { t, useLang, type StringKey } from "../i18n";
import { useNotify } from "../notify";
import { ui } from "../ui-labels";

/** GET /admin/telegram (worker/telegram.ts): the bot's state. The token is never answered. */
export interface TelegramView {
  configured: boolean;
  bot: { username: string } | null;
  chat: { name: string } | null;
  pairing: { code: string; expires_at: number } | null;
  alerts: { limits: boolean; auth: boolean; provider_down: boolean; digest: boolean };
  /** Local time of the daily summary, "HH:MM". */
  digest_at: string;
  utc_offset: number;
  lang: "en" | "vi";
  /** Chat with a model in the bot: off until the owner turns it on. */
  ask: { enabled: boolean; model: string | null; image_model: string | null; stt_model: string | null };
  /** The system the bot's model requests run as. */
  system: string;
}

type AskModel = "model" | "image_model" | "stt_model";
const ASK_MODELS: { key: AskModel; label: StringKey; hint: StringKey }[] = [
  { key: "model", label: "telegram.ask.model", hint: "telegram.ask.modelHint" },
  { key: "stt_model", label: "telegram.ask.stt", hint: "telegram.ask.sttHint" },
  { key: "image_model", label: "telegram.ask.image", hint: "telegram.ask.imageHint" },
];

type AlertKey = keyof TelegramView["alerts"];
const ALERTS: { key: AlertKey; label: StringKey; hint: StringKey }[] = [
  { key: "limits", label: "telegram.alert.limits", hint: "telegram.alert.limitsHint" },
  { key: "auth", label: "telegram.alert.auth", hint: "telegram.alert.authHint" },
  { key: "provider_down", label: "telegram.alert.down", hint: "telegram.alert.downHint" },
  { key: "digest", label: "telegram.alert.digest", hint: "telegram.alert.digestHint" },
];

/** While a pairing code is shown, the card asks again this often to see the chat arrive. */
const PAIRING_POLL_MS = 4000;

/** What a bot token looks like: digits, a colon, the secret part. */
export const looksLikeBotToken = (v: string): boolean => /^\d+:[A-Za-z0-9_-]{10,}$/.test(v.trim());

/** The minutes this browser is ahead of UTC (420 at UTC+7), so the bot's times are the owner's. */
const browserOffset = () => -new Date().getTimezoneOffset();

const failure = (e: unknown): string => (e instanceof ApiError ? (e.detail ?? e.code) : t("error.generic"));

/** Settings card for the owner's Telegram bot: connect it, pair a chat, choose the alerts. */
export function TelegramCard() {
  const notify = useNotify();
  const [lang] = useLang();
  const [load, reload] = useLoad<TelegramView>("/telegram");
  const [view, setView] = useState<TelegramView | null>(null);
  const [token, setToken] = useState("");
  const [tokenBad, setTokenBad] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);
  const [models, setModels] = useState<string[]>([]);

  useEffect(() => {
    if (load.status === "ready") setView(load.data);
  }, [load]);

  // A code is on screen and no chat yet: look for the chat that sent it.
  const waiting = view !== null && view.configured && view.pairing !== null;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      api<TelegramView>("/telegram").then(
        (v) => setView(v),
        () => undefined,
      );
    }, PAIRING_POLL_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  // The models the bot's system may use, for the three pickers. The system exists once chat is on.
  const asking = view?.ask.enabled === true;
  const system = view?.system;
  useEffect(() => {
    if (!asking || !system) return;
    let live = true;
    api<{ data: { id: string }[] }>(`/chat/models?system=${encodeURIComponent(system)}`).then(
      (r) => live && setModels(r.data.map((m) => m.id)),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [asking, system]);

  const run = async (work: () => Promise<TelegramView | null>, done?: string) => {
    setBusy(true);
    setError(null);
    try {
      const v = await work();
      if (v) setView(v);
      if (done) notify(done);
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  };

  const connect = () => {
    if (!looksLikeBotToken(token)) return setTokenBad(true);
    void run(async () => {
      const v = await api<TelegramView>("/telegram", { method: "PUT", body: { bot_token: token.trim(), lang, utc_offset: browserOffset() } });
      setToken("");
      return v;
    });
  };
  const change = (patch: Record<string, unknown>) => void run(() => api<TelegramView>("/telegram", { method: "PUT", body: patch }));
  const newCode = () => void run(() => api<TelegramView>("/telegram/pairing", { method: "POST" }));
  const test = () =>
    void run(async () => {
      await api("/telegram/test", { method: "POST" });
      return null;
    }, t("telegram.testSent"));
  const disconnect = () =>
    void run(async () => {
      await api("/telegram", { method: "DELETE" });
      setConfirmOff(false);
      return { ...(view as TelegramView), configured: false, bot: null, chat: null, pairing: null };
    }, t("telegram.disconnected"));

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(t("common.copied"));
    } catch {
      notify(t("error.generic"));
    }
  };

  return (
    <Card title={t("telegram.title")} subtitle={t("telegram.hint")} headingLevel={2}>
      {load.status === "loading" && <Skeleton lines={3} announce labels={{ loading: t("loading") }} />}
      {load.status === "error" && <Banner tone="danger" title={t("error.load")} action={<Button onClick={reload}>{t("common.retry")}</Button>} />}
      {view && (
        <Stack gap={3}>
          {error && <Banner tone="danger" title={t("telegram.failed")}>{error}</Banner>}

          {!view.configured && (
            <>
              <p className="muted">{t("telegram.setup")}</p>
              <Field
                label={t("telegram.token")}
                hint={t("telegram.tokenHint")}
                type="password"
                autoComplete="off"
                spellCheck={false}
                labels={ui(lang).field}
                value={token}
                onChange={(e) => {
                  setToken(e.target.value);
                  setTokenBad(false);
                }}
                error={tokenBad ? t("telegram.tokenBad") : undefined}
              />
              <div className="prefs-actions">
                <Button variant="primary" disabled={busy || token.trim() === ""} onClick={connect}>
                  {busy ? t("common.saving") : t("telegram.connect")}
                </Button>
              </div>
            </>
          )}

          {view.configured && (
            <>
              <SettingRow
                label={t("telegram.bot")}
                description={view.chat ? t("telegram.chatWith", { name: view.chat.name }) : t("telegram.noChat")}
                control={<StatusDot tone={view.chat ? "ok" : "warn"} label={`@${view.bot?.username ?? ""}`} />}
              />

              {view.pairing && view.bot && (
                <div className="telegram-pairing">
                  <p>
                    {t(view.chat ? "telegram.pairMove" : "telegram.pairHow", { bot: `@${view.bot.username}` })} <code>/start {view.pairing.code}</code>
                  </p>
                  <PairingCode value={view.pairing.code} groupSize={8} label={t("telegram.pairCommand")} copyLabel={t("telegram.pairCopy")} onCopy={() => void copy(`/start ${view.pairing!.code}`)} size="md" />
                  <div className="prefs-actions">
                    <Button href={`https://t.me/${encodeURIComponent(view.bot.username)}?start=${encodeURIComponent(view.pairing.code)}`} target="_blank" rel="noreferrer">
                      {t("telegram.openBot")}
                    </Button>
                    <Button disabled={busy} onClick={newCode}>
                      {t("telegram.newCode")}
                    </Button>
                  </div>
                  <p className="muted">{t("telegram.pairWaiting")}</p>
                </div>
              )}

              {view.chat && (
                <>
                  {ALERTS.map((a) => (
                    <SettingRow
                      key={a.key}
                      label={t(a.label)}
                      description={t(a.hint)}
                      control={<Switch aria-label={t(a.label)} checked={view.alerts[a.key]} disabled={busy} onChange={(e) => change({ alerts: { [a.key]: e.target.checked } })} />}
                    />
                  ))}
                  <SettingRow
                    label={t("telegram.digestAt")}
                    description={t("telegram.digestAtHint")}
                    controlId="telegram-digest-at"
                    control={
                      <input
                        id="telegram-digest-at"
                        className="telegram-time"
                        type="time"
                        value={view.digest_at}
                        disabled={busy || !view.alerts.digest}
                        onChange={(e) => /^\d\d:\d\d$/.test(e.target.value) && change({ digest_at: e.target.value, utc_offset: browserOffset() })}
                      />
                    }
                  />
                  <SettingRow
                    label={t("telegram.ask")}
                    description={t("telegram.askHint", { system: view.system })}
                    control={<Switch aria-label={t("telegram.ask")} checked={view.ask.enabled} disabled={busy} onChange={(e) => change({ ask: { enabled: e.target.checked } })} />}
                  />
                  {view.ask.enabled &&
                    ASK_MODELS.map((m) => (
                      <div key={m.key} className="telegram-model">
                        <Combobox
                          label={t(m.label)}
                          options={[...new Set([...(view.ask[m.key] ? [view.ask[m.key]!] : []), ...models])].map((id) => ({ value: id, label: id }))}
                          value={view.ask[m.key]}
                          disabled={busy}
                          onChange={(v) => change({ ask: { [m.key]: v } })}
                          onCreate={(text) => change({ ask: { [m.key]: text.trim() } })}
                          labels={ui(lang).combobox}
                        />
                        <small className="muted">{t(m.hint)}</small>
                      </div>
                    ))}
                  <SettingRow
                    label={t("telegram.lang")}
                    control={
                      <Select
                        aria-label={t("telegram.lang")}
                        value={view.lang}
                        disabled={busy}
                        onChange={(e) => change({ lang: e.target.value })}
                        options={[
                          { value: "en", label: "English" },
                          { value: "vi", label: "Tiếng Việt" },
                        ]}
                      />
                    }
                  />
                </>
              )}

              <div className="prefs-actions">
                <Button disabled={busy} onClick={() => setConfirmOff(true)}>
                  {t("telegram.disconnect")}
                </Button>
                {view.chat && !view.pairing && (
                  <Button disabled={busy} onClick={newCode}>
                    {t("telegram.pairAnother")}
                  </Button>
                )}
                {view.chat && (
                  <Button disabled={busy} onClick={test}>
                    {t("telegram.test")}
                  </Button>
                )}
              </div>
            </>
          )}
        </Stack>
      )}

      {confirmOff && (
        <Dialog
          alert
          modal
          title={t("telegram.disconnectTitle")}
          description={t("telegram.disconnectBody")}
          confirmLabel={busy ? t("common.saving") : t("telegram.disconnect")}
          confirmDisabled={busy}
          cancelLabel={t("common.cancel")}
          onConfirm={disconnect}
          onCancel={() => setConfirmOff(false)}
        />
      )}
    </Card>
  );
}
