-- The last result of the console's model test (POST /admin/models/test, Test all models): one row per provider and
-- model, as the Available Models card names it. The error is redacted (worker/logs.ts) and cut short; no key, token
-- or request content.
CREATE TABLE model_test (
  provider   TEXT NOT NULL,
  model      TEXT NOT NULL,
  ok         INTEGER NOT NULL,
  error      TEXT,
  latency_ms INTEGER NOT NULL,
  -- Unix seconds.
  tested_at  INTEGER NOT NULL,
  PRIMARY KEY (provider, model)
);
