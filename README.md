# xDev AI Router

One place that holds the provider keys for every xDev system (chat, `xdevd`, ...). A Worker (Hono) backed by D1,
with an owner console built from `@xdev-asia/ui`. It runs in Docker on one machine, a Mac mini (workerd through
`wrangler dev`, local D1), and updates itself from the images CI builds ([On a Mac mini](#on-a-mac-mini-apple-silicon-updated-on-every-push)).

Each system keeps using the provider's official SDK and only changes the base URL and the key:

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ apiKey: process.env.LLM_GATEWAY_TOKEN, baseURL: "https://<gateway host>/anthropic" });
```

## Credits

Some files and data come from other open-source projects, among them [9router](https://github.com/decolua/9router)
(MIT): the token-saver filters, the model catalog, default prices, provider data and logo files.
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists each one with its license.

## What it does

![A request from a system's SDK through the gateway's checks to a provider, or to chatgpt.com through the Codex relay](docs/images/request-flow.svg)

| Step | Rule |
|---|---|
| Authenticate | The system's gateway token in `x-api-key` (what the SDK sends) or `Authorization: Bearer`. Stored as SHA-256 only |
| Disable | A disabled system gets `403 permission_error` |
| Cap | Tokens this UTC month (input + output + cache write + cache read) checked before the request; at or over the cap: `429 rate_limit_error` with `x-should-retry: false`. One request can go over the cap; the next one is refused |
| Forward | `POST /anthropic/v1/messages` and `/anthropic/v1/messages/count_tokens`, query string kept. Only `anthropic-version`, `anthropic-beta`, `content-type` and `accept` are passed on; the key becomes the system's Anthropic key |
| Meter | One `usage` row per Messages request: model, status, token counts, request id, and the time from the request's arrival to the provider's last byte. Streaming replies are read on a copy of the stream. No request or response content is stored |

For Anthropic-format models (Claude, the `claude/` sign-in, Anthropic-compatible custom providers) the body is not
changed, so thinking, caching, tools and fallbacks work as when calling Anthropic directly.

Any other model or a combo on `/v1/messages` (Claude Code with `ANTHROPIC_MODEL=combo/fast`, say) is translated to
chat, routed like `/v1/chat/completions`, and answered as a Claude message or event stream
(`worker/translate/anthropic-openai.ts`). Left out on the way: `cache_control`, thinking blocks of earlier turns, and
server tools such as `web_search_*`, which only Anthropic runs. A combo with a Claude model goes this way too, so it
loses prompt caching; an alias of a Claude model (without a `(level)` suffix) is forwarded as sent. `count_tokens` for
translated models is a local estimate, about four characters per token. Thinking blocks with no signature, which a
translated answer leaves in the client's history, are removed before a request is forwarded to Anthropic.

A client that goes away before the provider answers ends the provider request: the answer is `499`, no account is set
aside and no other one is tried. This needs the `enable_request_signal` compatibility flag (in `wrangler.jsonc`) while
the compatibility date is before 2026-11-17.

## Secrets and setup

| Name | Kind | Value |
|---|---|---|
| `ANTHROPIC_KEYS` | secret | JSON object, system id -> that system's Anthropic API key. One key per system, ideally one Anthropic workspace per system |
| `ADMIN_TOKEN_SHA256` | secret | SHA-256 hex of the owner's admin token. Unset: the token is refused (xDev ID sign-in still works) |
| `PROVIDER_KEYS` | secret | JSON object, provider id -> its official API key: `{"openai": "sk-...", "gemini": "...", "openrouter": "sk-or-...", "deepseek": "sk-...", "groq": "gsk_..."}`. Shared by the systems allowed to use that provider |
| `CONNECTIONS_KEY` | secret | 32 random bytes, base64 (`openssl rand -base64 32`). Seals the credentials of the connections stored in D1. Unset: connections cannot be added or used. Changing it makes the stored connections unreadable |
| `OIDC_CLIENT_SECRET` | secret | This gateway's client secret at xDev ID |
| `ANTHROPIC_BASE_URL` | var | `https://api.anthropic.com` |
| `OIDC_ISSUER` | var | `https://id.xdev.asia/api/auth`. Any OpenID Connect provider that publishes a discovery document works too, e.g. Keycloak `https://<host>/realms/<realm>` (see Console) |
| `OIDC_NAME` | var | The sign-in provider's name on the sign-in page ("Sign in with Keycloak"). Unset: `xDev ID` |
| `OIDC_CLIENT_ID` | var | This gateway's client id at xDev ID. Empty: xDev ID sign-in is off |
| `CONSOLE_EMAILS` | var | Comma-separated xDev account emails (verified) allowed into the console |
| `CODEX_RELAY_URL` | var | Base URL of the Codex relay (`https://relay.example.com`). Unset: Codex requests go straight to chatgpt.com, which refuses them from a Worker ([Codex relay](#codex-relay)) |
| `CODEX_RELAY_SECRET` | secret | The relay's `RELAY_SECRET` (`openssl rand -base64 32`). Required when `CODEX_RELAY_URL` is set |
| `STUDIO_URL` | var | Base URL of [Clip Studio](#clip-studio) (`http://studio:8791` in compose). Unset: the Clips page says the studio is not set up |
| `STUDIO_SECRET` | secret | The studio's `STUDIO_SECRET`. Required when `STUDIO_URL` is set |

All of them go in `.dev.vars` next to `compose.yaml` on the server (git-ignored, one `NAME=value` per line), and
all are optional. On the first `docker compose up`, the `init` service makes `CONNECTIONS_KEY`, the admin token
(the gateway gets its SHA-256 as `ADMIN_TOKEN_SHA256`) and the Codex relay pair `CODEX_RELAY_URL` /
`CODEX_RELAY_SECRET`; a value in `.dev.vars` wins over the generated one. After a change: `docker compose up -d`.

Then open the console, sign in with the admin token (`docker compose exec ai-router cat /secrets/admin-token`) and
add the systems. Each system's token is shown once.

xDev ID sign-in: register the gateway at xDev ID (a super admin, from `services/id` in the `cloud` repo) with the
callback `https://<host>/auth/callback`, `<host>` being the name the server is reached by (a Cloudflare Tunnel
hostname, for one), then put the client id in `OIDC_CLIENT_ID` and the secret in `OIDC_CLIENT_SECRET` in `.dev.vars`.

## Console

`/` serves the console (`web/`, built into `dist/`). Hash routes: `#/systems`, `#/providers`, `#/providers/<id>`, `#/combos`, `#/usage`, `#/media/<tab>`, `#/clips`.

Two ways in:

- **xDev ID** (OpenID Connect, code flow with PKCE, confidential client). `/auth/login` starts it,
  `/auth/callback` finishes it, `/auth/me` and `POST /auth/logout`. Only a verified email in
  `CONSOLE_EMAILS` gets a session: a random token in a `__Host-xllm_session` cookie (Secure, HttpOnly,
  SameSite=Lax, 12 hours), stored as its SHA-256 in `console_session`. The state is bound to the browser by
  a `__Host-xllm_login` cookie and is single use. Writes with the cookie must be same-origin.
  The endpoints come from the issuer's discovery document (`<issuer>/.well-known/openid-configuration`, kept 10
  minutes) when it names the same issuer and https endpoints, so another provider such as Keycloak works with
  `OIDC_ISSUER=https://<host>/realms/<realm>` and a confidential client whose redirect URI is
  `https://<host>/auth/callback`; without a document, xDev ID's `<issuer>/oauth2/*` paths. Such a provider sends no
  `xdev_role`, so its users get in through `CONSOLE_EMAILS` (verified email). `OIDC_NAME=Keycloak` makes the
  sign-in page say "Sign in with Keycloak" (`GET /auth/me` returns it as `sso_name`).
- **The admin token**, sent once from the sign-in page to `POST /auth/token` (same-origin only), which opens
  the same kind of session cookie (12 hours). The row keeps a hash of `ADMIN_TOKEN_SHA256` in
  `console_session.admin_key`, so a new or removed admin token ends these sessions. The page never stores
  the token, and a reload stays signed in.

## OpenAI-compatible endpoint, providers and combos

For systems that only have an OpenAI SDK: `new OpenAI({ apiKey: <gateway token>, baseURL: "https://<host>/openai/v1" })`.
Metered, capped and refused exactly like `/anthropic`, whatever the provider.

`model` names a target or a combo:

| `model` | Goes to |
|---|---|
| `claude-*` or `anthropic/<model>` | Anthropic, translated to the Messages API |
| `<provider>/<model>`: `openai`, `gemini`, `openrouter`, `deepseek`, `groq`, and 41 more OpenAI-compatible providers (`mistral`, `cerebras`, `together`, `fireworks`, ...; `GET /admin/providers` lists them) | that provider's API with a key from its connections or from `PROVIDER_KEYS`; the body is passed on with the bare model name. The 41 added ones take their base URLs from a third-party registry ([notices](THIRD_PARTY_NOTICES.md)) and have not been called against the live services here |
| `combo/<name>` | the combo's targets in order (below) |
| `<custom id>/<model>` | a custom provider the owner added (`/admin/custom-providers`): an OpenAI-compatible base URL (with its version path, e.g. `https://host/v1`) or an Anthropic-compatible host. Reached through the chat paths, and through `/v1/messages` (translated when the provider is OpenAI-compatible) |

## Free media providers

Media-only providers (`worker/media-providers/registry.ts`) take `<id or alias>/<model>` on the media paths, with
keys added on the console's Media page. These have a free tier, as the providers' own pages said on 2026-11-30. None
has been called against the live service from here: the adapters are tested against a fake upstream only.

| Provider (`id`, alias) | Kinds and models | Free use | Key |
|---|---|---|---|
| Zhipu BigModel (`zhipu`, `bigmodel`) | images `cogview-3-flash`; video `cogvideox-flash` (also the paid `cogview-4`, `glm-image`, `cogvideox-2`, `cogvideox-3`) | the two `-flash` models are free on open.bigmodel.cn. Whether an account from outside China can use them is not confirmed | API key from open.bigmodel.cn |
| Cloudflare Workers AI (`workers-ai`, `cf`) | images `black-forest-labs/flux-1-schnell`, `leonardo/lucid-origin`, `leonardo/phoenix-1.0`; speech `deepgram/aura-2-en`, `aura-2-es`, `aura-1` (English and Spanish voices only) | 10,000 neurons a day, reset at 00:00 UTC: about 120 FLUX schnell images, or about 7,000 characters of Aura | `ACCOUNT_ID:API_TOKEN`, a token with Workers AI |
| Google Gemini (`gemini`) | speech `gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`, `gemini-3.1-flash-tts-preview`: WAV (24 kHz), Vietnamese among the languages; `voice` is one of the 30 Gemini voices (Kore when none or an OpenAI name), `instructions` the speaking style | free of charge on the free tier, within its rate limits | the Gemini key (the chat provider's accounts serve it too) |
| NVIDIA NIM (`nvidia`, the chat provider's accounts) | images `black-forest-labs/flux.1-schnell`, `flux.1-dev`, `flux.2-klein-4b`, `stabilityai/stable-diffusion-3-medium`, `stabilityai/sdxl` (JPEG, one a request); video `nvidia/cosmos3-nano` (waited for, the MP4 answered with the job); speech `magpie-tts-multilingual` (WAV, Vietnamese among its languages, `voice` such as `Magpie-Multilingual.VI-VN.<speaker>`, at most 2,000 characters); transcription `parakeet-ctc-1.1b-asr`, `parakeet-tdt-0.6b` | a free trial with rate limits, no credits: "up to 40 rpm", "10,000 requests per day", limits vary by model. **For prototyping and testing only**: NVIDIA's NIM FAQ and trial terms rule out serving real users without an NVIDIA AI Enterprise licence, and forbid getting around its limits | the `nvapi-` key |
| FPT.AI (`fpt-ai`, `fpt`) | speech `v5`: Vietnamese voices `banmai` (default), `lannhi`, `leminh`, `myan`, `thuminh`, `giahuy`, `linhsan`; 3 to 5,000 characters | 100,000 characters a month | API key from console.fpt.ai |

`gemini/` on the other media paths still goes to Gemini's OpenAI-compatible API, as before.

**Video through a media provider.** `POST /v1/videos` with `zhipu/cogvideox-flash` starts a job and answers an OpenAI
video object (`status: queued`); `GET /v1/videos/<id>` answers `in_progress`, `completed` or `failed`, and
`GET /v1/videos/<id>/content` the MP4 (409 until it is done), fetched from Zhipu's link without the key. `size` goes to
the nearest size Zhipu takes (`720x1280` becomes `1080x1920`); `seconds` is not passed on; `input_reference` (an image
URL or base64) makes it image to video. Clip Studio can use it as its video model.

**FPT.AI** answers a link where the MP3 appears 5 s to 2 min later: the gateway asks for it every 1.5 s, at most 40
times, so a long text can time out (504).

Free elsewhere, already reachable without an adapter: `groq/canopylabs/orpheus-v1-english` on `/v1/audio/speech`
(Groq's free plan limits). Checked and not added: Pollinations' image, audio and video API now needs a key and its
video models are paid; Hugging Face no longer gives free accounts inference credits (`hf/` image models need PRO or
credits); Together's FLUX schnell Free and Gemini's image models are not free any more; AI Horde (free, but a queue
of minutes) is left for later. NVIDIA's embeddings (`nvidia/nvidia/nemotron-3.5-embed-1b` and others, with
`input_type: query | passage`) and chat already go through the chat provider `nvidia`; its gRPC-only models (Riva
speech, the Vietnamese Parakeet, Whisper, FastPitch) cannot be reached from a Worker. NVIDIA calls go through NVCF:
a 202 is waited out at `/v1/status/<id>`. Which models a free key may call is not confirmed for those without
NVIDIA's "Free Endpoint" label (FLUX, Magpie, Parakeet).

## Subscription logins

**Codex**, a ChatGPT account used the way the Codex CLI uses it (the CLI's instructions text is vendored in
`worker/vendor/`). Call it as `codex/<model>` on `/openai/v1`.

- **Sign in** from the console (Providers, OpenAI Codex, Add connection): the provider's sign-in page opens in a
  new tab (authorization code with PKCE at auth.openai.com, the Codex CLI's public client id). The browser comes
  back to `http://localhost:1455/auth/callback`. On a local run with that port mapped to the Worker, the gateway
  finishes the sign-in by itself. Anywhere else that page does not load: copy its address into the console.
- **Stored**: access, refresh and ID token, sealed like API keys; the connection is named after the account's
  email. Signing in again as the same account replaces its tokens.
- **Renewed** before a request when the access token has less than 10 minutes left. A refusal sets the connection
  aside with "sign in again" as its last error.
- **Sent** to `https://chatgpt.com/backend-api/codex/responses`, through the [Codex relay](#codex-relay), as an
  OpenAI Responses request, always as a stream; the answer comes back as a chat completion (text and function tool calls; reasoning is not returned).
  `temperature`, `max_tokens` and the other sampling settings are dropped: the backend refuses them.
- **Images**: `POST /openai/v1/images/generations` with `model: "codex/<model>"` (a chat model such as
  `codex/gpt-6-luna`) asks the same backend for its hosted `image_generation` tool, forced, one request per image
  (`n` 1 to 4). `size`, `quality`, `background` and `output_format` go to the tool; the answer is always `b64_json`
  (`response_format: "url"` is a 400). An answer with no image is a 502 that quotes what the model said instead.
  Images count against the ChatGPT plan's limits. Clip Studio can use it as its image model
  (`worker/codex-images.ts`, tests with a fake upstream). The backend ignores the tool's `size` and draws landscape, so
  the gateway also says the size in the prompt. Tried live on 2026-11-27 with `codex/gpt-6-luna`.
- Using a ChatGPT subscription outside OpenAI's own apps may be against its terms. The account can be limited or
  closed. The console says so on the provider's page.
- Tried against the real service on 2026-11-12, through the relay, plain and `stream: true`, with `codex/gpt-5.6-luna`
  and `codex/gpt-6.1-sol`. The backend refuses older ids for a ChatGPT account (`gpt-5.2-codex`: 400
  `model_not_found`); the list changes. The tests use a fake upstream.

Other subscription logins are on the Providers page too (Claude, Gemini CLI, Antigravity, Kilo Code, Kimi, Muse
Code, Nous, MiniMax Code). They are tested against fake upstreams only, not against the real services; Gemini CLI
and Antigravity need Google OAuth client values in the environment. Each provider's terms may not allow its
subscription to be used outside its own tools.

### Codex relay

chatgpt.com answers `403` with an HTML block page to any request that carries a `Cf-Worker` header, and a Cloudflare
Worker adds that header to every request it sends. So the gateway cannot call Codex itself: it sends the request to
`relay/codex-relay.mjs`, a small Node server (no dependencies) that runs outside Cloudflare and sends it on.

- It serves `POST /codex/responses`, `GET /codex/models` (model sync; only `client_version` is passed on in the
  query), the quota page's `/wham/*` calls and `GET /health`, each sent only to the same path under
  `https://chatgpt.com/backend-api`: not an open proxy.
- It checks `x-relay-secret` against its `RELAY_SECRET` (at least 32 characters; it does not start without it). A
  wrong or missing secret gets `403` with `x-relay-error: relay_unauthorized`; the gateway reports that as
  `not_configured` and does not set the account aside.
- It sends on only the headers the Codex CLI sends (authorization, account id, originator, user agent, version,
  session) and passes back the status, the body as a stream, `content-type`, `retry-after` and `x-codex-*`.
- It logs method, path, status and time only: never a header or a body.
- When the relay is not set and chatgpt.com blocks the request, the gateway answers `502 codex_blocked`, naming
  the relay, instead of passing the HTML on.

`compose.yaml` runs the relay beside the gateway as `codex-relay` and gives both ends the same secret
([In Docker](#in-docker)); nothing to set. On its own: `RELAY_SECRET=... PORT=8790 node relay/codex-relay.mjs`, behind
HTTPS when it is on another host (the access token and the secret travel in its headers), with the gateway's
`CODEX_RELAY_URL` and `CODEX_RELAY_SECRET` pointing at it.

## Clip Studio

`studio/` is a sidecar like the Codex relay: a Node service (Hono, SQLite, ffmpeg) in its own container that makes
short vertical clips (9:16) from a topic and posts them to YouTube Shorts, TikTok, Facebook Reels, Instagram Reels,
Telegram and Zalo OA. Every model call it makes goes through this gateway (script by chat, voice by
`/v1/audio/speech`, scenes by `/v1/images/generations` or `/v1/videos`), so keys, fallbacks and usage stay here.
[studio/README.md](studio/README.md) has its steps, channels and API.

The console's **Clips** page (`#/clips`, `#/clips/workflows`, `#/clips/channels`, `#/clips/<id>`) is its UI. Workflows are
graphs of steps drawn on a canvas (topic, script, translate, scenes, voice, render, AI prompt, HTTP, condition, delay,
review, post) that make clips by hand or on a schedule and post them ([studio/README.md](studio/README.md), Workflows):

| Gateway path | What |
|---|---|
| `GET /admin/studio/status` | Whether `STUDIO_URL`/`STUDIO_SECRET` are set, the studio answers, and it has a gateway token |
| `POST /admin/studio/connect` | Makes the system `studio` (every model allowed; narrow it on the Systems page) or renews its token, and hands the token and `<this origin>/studio` (its public files address) to the studio. The token is never answered |
| `/admin/studio/api/*` | The studio's `/api/*`, with `STUDIO_SECRET` added. Console access as for any `/admin` call |
| `GET /studio/oauth/callback` | Public, no sign-in: where a platform sends the browser back after a channel's sign-in. The code goes to the studio with `STUDIO_SECRET`; the browser goes on to `#/clips/channels?oauth=<state>`, which reads the result with console sign-in ([studio/README.md](studio/README.md), Channels) |
| `GET /studio/files/<id>.mp4`, `.jpg` | Public, no sign-in: a finished clip and its cover (`Range` passed on), for previews and for Instagram and Zalo, which fetch the file themselves. Nothing else of the studio is public |

In compose, `init` makes `studio-secret` and `studio-channels-key` in the `secrets` volume (also for a stack made
before the studio, on its next `up`) and gives the gateway `STUDIO_URL` and `STUDIO_SECRET`. The studio keeps its
database and clips in the `studio` volume. Optional settings in `.studio.env` (git-ignored), such as
`SUBTITLE_FONT`. Instagram needs the gateway on a public domain ([A public domain](#a-public-domain)).

Video scenes go through `POST /v1/videos`, then `GET /v1/videos/<id>` until done and `GET /v1/videos/<id>/content`
for the MP4. The gateway notes which provider and account made each job (`video_job`, 7 days), so the two GETs go to
that account, for the system that made the job only (any other: 404). A scene whose video fails becomes an image,
and the studio says why.

## Fine-tuning

OpenAI's fine-tuning API on the same surface: `POST /v1/files` (multipart `file`, `purpose`, and `provider`), then
`POST /v1/fine_tuning/jobs` with `model: "<provider>/<base model>"` and the file's id, then
`GET /v1/fine_tuning/jobs[/<id>[/events|/checkpoints]]` and `POST /v1/fine_tuning/jobs/<id>/cancel`. `GET /v1/files`,
`GET /v1/files/<id>[/content]` and `DELETE /v1/files/<id>` work on the files this system uploaded.

| `provider` | Goes to | Notes |
|---|---|---|
| `openai` | api.openai.com | OpenAI stops new self-serve jobs on 2026-12-15 (its deprecation page); models made before keep working until their base model retires |
| `nebius` | api.tokenfactory.nebius.com (Token Factory, not the chat provider's host) | `hyperparameters` takes `lora`, `lora_r`, `lora_alpha`, `context_length`, `packing`; `learning_rate` is absolute. The result runs on a dedicated endpoint only |
| `together` | api.together.xyz, translated: `/files/upload`, `/fine-tunes`; `method` becomes `training_method`, the hyperparameters top-level fields | Fields of Together's own (`training_type`, `lora_r`, ...) are passed on. The result runs on a dedicated endpoint, billed per minute while it runs, on another host: add it as a custom provider |
| a custom provider in OpenAI format | its base URL | taken to speak OpenAI's API |

None of these has been called against the live service from here. No provider offers fine-tuning for free.

Each file and job belongs to the account that made it: the gateway notes which (`ft_file`, `ft_job`), sends the job and
every later call through that account, and answers 404 to any other system. A file is at most 95 MB (a Worker's request
limit); its SHA-256 is kept, so the same dataset is known again. When a job succeeds its model is added to `ft_model`,
pinned to that account: `<provider>/<fine_tuned_model>` (the job answers it in that form) is called like any model, and
only that account is asked.

Models trained elsewhere, such as on the Mac ([mac/finetune/](mac/finetune/)), are registered with where their files
are kept, for the record (they are not pinned): `POST /admin/fine-tuned-models` with `provider`, `model`, `base_model`,
`kind` (`hosted`, `adapter`, `fused`, `gguf`, `voice`), and optionally `artifact_uri` (`r2://`, `hf://`, `file://`,
`s3://`, `https://`), `artifact_sha256`, `artifact_bytes`, `artifact_format`, `quant`, `dataset_sha256`, `notes`.
`GET /admin/fine-tuning` lists jobs and models; `DELETE /admin/fine-tuned-models/<provider>/<model>` removes one.

## Model sync

The model lists in `worker/model-catalog.ts` are fixed when the catalog is made. A provider's own list can be synced
on top of it, so a model it adds (Codex `gpt-6.2-sol`) is listed without a new release (`worker/model-sync.ts`):

- **Codex:** `codex/models?client_version=` on chatgpt.com with the first Codex connection that is on, the list Codex
  CLI reads, through the Codex relay when one is set. It carries each model's name, thinking levels and context.
  `CODEX_CLIENT_VERSION` (optional) sets the version asked for; the backend may hide models from older clients.
- **OpenAI-format providers with a key:** `modelsUrl`, default `baseUrl/models`.
- **GitHub Copilot:** its `/models` with the Copilot token. Only chat models the account's plan does not turn off
  (`policy.state`) and that `/chat/completions` serves: the gateway sends Copilot nothing else.
- Others (Anthropic, which is already read live, and the other sign-ins) are not synced.

The list is kept in D1 (`model_synced`, `model_sync`): models the provider stops listing are dropped, and a model the
catalog lacks shows **New** for a week. The provider's Available Models card has **Sync from provider** and syncs by
itself when the list is older than 6 hours; a failure keeps the last list and is shown on the card. Synced models are
in `/v1/models` too. The `(ultra)` thinking suffix (gpt-6.2) is accepted.

Once a sync lists at least one model, catalog models the provider no longer lists (retired, or off for the account's
plan, as on Copilot) are left out of the card and of `/v1/models`; the card says how many (`sync.hidden`). Codex
keeps its whole catalog: its list leaves out the `[1m]` and `-review` variants, which still answer.

## Connections: several accounts per provider

A connection is one account at a provider, added
from the console or with `POST /admin/connections`. Its key is sealed with AES-256-GCM under `CONNECTIONS_KEY`
before it reaches D1, and no API answer returns it: only its last 4 characters (`hint`, for keys of 12 characters
or more).

For each request the gateway tries, for the target's provider:

1. the enabled connections that are not set aside, in the provider's order: lowest `priority` first
   ("fill-first", the default), the one that answered longest ago first ("round-robin"), or the one with the
   largest share of its rate limit left first ("quota-left");
2. the key in the environment (`ANTHROPIC_KEYS` for that system, `PROVIDER_KEYS`), when there is one;
3. the connections that are set aside, the one that comes back soonest first.

It moves to the next one only after a 429, a 5xx, a network failure or a refused key (401, 403), never after
another request error. A connection that failed this way is set aside for the provider's `retry-after`, else
30 s doubling with each failure in a row, at most 10 min; `last_error` keeps the status and the provider's message.
A success clears that. A connection whose secret cannot be opened (the key changed) is skipped.

**Limits the provider reports.** On the OpenAI-compatible chat path the gateway keeps the rate-limit headers of
each answer (`x-ratelimit-limit-requests`, `-remaining-requests`, `-reset-requests` and the same for tokens), per
connection and model (table `connection_limit`, `worker/limits.ts`). Providers that send none are routed as before.

- A connection whose limit is at zero is set aside until that limit's reset, before any refusal. It is still tried
  last when nothing else is left.
- "quota-left" compares the share left of the tighter limit. A connection not heard from yet counts as full, so it
  is asked and its limits become known. The numbers are as of each connection's last answer for that model.
- Limits are per model: being out for one model does not set the connection aside for another.
- OpenRouter sends no such headers (checked 2026-11-28). For its `:free` models the gateway asks `/key` after each
  answer and keeps the day's free requests, counted over all free models of the account together. OpenRouter gives
  no reset time, so a count is trusted for an hour; after that the connection counts as full and is asked again.
  `/key` trails the requests just made by up to a minute (seen 2026-11-28), so the gateway also counts its own
  requests: it keeps the lower of the two numbers, and takes `/key` alone after five minutes without an answer.
Every attempt gets its own usage row. Both `/anthropic` and `/openai/v1` work this way; on `/anthropic` the last
account's answer is passed on as it came.

A combo still moves to its next target only after a 429, a 5xx or a network failure, once the accounts of the
current target are used up.

**Allow-list.** A system calls only the models its `allowed_models` allows: a JSON array of `*`, `provider/*`,
`provider/model` or `combo/name`. `null` (the default) means `anthropic/*`, so new providers cost nothing until a
system is allowed to use them. A combo's name in the list is enough for its targets.

**Combos** (`PUT /admin/combos/<name>` with `{targets: [...]}`). A combo moves to the next target only after a 429,
a 5xx or a network failure, or when a target's provider has no key, never after a request error (4xx). A target that
failed is put aside for its `retry-after` (default 30 s, at most 10 min) and tried last until then. The answer carries
`x-gateway-target`. Every attempt gets its own usage row.

A combo may set its own upstream timeouts (`timeouts: {first_byte_s, idle_s}`, each 0 for off or 10-3600 s). They
apply to every provider request made for that combo, and a limit it leaves out follows the gateway-wide setting
([SRS](docs/srs/combo-timeouts.md)).

Translation to Claude: text, images (https or base64 data URL), function tools and tool results, `tool_choice`,
`parallel_tool_calls`, `stop`, `temperature` (clamped to 0-1), `max_tokens` / `max_completion_tokens` (default 8192),
streaming with `stream_options.include_usage`. Refused with `400`: `n` other than 1, non-function tools, plain-http
image URLs, unknown roles. Thinking blocks are not returned. For other providers the gateway always asks for stream
usage (to meter) and drops that chunk when the client did not ask for it.

| Call | |
|---|---|
| `POST /openai/v1/chat/completions` | as above |
| `POST /openai/v1/responses` | the Responses API (Codex CLI, `wire_api = "responses"`), translated to chat and routed as above; text, images, function tools and results, streaming `response.*` events. Nothing is stored: `previous_response_id` is refused with `400` |
| `GET /openai/v1/models`, `GET /openai/v1` | allowed Claude models, allowed combos, and exact `provider/model` entries of the allow-list |

**Paths with no provider prefix.** The same calls also answer at `/v1`:
`baseURL: "https://<host>/v1"` works for both SDKs.

| Path | Same as |
|---|---|
| `POST /v1/chat/completions`, `POST /v1/responses`, `GET /v1/models`, `GET /v1` | `/openai/v1/...` |
| `POST /v1/messages`, `POST /v1/messages/count_tokens` | `/anthropic/v1/...`: Anthropic-format models as sent, any other model or combo translated |
| `/v1/v1/*` | `/v1/*` |
| `GET /api/health` | `GET /health` |

Any origin may call `/v1/*` from a browser (CORS `*`); the gateway token is still required. The admin
API and `/openai`, `/anthropic` send no CORS headers.

**Gemini API.** `POST /v1beta/models/{model}:generateContent` and `:streamGenerateContent` (Gemini CLI, Google GenAI
SDKs), with the gateway token in `x-goog-api-key` or `?key=`. `{model}` is any model name above (`/` may be `%2F`); the
request is translated to chat and routed as above. Only images are accepted as media; `countTokens` and
`embedContent` are not implemented. A `?key=` is never passed on to a provider.

**Vision adapter.** When on (Combos page, `/admin/vision-adapter`), a request with images to a model matching its `applies_to` patterns
first has each image described by the adapter models, and the text replaces the image. If none can describe
it the answer is `502 vision_adapter_failed`. Only the OpenAI-shaped paths use it.

Errors use the OpenAI envelope `{error: {message, type, param, code}}`; codes of the gateway's own refusals:
`invalid_api_key`, `system_disabled`, `monthly_token_cap`, `model_not_found`, `model_not_allowed`, `not_configured`.

## Quota Tracker

The console's **Quota Tracker** page (`#/quota`) shows, for each account, the plan, what is used and when each
limit starts again. Each provider has a grid of account cards, three in a line at 1440px and one on a phone. Only
what the provider itself reports is shown:

| Provider | Asked | Plan | Limits and their cycle |
|---|---|---|---|
| `codex` | `chatgpt.com/backend-api/wham/usage` | `plan_type` (free, plus, ...) and the Business seat | 5-hour and weekly windows in percent, with their reset times; reset credits |
| `groq` | one chat request of one token (`max_tokens: 1`) | not reported | requests a day and tokens a minute, for the model asked (`scope`) |
| `openrouter` | `/key` and `/credits` | free tier or paid | today's free-model requests, the key's spending limit, credits left |
| `github` | `api.github.com/copilot_internal/user` | Copilot plan and SKU | the month's premium requests, with the reset date |
| `deepseek` | `/user/balance` | not reported | balance per currency |
| `ollama` | `ollama.com/api/me` | plan | not reported |
| `elevenlabs` | `/v1/user/subscription` (`xi-api-key`) | tier | characters used of the month's limit, with the reset |
| `deepgram` | `/v1/projects`, then its `/balances` (an owner or admin key) | project name | balance per unit |
| `stability-ai`, `black-forest-labs`, `recraft`, `runwayml` | `/v1/user/balance`, `/v1/credits`, `/v1/users/me`, `/v1/organization` | not reported | credits left |
| `huggingface` | `/api/whoami-v2` and `/api/settings/billing/credits` | PRO or free | USD credits left |
| `fish-audio` | `/wallet/self/api-credit` | not reported | credits left |
| `siliconflow` | `/v1/user/info` | not reported | balance (its reference names no currency) |
| `venice` | `/api/v1/api_keys/rate_limits` | API tier | balance per currency (USD, DIEM) |
| `synthetic` | `/v2/quotas` (not counted against the limits, by its docs) | subscription | requests used, with the renewal |
| `vercel-ai-gateway` | `/v1/credits` | not reported | USD balance and what was used |
| `minimax`, `minimax-cn` | a Token Plan key: `/v1/token_plan/remains`; a pay-as-you-go key (`sk-api-`): `/account/query_balance` (api.minimax.io, api.minimaxi.com) | Token Plan or pay as you go | the 5-hour and weekly windows per model, with their resets; or the balance (USD on the global host, CNY on the China host: not named in the answer) |
| `workers-ai` | GraphQL Analytics, dataset `aiInferenceAdaptive` (the token needs **Account Analytics Read** besides Workers AI) | not reported | neurons used since 00:00 UTC of the 10,000 a day every plan gets free; Workers Paid goes on past it, billed |

Groq sends its limits only in the headers of an inference answer, never on the model list. Once real requests go
through a Groq account, the page shows what Groq said with the last answer (`connection_limit`), at no cost. Before
that, reading them costs one request of the day, so the gateway keeps that answer (table `quota_snapshot`). The
page shows whichever is newer, with its age. The refresh buttons ask again; opening the page and auto-refresh do
not. A kept limit whose reset time has passed is
shown as full again.

These are plain GETs with the inference key (Workers AI: one GraphQL POST); the ones added on 2026-11-30 come from each provider's API reference and
have not been called with a real key from here. Every other connected provider, media providers included, is listed
too, after these. It is not asked: its rows are
the limits its last answer to a real request carried (`x-ratelimit-*` headers, kept in `connection_limit` for routing),
for the model of that request, at no cost. A provider whose answers carry none says so. Checked on 2026-11-28 with
real keys: Gemini, NVIDIA NIM, Kimchi and API.airforce answered no plan and no limit on any path tried.

| Admin path | Answer |
|---|---|
| `GET /quota` | `{providers, connections, hidden, others}`: every connection; `providers` names the ones with a quota API first; `others` is empty (kept for older consoles) |
| `GET /quota/:id` | `{plan, tier: "free" \| "paid" \| null, seat, source?: "traffic", windows: [{name, kind, used, total, remaining_percent, reset_at, period_seconds, currency?}], limit_reached, reset_credits, scope, checked_at, message, error}`. `?refresh=1` asks the provider even where that costs a request |
| `PUT /quota/hidden` | `{provider, names}`: rows the owner hid |
| `GET /quota/:id/reset-credits`, `POST /quota/:id/reset-credit` | Codex reset credits: list them, spend one |

## Telegram bot

The owner's own bot: alerts, a daily summary and read-only commands in **one private chat** (`worker/telegram.ts`).
Set up in the console, Settings, Telegram bot:

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`) and paste its token. The gateway checks it
   (`getMe`), points the bot's webhook at `<this origin>/telegram/webhook` with a secret, and shows a pairing code.
   Telegram must reach the gateway over https on a public domain ([A public domain](#a-public-domain)).
2. Send `/start <code>` to the bot (or press Open in Telegram, then Start). The private chat that sends the code
   becomes the bot's only chat. The code works once, for 15 minutes.

| Command | Answer |
|---|---|
| `/status` | The build, how many accounts are on, and the ones set aside now with their last error |
| `/quota` | Each account's plan, what it has used and when it starts again. Kept answers are used where asking costs a request ([Quota Tracker](#quota-tracker)) |
| `/usage` | Requests, tokens and errors by provider, today and yesterday |
| `/help` | The list |

| Alert | Sent when |
|---|---|
| Key or sign-in refused | A connection's last error is a 401 or 403. Once for each time it happens |
| Out of requests | A provider's headers say a connection has no request left until a reset at least 10 minutes away. Once per reset |
| Provider with no account left | Every enabled connection of a provider is set aside for two checks in a row; and once more when it is back |
| Daily summary | Once a day at the chosen local time: yesterday's use by provider, the accounts, and the ones under 30% left |

**Chat with a model** (off until turned on in the card). The bot then calls this gateway like any client, as the
system `telegram` (made when chat is turned on; every model allowed until narrowed on the Systems page), so
routing, fallback, the system's cap and its usage rows all apply.

| In the chat | What happens |
|---|---|
| a plain message | Answered by the chat model, with the conversation so far (the last 20 messages; forgotten after 6 idle hours) |
| `/new` | Starts a new conversation |
| `/model`, `/model <provider>/<model>` | Says which model answers; changes it |
| a voice message | Written out by the speech model, then answered. No speech model: not read |
| `/img <what>` | Drawn by the image model and sent as a photo. No image model: off |

- A model's answer is sent as plain text, so its Markdown or angle brackets cannot break the message.
- The gateway token of `telegram` is the bot's alone, sealed in its settings. If the owner renews or deletes that
  system, the bot says so; turning chat off and on gives it a new token.
- Telegram sends an update again when the answer is slow; a second copy is dropped.

- **The other commands are read-only.** No command changes the gateway, other than `/model` choosing the bot's own
  chat model. A chat that is not the paired one gets no answer, and nothing it writes reaches a model; a
  group cannot pair. The webhook answers `404` without Telegram's secret header.
- **The clock is the health check.** A Worker run by `wrangler dev` has no cron, so each `GET /health` lets the bot
  check, at most once a minute (compose asks `/health` every 30 s). With no health checks there are no alerts.
- **The token** is sealed with `CONNECTIONS_KEY` and never answered. The Bot API puts it in the URL, so a Telegram
  error is scrubbed of it.

| Admin path | |
|---|---|
| `GET /telegram` | `{configured, bot: {username}, chat: {name}, pairing: {code, expires_at}, alerts, digest_at, utc_offset, lang}` |
| `PUT /telegram` | `{bot_token?, alerts?, digest_at?, utc_offset?, lang?, ask?: {enabled, model, image_model, stt_model}}`. With `bot_token`: checks it and sets the webhook; `400 invalid_token`, `400 webhook_refused` |
| `POST /telegram/pairing` | A new pairing code |
| `POST /telegram/test` | Sends a test message; `409 not_paired` |
| `DELETE /telegram` | Drops the webhook at Telegram and forgets the bot |

## Token savers (off by default)

Set for the whole gateway on the console's Token saver page (`PUT /admin/token-saver`), and per system with
`PATCH /admin/systems/:id`. A system's own Caveman or Ponytail level wins over the gateway's; RTK is on when either
has it on. The gateway-wide setting also has two things a system cannot set:

| Field | Effect |
|---|---|
| `custom_prompt` | Up to 4,000 characters appended to the system prompt of every request, after the savers' own instructions |
| `headroom: {enabled, url}` | Before a `/openai/v1` request goes anywhere, its messages are posted to `<url>/v1/compress` of a [Headroom](https://github.com/chopratejas/headroom) proxy and replaced by the answer. Fail-open: a failure, a timeout (3 s) or an answer that is not the same messages in the same roles leaves the request as it was. Not applied on `/anthropic`. The endpoint takes no key and receives the conversation: use a Headroom you run. Not tried against a real Headroom here |

Per system:

Built on RTK (Apache-2.0), Caveman (Apache-2.0) and Ponytail (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
Set with `PATCH /admin/systems/:id`:

| Field | Effect |
|---|---|
| `rtk: true` | Rewrites successful tool results (Claude `tool_result`, OpenAI `role: "tool"`) over 500 bytes with a filter picked from their first 1 KB: git diff/log/status, grep, find, ls, tree, build output, repeated log lines, or the first 120 + last 60 lines. **Lossy**: long outputs are cut. Errors, user and assistant text are never touched |
| `caveman: "lite" \| "full" \| "ultra"` | Appends a terse-answer instruction to the system prompt (code, paths, commands, errors stay exact) |
| `ponytail: "lite" \| "full" \| "ultra"` | Appends a "minimal code, YAGNI first" instruction to the system prompt |

With all off the request bytes go upstream unchanged. One request can opt out with `x-gateway-token-saver: off`.
Each usage row records `rtk_saved_bytes`, so the effect can be measured against the token counts. The savings are not
measured here; measure them before relying on them. [Inference] Caveman
and Ponytail change how the model answers: fit for coding agents, not for systems that need full prose.

## MCP

`POST /mcp` is a [Model Context Protocol](https://modelcontextprotocol.io) server (Streamable HTTP, stateless, JSON
answers), so Claude Code, Codex, Cursor or any MCP client can check and change the gateway. It takes
`Authorization: Bearer <MCP token>` or the admin token (no console cookie). The MCP page of the console (sidebar,
under CLI tools) makes MCP tokens and shows the three steps to connect a client, with a config per client; each reads the token from the environment
variable `AI_ROUTER_MCP_TOKEN`.

**MCP tokens** (`xmcp_...`, table `mcp_token`): one per AI client, shown once, only the SHA-256 kept. Each has a level
per group, `none`, `read` or `write` (write includes read), and an expiry of 7, 30 or 90 days (default) or none.
`tools/list` shows only the tools the token may use; `get_status` is always there. An MCP token reaches `/mcp` only,
never the admin API, and no tool makes MCP tokens. The admin token gets every tool.

| Group | Read | Change |
|---|---|---|
| `combos` | `list_combos` | `save_combo`, `delete_combo`, `set_combo_settings` |
| `models` | `list_models`, `list_aliases`, `test_model` | `disable_models`, `enable_models`, `set_alias`, `delete_alias`, `add_custom_model`, `remove_custom_model`, `set_thinking_mode`, `sync_models` |
| `systems` | `list_systems` | `update_system` |
| `connections` | `list_providers`, `list_connections`, `test_connection`, `get_quota`, `list_custom_providers` | `update_connection`, `reorder_connections`, `set_provider_strategy` |
| `usage` | `usage_summary`, `usage_requests`, `usage_by_month`, `get_logs` | (read only) |
| `settings` | `get_settings`, `list_pricing` | `set_token_saver`, `set_timeouts`, `set_price`, `delete_price` |

Every tool calls the admin API below (a copy of its routes with no auth of its own, reached only after `/mcp` has
checked the token and its level), so validation and answers are the same as in the console.

Not tools, and kept in the console: anything that carries or returns a secret (adding or changing a key, provider
sign-ins, creating a system or turning its token, SSO, proxy pools, media and web-tool keys, backup import), and the
Headroom address, which receives every conversation.

```toml
# Claude Code: .mcp.json in a project ("type": "http", headers: {"Authorization": "Bearer ${AI_ROUTER_MCP_TOKEN}"})
# Codex: ~/.codex/config.toml
[mcp_servers.ai-router]
url = "https://<host>/mcp"
bearer_token_env_var = "AI_ROUTER_MCP_TOKEN"
```

## Admin API

All under `/admin`, `Authorization: Bearer <admin token>` or the console's xDev ID session cookie
(writes from the console's own origin only). A wrong token is refused even with a valid cookie.

| Call | Body | Answer |
|---|---|---|
| `GET /systems` | | systems (no token hashes) |
| `POST /systems` | `{id, name, monthly_token_cap?}` | `201 {id, token}`; `400`, `409 exists` |
| `POST /systems/:id/rotate` | | `{id, token}`; the old token stops working |
| `PATCH /systems/:id` | `{name?, monthly_token_cap?, disabled?, allowed_models?, rtk?, caveman?, ponytail?}` | the system |
| `GET /connections` | | connections, by provider and priority (no secrets) |
| `POST /connections` | `{provider, name, api_key}` | `201` the connection; `400`; `500 not_configured` without `CONNECTIONS_KEY` |
| `PATCH /connections/:id` | `{name?, disabled?, priority?, api_key?}` | the connection. A new `api_key` clears its cooldown and last error |
| `DELETE /connections/:id` | | `204`; `404` |
| `GET /providers` | | `[{id, name, format, auth, env_key, key_url, strategy}]`: the providers the gateway can reach; `env_key` says the environment holds a key |
| `PUT /providers/:id/strategy` | `{strategy: "fill-first" \| "round-robin" \| "quota-left"}` | `{provider, strategy}`; `400`; `404` |
| `POST /connections/:id/test` | | `{ok: true}` or `{ok: false, status, message}`: the provider's answer to a model-list request with the connection's key; `404` |
| `PUT /providers/:id/order` | `{ids: [...]}` (every connection of the provider, once each) | the provider's connections in the new order; `400`; `404` |
| `GET /token-saver` | | `{rtk, caveman, ponytail, custom_prompt, headroom: {enabled, url}}` |
| `PUT /token-saver` | any of those fields | the settings; `400` |
| `POST /oauth/:provider/start` | | `{authorize_url}`: the provider's sign-in page to open; `404` for a provider without a subscription login |
| `POST /oauth/:provider/finish` | `{callback_url}` or `{code, state}` | `201` the connection; `400 invalid_state`; `502 provider_refused` with the provider's `message` |
| `GET /combos` | | `[{name, targets, updated_at, strategy, config, timeouts}]` |
| `PUT /combos/:name` | `{targets: ["provider/model", ...], timeouts?: {first_byte_s?, idle_s?} \| null}` (1-10) | the combo |
| `DELETE /combos/:name` | | `204`; `404` |
| `GET /usage?month=YYYY-MM` | | `{month, rows}` per system, provider and model |
| `GET /usage/summary?period=` | `today`, `24h` (default), `7d`, `30d`, `60d`, `all` | `{period, from, totals, by_provider, by_model, by_system, recent}`; each group has its token sums and a `cost` (null without a price); `totals.unpriced_requests`; `recent`: the last 10 requests |
| `GET /usage/requests` | `?provider=&system=&from=&to=` (unix seconds), `limit` (1-200, default 50), `before` (a row id) | `{rows}`: one per request, newest first, with status, tokens and `latency_ms` |
| `GET /pricing` | | `[{target, input, output, cache_read, cache_write}]`, US dollars per million tokens |
| `PUT /pricing` | `{target: "provider/model", input, output, cache_read?, cache_write?}` | the price. A target also prices every model whose name starts with it; the longest match wins |
| `DELETE /pricing?target=` | | `204`; `404` |
| `GET /mcp-tokens` | | MCP tokens: `{id, name, hint, scopes, created_at, expires_at, last_used_at}` (never the token) |
| `POST /mcp-tokens` | `{name, scopes: {group: "none" \| "read" \| "write"}, expires_days?: 7 \| 30 \| 90 \| null}` (default 90) | `201` with `token`, once; `400` |
| `PATCH /mcp-tokens/:id` | `{name?, scopes?}` | the token; `404` |
| `DELETE /mcp-tokens/:id` | | `204`; `404`. Clients using it lose access at once |
| `POST /providers/:id/models/sync` | | `{provider, count, added, removed, synced_at}`; `400 not_supported`, `409 no_connection`, `502 sync_failed` with `message` (the last list stays) |
| `GET /custom-providers` | | `[{id, name, format, base_url, created_at, updated_at}]` |
| `POST /custom-providers` | `{id, name, format: "openai" \| "anthropic", base_url}` (https, or http to a local host: loopback, a private IPv4 address, `host.docker.internal` or a one-label name, but never `0.0.0.0` or the link-local metadata range `169.254/16` on any scheme; no credentials or query) | `201`; `400`; `409 taken` for a built-in id or prefix |
| `PATCH /custom-providers/:id` | `{name?, format?, base_url?}` | the provider; `404` |
| `DELETE /custom-providers/:id` | | `204`; `409 in_use` while it has connections; `404` |
| `POST /translate` | `{from: "openai" \| "responses" \| "gemini", to: "openai" \| "anthropic", body, model?}` (`model` for gemini) | `{result}`: the request the gateway would send; nothing is sent upstream; `400 invalid_input`, `400 translate_failed` |
| `GET`/`PUT /vision-adapter` | `{enabled, models, ...}` | the setting |

Proxy pools take `https://` relays, `http://` proxies (CONNECT, Basic auth) and `socks5://` or `socks5h://` proxies
(no auth or user and password), opened with `cloudflare:sockets` and TLS. Proxy credentials are sealed and never sent
back. Cloudflare's own limits apply: no port 25 and no Cloudflare IP ranges. Web fetch can use Cloudflare Browser
Rendering (`/accounts/{id}/browser-rendering/markdown`) with an account id and an API token.

## Deploy free on Cloudflare Workers

`wrangler.free.jsonc` runs the gateway on a Cloudflare account of your own, on the Workers Free plan: a Worker on
`workers.dev`, a D1 database and the console as static assets. It names no account resource, so it works on any
account. Node 24 or later (`@xdev-asia/ui` asks for it).

```sh
corepack pnpm install && corepack pnpm run build
npx wrangler login
npx wrangler deploy -c wrangler.free.jsonc                                    # the first deploy makes the D1 database
npx wrangler d1 migrations apply ai-router --remote -c wrangler.free.jsonc
openssl rand -base64 32 | tr -d '\n' | npx wrangler secret put CONNECTIONS_KEY -c wrangler.free.jsonc
TOKEN=$(openssl rand -hex 32); echo "$TOKEN" > .admin-token; chmod 600 .admin-token
printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1 | tr -d '\n' | npx wrangler secret put ADMIN_TOKEN_SHA256 -c wrangler.free.jsonc
```

Then open `https://ai-router.<your subdomain>.workers.dev` and sign in with the token in `.admin-token` (git-ignored).
The other secrets in [Secrets and setup](#secrets-and-setup) go in the same way, with `wrangler secret put`. For a
domain of your own on the same account, add a `routes` entry (the file says how). Wrangler 4.156 did not write the
new database's id back to the file (seen 2026-12-15); a later deploy keeps the Worker on the same database
(`env.DB (inherited)`), and `d1 migrations apply` finds it by its name. With more than one account, set
`CLOUDFLARE_ACCOUNT_ID` first.

What the Free plan allows, as Cloudflare's limits pages said on 2026-12-15 ([Workers](https://developers.cloudflare.com/workers/platform/limits/),
[D1](https://developers.cloudflare.com/d1/platform/pricing/)):

| Limit | Workers Free | What it means here |
|---|---|---|
| Requests | 100,000 a day | requests to the console's static files are free and not counted |
| CPU time | 10 ms a request | waiting for the provider does not count; turning a long stream from one API's format into another's does. Not measured on real traffic from here |
| Subrequests | 50 to the internet, 1,000 to Cloudflare services, a request | a combo that falls back through many connections uses one each |
| D1 | 5 million rows read and 100,000 written a day, 5 GB | every answer writes a usage row. Past a limit, queries fail until 00:00 UTC |

Over the CPU limit the request ends with an error (`exceededCpu` in `npx wrangler tail`). Workers Paid lifts these
limits. Not reachable from a Worker, free or paid: the Codex relay unless `CODEX_RELAY_URL` names a host that is,
Clip Studio, and the providers that run on a Mac (Ollama, mac-tts, vieneu-tts).

## Local development and tests

`@xdev-asia/ui` comes from npmjs.com, so the install needs no token.

```sh
corepack pnpm run typecheck
corepack pnpm run test        # Worker, in workerd with a fake upstream
corepack pnpm run test:web    # console, jsdom
corepack pnpm run build
node --test relay/test/codex-relay.test.mjs docker/test/docker.test.mjs   # Codex relay, Docker helpers
python3 -m unittest discover -s mac   # mac-tts, with a fake say and ffmpeg
```

Local secrets go in `.dev.vars` (git-ignored).

### In Docker

`wrangler dev` (workerd, local D1) in a container, on http://localhost:8787 only. Nothing to build or set up:

```sh
docker compose up -d
docker compose exec ai-router cat /secrets/admin-token   # the console's admin token
```

| Service | What it does |
|---|---|
| `init` | First run only: makes `CONNECTIONS_KEY`, the admin token (the gateway gets its SHA-256), the relay secret and the studio's secret and channels key, in the `secrets` volume |
| `ai-router` | The gateway, `ghcr.io/xdev-asia/ai-router`. Applies the D1 migrations on start; the local D1 lives in the `state` volume |
| `codex-relay` | The [Codex relay](#codex-relay), `ghcr.io/xdev-asia/ai-router-relay`, reached as `http://codex-relay:8790`, no port on this machine |
| `studio` | [Clip Studio](#clip-studio), `ghcr.io/xdev-asia/ai-router-studio`, reached as `http://studio:8791`, no port on this machine; its data in the `studio` volume |
| `watchtower` | Checks ghcr.io every 5 minutes and restarts `ai-router`, `codex-relay` or `studio` on a new image ([nicholas-fedor/watchtower](https://github.com/nicholas-fedor/watchtower), the maintained fork) |

CI builds the three images on every push to `main` (job `image` in `.github/workflows/ci.yml`), tagged `latest` and
`sha-<commit>`, for amd64 and arm64. `docker compose up` pulls `latest` every time (`pull_policy: always`), and
watchtower picks up later pushes. To stay on one build, set the image to a `sha-` tag and stop watchtower.

Your own settings, both optional and git-ignored: `.dev.vars` (any name from [Secrets and setup](#secrets-and-setup),
such as `PROVIDER_KEYS` or `ADMIN_TOKEN_SHA256`) and `.codex-relay.env` (`RELAY_SECRET`). A value there wins over the
generated one; restart with `docker compose up -d` after a change. Keep `CODEX_RELAY_SECRET` in `.dev.vars` and
`RELAY_SECRET` in `.codex-relay.env` equal, or set neither. `docker compose down -v` deletes the volumes: the D1, and the
generated `CONNECTIONS_KEY`, without which the stored connections cannot be read.

From this checkout instead of ghcr.io (the console from the host's `dist/`):

```sh
corepack pnpm run build
docker compose -f compose.yaml -f compose.dev.yaml up -d --build
```

Port `1455` of this machine is mapped to the same Worker. Signing in to a Codex (ChatGPT) account needs it:
auth.openai.com sends the browser back to `http://localhost:1455/auth/callback`, the Codex CLI's fixed address.
Stop the Codex CLI's own sign-in first if it is running, since it listens on the same port.

### On a Mac mini (Apple silicon), updated on every push

![Push to main: CI tests, builds the arm64 and amd64 images to ghcr.io; watchtower on the Mac mini pulls them](docs/images/deploy-flow.svg)

Delivery is pulled, not pushed: CI puts the images on ghcr.io (arm64 included) and watchtower on the Mac fetches
them. The Mac opens no port, and GitHub needs no SSH key or runner on it.

Once:

1. Install Docker Desktop for Mac (Apple silicon) or OrbStack, and have it start at login. In System Settings, turn on
   starting up after a power failure and keep the Mac from sleeping.
2. Make the ghcr.io packages `ai-router` and `ai-router-relay` public (package settings, Change visibility). For
   private ones, see below.
3. On the Mac:

   ```sh
   mkdir -p ~/ai-router && cd ~/ai-router
   curl -fsSLO https://raw.githubusercontent.com/xdev-asia/ai-router/main/compose.yaml
   docker compose up -d
   docker compose exec ai-router cat /secrets/admin-token
   ```

After that, a push to `main` reaches the Mac at most 5 minutes after the `image` job ends
(`docker compose logs -f watchtower` shows each update). The stack comes back after a reboot once Docker is running
(`restart: unless-stopped`). Watchtower swaps images, not `compose.yaml`: when that file changes, fetch it again and
run `docker compose up -d`.

#### Which build is running

CI builds each image with the commit it came from (`APP_VERSION`) and the build time (`APP_BUILT_AT`). The gateway
reports both, with no token:

```sh
curl -s http://localhost:8787/health
# {"ok":true,"version":"<commit>","built_at":"<time>"}
docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' ai-router-ai-router-1
```

A local build says `"version":"dev"` unless built with `--build-arg APP_VERSION=$(git rev-parse HEAD)`. The console
shows the first 7 characters of the commit at the foot of the sidebar. It asks `/health` on load, every minute
and when its tab comes back. When the gateway runs another build (watchtower has swapped the image), an open page
shows a Reload banner, and a page in a background tab reloads by itself. Compose also checks `/health` every 30
seconds (`docker compose ps` shows the service as `healthy`).

| Need | How |
|---|---|
| Private packages | `docker login ghcr.io` with a token that has `read:packages`, and give watchtower the same in `REPO_USER` and `REPO_PASS` (a `compose.override.yaml` next to `compose.yaml`) |
| Use it from other machines | The ports listen on the Mac's `127.0.0.1` only. Give it a [public domain](#a-public-domain), or put Tailscale in front of `http://localhost:8787` |
| Codex sign-in from another machine | The browser must reach `localhost:1455`: `ssh -L 8787:localhost:8787 -L 1455:localhost:1455 <mac>`, then open `http://localhost:8787` |
| Stay on one build | Set both images to a `sha-<commit>` tag and `docker compose stop watchtower` |

A self-hosted GitHub Actions runner on the Mac would deploy without the 5-minute wait, but GitHub advises against
self-hosted runners on public repositories: a pull request could run code on the Mac.

The gateway sets `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
`Content-Security-Policy: frame-ancestors 'none'` and HSTS on every response (`worker/app.ts`, `SECURITY_HEADERS`);
the static console gets the same set from `web/public/_headers`. These never limit cross-origin reads, so an SDK on
another origin still works. For HSTS preload or a stricter policy, add a Cloudflare response-header rule on top.

#### A public domain

`ai-router.xdev.asia` (the route in `wrangler.jsonc`) reaches the Mac through a
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/): the
`cloudflared` service dials out to Cloudflare, so the Mac still opens no port. It runs only with the `tunnel` profile.

1. If the domain is a custom domain of the Worker `xdev-llm` (Workers & Pages, xdev-llm, Settings, Domains & Routes),
   remove it there first: it owns the DNS record. A later `wrangler deploy` from a checkout claims it again.
2. In Cloudflare Zero Trust, Networks, Tunnels: create a tunnel (Cloudflared), copy its token, and add a public
   hostname `ai-router.xdev.asia` with the service `http://ai-router:8787`.
3. On the Mac, next to `compose.yaml`:

   ```sh
   echo 'TUNNEL_TOKEN=<token>' > .env && chmod 600 .env
   docker compose --profile tunnel up -d
   curl -s https://ai-router.xdev.asia/health
   ```

Use `--profile tunnel` on every later `up`, or put `COMPOSE_PROFILES=tunnel` in `.env` too. `wrangler dev` reports
`https://ai-router.xdev.asia` as the origin of every request (`--upstream-protocol https`, `docker/start.mjs`): the
console builds the xDev ID sign-in redirect from it. The Mac keeps its own local D1 (the `state` volume): keys,
connections and usage stored in the Worker's D1 are not there.

#### Local models and voices on the Mac

Docker on a Mac has no GPU, so local models run on macOS itself, next to the stack. The gateway reaches them as
custom providers at `http://host.docker.internal:<port>/v1`: a custom provider may use plain http when its host is
local ([Admin API](#admin-api), `POST /custom-providers`). [mac/](mac/) has three launchd daemons. Each runs as the
user who installs it, listen on `127.0.0.1` only and start at boot, with no sign-in needed.

| Daemon | What | Custom provider | Model |
|---|---|---|---|
| Ollama | `ollama serve` on the Metal GPU. One model loaded at a time, freed after 5 idle minutes | `local`, `http://host.docker.internal:11434/v1` | `local/<ollama model>`, such as `local/qwen3:8b` |
| [mac-tts](mac/mac-tts.py) | `/v1/audio/speech` on macOS `say` and ffmpeg (mp3, wav, aac, opus, flac, pcm; `speed` 0.25 to 4). `voice` is any name `say -v '?'` lists. An OpenAI voice name means Linh (vi_VN) | `mac`, `http://host.docker.internal:8795/v1` | `mac/linh` |
| [vieneu-tts](mac/vieneu/) | `/v1/audio/speech` on VieNeu-TTS v3 Turbo (Apache-2.0, code and weights), ONNX on the CPU, Vietnamese. 25 preset voices (default Hải Đăng) and voices cloned from 3–8 s clips; formats and `speed` as mac-tts. An OpenAI voice name means the default voice | `vieneu`, `http://host.docker.internal:8796/v1` | `vieneu/vieneu-v3-turbo` |

```sh
brew install ollama ffmpeg
sudo mac/install.sh                # both; or: sudo mac/install.sh mac-tts | ollama
ollama pull qwen3:8b
```

Then in the console, Providers, add the two custom providers (format OpenAI). Give each a connection with any key,
because neither checks it, and sync its models. In Clip Studio, `tts_model: mac/linh` and `voice: Linh` give a
Vietnamese voice with no quota. Run `install.sh` again after pulling a new `mac-tts.py`. Logs are in
`~/Library/Logs/ollama.log` and `~/Library/Logs/mac-tts.log`.

`sudo mac/install.sh vieneu` (needs `brew install uv`) sets up VieNeu-TTS; it is not in the default `all` because its
first start downloads about 640 MB of weights. Log: `~/Library/Logs/vieneu-tts.log`. Its speed on the M1 has not been
measured. Cloning a voice and fine-tuning it on a rented GPU: [mac/vieneu/README.md](mac/vieneu/README.md).

[mac/finetune/](mac/finetune/README.md) fine-tunes a small model on the Mac with mlx-lm (QLoRA on a 4-bit base: 1B and
3B fit in 16 GB, 7B to 8B is tight), fuses it, quantizes it to GGUF with llama.cpp and loads it into Ollama as
`ft-<name>`, which the gateway calls as `local/ft-<name>`. `mac/finetune/ft.sh setup` once, then
`ft.sh all <name> <base model> <data dir>`. Each run keeps its data, adapter, GGUF and a `manifest.json` (hashes,
sizes, hyperparameters, timings) in `~/ai-router/finetune/runs/<name>/`. `ft.sh register <name>` prints the body for
`POST /admin/fine-tuned-models` ([Fine-tuning](#fine-tuning)). None of it has been run on the Mac yet.

On the M1 Mac mini (16 GB), measured 2026-11-28: `qwen3:8b` writes about 11 tokens a second, with about 6 s to load.
It thinks before answering unless the request has `"reasoning_effort": "none"`. mac-tts speaks a sentence in about
1 s.
