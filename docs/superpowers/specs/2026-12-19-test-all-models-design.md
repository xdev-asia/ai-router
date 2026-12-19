# Test all models (Available Models card)

## Why

The owner wants to see which models of a provider answer and which do not, without pressing ▶ on each one.
Each test is a real request and spends quota (Codex and Claude plans are capped), so a result is kept and shown
again later instead of being run again just to look at it.

## Goals

- A **Test all** button on a provider's Available Models card tests every model that is on (not hidden).
- Each model shows its last result: ✓ with the latency, or ✗ with the reason, and how long ago it was tested.
  The result stays after a reload.
- The single ▶ test saves its result the same way.
- After a run with failures, one button hides the models that failed.

## Non-goals

- No scheduled or automatic testing. No testing of combos. No change to routing: a failed model is not skipped
  by `/v1/models` or by combos.
- No history: only the last result per model.

## Anti-goals

- A key or token never appears in a saved error, an API answer or a log line (CLAUDE.md).
- No run starts without the owner confirming it, with the number of models it will test.

## Approaches

- **A. Shown until reload, console only.** Cheapest, but the result is lost on reload and a run has to be repeated
  (spending quota again) to see it.
- **B. Saved in D1.** Chosen by the owner. A migration and a few lines in the worker; the result survives.

## Design

**Worker**

- `migrations/0033_model_test.sql`: table `model_test` (`provider`, `model`, `ok` 0/1, `error` text or null,
  `latency_ms`, `tested_at` seconds; primary key `provider, model`). Added to `reset()` in `worker/test/helpers.ts`.
- `POST /admin/models/test` (`worker/models-admin.ts`): when the model resolves to a provider target, it upserts the
  result under that provider and the bare model id. The error is passed through `redact()` (`worker/logs.ts`) and cut
  to a fixed length before it is saved or answered. Combos are tested as before and not saved. The answer gains
  `tested_at`.
- `GET /admin/providers/<p>/models`: each model gains `test: { ok, error, latency_ms, tested_at } | null`.

**Console** (`web/pages/ProviderModels.tsx`)

- **Test all** in the card's actions, next to Sync. It opens a confirm dialog: "Test N models? Each test sends a
  short request and uses the provider's quota." Disabled while a run, a sync or another test is going.
- The run uses `runLimited` (3 at a time, as Test all for connections), with a progress banner
  "Testing models: d of n". Each result updates its chip as it arrives.
- A chip shows a Badge after the name: tone `ok` "✓ 812 ms", or tone `danger` "✗ Failed", whose title holds the
  error and the time ago. Not tested: no badge.
- At the end: all fine is a toast; any failure is a banner "x working, y failed" with **Hide failed models**, which
  uses the existing `/models/disabled` call with the failed ids.
- Strings in `web/strings/en.ts` and `vi.ts`. Follows the xdev-ui admin skill (states-feedback, dialogs).

**Tests first**: worker tests for saving (ok and failed), redaction of a key-like error, combos not saved, and the
`test` field in the models list; console tests for the confirm dialog, progress, badges and Hide failed.

## Left to the builder

Badge wording and the exact error length cap; where the time ago is shown (title or text) as the xdev-ui
references suggest.
