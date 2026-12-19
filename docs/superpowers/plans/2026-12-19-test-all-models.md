# Test all models Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Save each model test's result and add a Test all button to the Available Models card.

**Architecture:** `POST /admin/models/test` upserts its result into a new D1 table `model_test`; the provider models list
returns it per model. The console runs the existing single test for every model that is on, 3 at a time, and draws
each model's last result as a Badge.

**Tech Stack:** Cloudflare Worker (Hono, D1), vitest in workerd; React console with `@xdev-asia/ui`, vitest + Testing Library.

**Spec:** `docs/superpowers/specs/2026-12-19-test-all-models-design.md`

## Global Constraints

- A key or token never appears in an API answer, a log line or a saved row: errors go through `redact()` (`worker/logs.ts`).
- Schema change is a new file in `migrations/`; the table is added to `reset()` in `worker/test/helpers.ts`.
- Every console string in `web/strings/en.ts` and `vi.ts`; no app class starting with `x-` or `ws-`.
- Before done: `node ../xdev-ui/skills/xdev-ui-review/scripts/audit.mjs web --i18n web/strings`, and a look in dark and light.

## Review Focus

- A model id with a marker (`gpt-6-sol[1m]`) or a thinking suffix: the result is saved under the id the card shows, so its badge appears.
- A test that times out: saved as failed with "No answer in 15s".
- An upstream error that echoes a key (`Incorrect API key: sk-abc123…`): saved and answered redacted.
- A combo or an alias name tested: combos are not saved; an alias is saved under its target.
- Hide failed after a run: only the ids that failed in that run are hidden.

---

### Task 1: Save and return model test results (worker)

**Files:**
- Create: `migrations/0033_model_test.sql`
- Modify: `worker/models-admin.ts` (`/providers/:id/models`, `/models/test`), `worker/test/helpers.ts` (`reset()`)
- Test: `worker/test/models.test.ts`

**Interfaces:**
- Produces: list field `test: { ok: boolean; error: string | null; latency_ms: number; tested_at: number } | null` on each model of `GET /admin/providers/<p>/models`; `POST /admin/models/test` answers `{ ok, error?, latency_ms, tested_at? }`.

- [ ] **Step 1: Write the failing tests** in `models.test.ts`:
  - `saves a model test's result and lists it with the model`: test `groq/<GROQ model>` ok → card model has `test.ok === true`, `latency_ms` number, `tested_at` number; then upstream 404 → `test.ok === false`, `test.error` starts with `HTTP 404`.
  - `redacts a key an upstream error echoes before saving it`: upstream answers `{error:{message:"Incorrect API key provided: sk-abcdef123456"}}` 401 → answer and saved error contain `***`, not `sk-abcdef123456`.
  - `saves a [1m] model under the id the card shows`: test `cx/gpt-6-sol[1m]` → the card's `gpt-6-sol[1m]` has a `test`.
  - `does not save a combo's test`: a combo test leaves `model_test` empty.
- [ ] **Step 2: Run** `pnpm exec vitest run worker/test/models.test.ts` → the four FAIL.
- [ ] **Step 3: Implement**: migration (`provider TEXT, model TEXT, ok INTEGER, error TEXT, latency_ms INTEGER, tested_at INTEGER, PRIMARY KEY (provider, model)`); in `/models/test`, for a target, key `model` = the part of the raw name after the first `/` (or `target.model` for a bare alias), error = `redact(error).slice(0, 300)`, upsert; in the list, load rows for the provider into a Map and add `test` to each model.
- [ ] **Step 4: Run** the file, then `pnpm run test` and `pnpm run typecheck` → all PASS.

### Task 2: Test all and result badges (console)

**Files:**
- Modify: `web/pages/ProviderModels.tsx`, `web/api.ts` (`ProviderModel.test`), `web/strings/en.ts`, `web/strings/vi.ts`, `web/styles.css` only if placing is needed
- Test: `web/test/ux-review.test.tsx` (describe "provider models")

**Interfaces:**
- Consumes: Task 1's `test` field and `/models/test` answer; `runLimited` and its limit from `web/pages/Providers.tsx`.

- [ ] **Step 1: Write the failing tests**:
  - `shows each model's last test result`: model with `test:{ok:true,latency_ms:812,...}` shows "812 ms" badge; one with `ok:false,error:"HTTP 404: gone"` shows the failed badge whose title includes "HTTP 404: gone".
  - `tests all models that are on after a confirm, then offers to hide the failed ones`: click Test all → dialog says 2 models (gpt-off is hidden, not counted) → confirm → two POST `/admin/models/test` (not `oa/gpt-off`) → banner "1 working, 1 failed" → Hide failed POSTs `/admin/models/disabled` with only the failed id.
- [ ] **Step 2: Run** `pnpm exec vitest run --config vitest.web.config.ts web/test/ux-review.test.tsx` → FAIL.
- [ ] **Step 3: Implement**: Test all button (icon `play`) in card actions, confirm `Dialog`, progress `Banner` (info), per-chip result kept in state seeded from `m.test` and updated as each answer arrives, `Badge tone="ok"|"danger"`, summary `Banner tone="warn"` with Hide failed; single ▶ also updates the chip. Strings: `models.testAll`, `models.testAllTitle`, `models.testAllBody`, `models.testAllProgress`, `models.testAllDone`, `models.testAllSome`, `models.hideFailed`, `models.testOkBadge`, `models.testFailedBadge`, `models.testedAgo`.
- [ ] **Step 4: Run** the file, `pnpm run test:web`, `pnpm run typecheck`, the audit script → PASS; look at the card in dark and light.
- [ ] **Step 5: Commit** (only when the owner asks).
