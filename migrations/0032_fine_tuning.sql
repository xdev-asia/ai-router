-- Fine-tuning through the gateway (worker/fine-tuning.ts). A provider's training file and job belong to the account
-- that made them, so each is noted with its provider and connection, for the system that made it. A fine-tuned
-- model is served only by that account: ft_model pins it (connections.ts candidatesFor). Models trained elsewhere
-- (the Mac, mac/finetune) are registered in ft_model too, with where their files are kept.

CREATE TABLE ft_file (
  id TEXT NOT NULL,                 -- the provider's file id
  provider TEXT NOT NULL,
  connection TEXT,                  -- null: the key in the environment
  system_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  purpose TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,             -- of the file as uploaded: the same dataset is known again by it
  created_at INTEGER NOT NULL,
  PRIMARY KEY (system_id, id)
);

CREATE TABLE ft_job (
  id TEXT NOT NULL,                 -- the provider's job id
  provider TEXT NOT NULL,
  connection TEXT,
  system_id TEXT NOT NULL,
  base_model TEXT NOT NULL,
  training_file TEXT NOT NULL,
  validation_file TEXT,
  method TEXT,                      -- supervised, dpo, reinforcement, lora, full: what the request asked for
  hyperparameters TEXT,             -- JSON, as sent
  status TEXT NOT NULL,             -- OpenAI's: validating_files, queued, running, succeeded, failed, cancelled
  fine_tuned_model TEXT,
  error TEXT,
  trained_tokens INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (system_id, id)
);
CREATE INDEX ft_job_provider ON ft_job (provider, id);

CREATE TABLE ft_model (
  provider TEXT NOT NULL,           -- a provider id (a custom provider for a model served on the Mac)
  model TEXT NOT NULL,              -- the provider's own model name: `<provider>/<model>` calls it
  connection TEXT,                  -- the only account that serves it; null: any account (a local model) or the env key
  pinned INTEGER NOT NULL DEFAULT 1,
  job_id TEXT,
  system_id TEXT,
  base_model TEXT NOT NULL,
  kind TEXT NOT NULL,               -- hosted, adapter, fused, gguf, voice
  dataset_sha256 TEXT,
  artifact_uri TEXT,                -- where the weights are kept: r2://..., hf://..., file://...
  artifact_sha256 TEXT,
  artifact_bytes INTEGER,
  artifact_format TEXT,             -- safetensors, gguf, tar.zst, ...
  quant TEXT,
  notes TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, model)
);
