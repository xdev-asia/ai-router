# Fine-tuning on the Mac

`ft.sh` fine-tunes a small open model on the M1 Mac mini (16 GB) with [mlx-lm](https://github.com/ml-explore/mlx-lm)
(LoRA; QLoRA when the base is 4-bit), turns the result into a quantized GGUF with
[llama.cpp](https://github.com/ggml-org/llama.cpp), and loads it into the Ollama daemon (`mac/install.sh ollama`) as
`ft-<name>`. The gateway then calls it as `local/ft-<name>`. It runs as the user, with no sudo, and keeps everything
under `~/ai-router/finetune` (`FT_HOME`).

Ollama no longer takes a LoRA `ADAPTER` in a Modelfile (`ollama create` answers "LoRA adapters are no longer
supported", ollama/ollama PR #14969, merged 2026-09-15), so the adapter is fused into the base first.

## Once

```sh
brew install python@3.12 ollama   # mlx-lm 0.32.2 needs Python 3.11 or later; the system one is 3.9
sudo mac/install.sh ollama        # if the Ollama daemon is not running yet
mac/finetune/ft.sh setup
```

`setup` makes two venvs and a clone:

| Where | What |
|---|---|
| `venv/` | `mlx-lm[train]==0.32.2` (`mlx_lm.lora`, `.fuse`, `.generate`, `.server`) |
| `llama.cpp/` | llama.cpp at tag `v1.1.0`, for `convert_hf_to_gguf.py`. Homebrew's `llama.cpp` (also 1.1.0) installs `llama-quantize` but not this script, which imports `conversion/` and `gguf-py/` from beside it |
| `convert-venv/` | the converter's `requirements-convert_hf_to_gguf.txt` (torch, transformers 4.57). It conflicts with mlx-lm (transformers 5.7 or later), hence its own venv |

`setup` runs `brew install llama.cpp` for `llama-quantize`, and builds it from the clone if Homebrew's has none. Run
`setup` again after changing the pins at the top of `ft.sh`.

## Data

A directory with `train.jsonl`, and best also `valid.jsonl` (validation loss while training) and `test.jsonl`. One
example per line, in one of the forms mlx-lm reads ([LORA.md, Data](https://github.com/ml-explore/mlx-lm/blob/v0.32.2/mlx_lm/LORA.md#data)):

```jsonl
{"messages": [{"role": "system", "content": "..."}, {"role": "user", "content": "..."}, {"role": "assistant", "content": "..."}]}
{"messages": [...], "tools": [...]}
{"prompt": "...", "completion": "..."}
{"text": "..."}
```

mlx-lm picks the form from the first row and reads every row that way. `ft.sh check <dir>` checks each file before
any model loads: JSON on each line, one form throughout, the roles, and with `mask_prompt` (on in `lora.yaml`) that a
chat row ends with the assistant's message and that no row is `text`. It prints the rows, bytes and sha256 of each
file. The `messages` form is also what OpenAI, Together and Nebius train on, so one file serves here and there.

## Run

```sh
ft.sh check ~/data/support
ft.sh all support mlx-community/Llama-3.2-3B-Instruct-4bit ~/data/support    # train, fuse, gguf, ollama
# or step by step:
ft.sh train support mlx-community/Llama-3.2-3B-Instruct-4bit ~/data/support [my.yaml]
ft.sh fuse support
ft.sh gguf support [Q4_K_M | Q5_K_M | Q8_0 | F16 | BF16]
ft.sh ollama support
ft.sh register support            # the body for the gateway, below
```

- The base is a Hugging Face repo or a local MLX model. A 4-bit one (`mlx-community/*-4bit`) makes it QLoRA, which is
  what fits. `train` fetches it first and records the repo's commit in the manifest.
- `train` unloads what Ollama has loaded (`ollama stop`). A request through the gateway loads a model again, so keep
  it quiet while training. Stop mac-tts too for a 7B or 8B base.
- `lora.yaml` is the default config: 8 layers, batch 1 with 4 accumulated, rank 8, 600 iterations, `max_seq_length`
  2048, gradient checkpointing. `rank`, `scale` and `dropout` can only be set in a YAML file. A flag given to
  `mlx_lm.lora` wins over the file.
- `fuse` writes `fused/` with `--dequantize`: 16-bit weights, which the converter reads.
- `gguf` converts `fused/` to an f16 GGUF, quantizes it with `llama-quantize` and deletes the f16 GGUF
  (`FT_KEEP_F16=1` keeps it). It checks first for about twice the size of `fused/` free on disk.
- `ollama` writes `gguf/Modelfile` (`FROM <the gguf>`) and runs `ollama create ft-<name>`. Ollama copies the file into
  `~/.ollama/models`. If the model answers with a broken template, take the base's from Ollama
  (`ollama show --template llama3.2:3b`) into a file of `TEMPLATE """..."""` lines and run again with
  `FT_MODELFILE_EXTRA=<file>`.
- Before fusing, try the adapter on its own: `~/ai-router/finetune/venv/bin/mlx_lm.generate --model <base>
  --adapter-path ~/ai-router/finetune/runs/<name>/adapters --prompt "..."`.

## Sizes and times

Estimates, not measured on this Mac. Training-memory and time figures are inferred; the GGUF sizes are those of the
Ollama library builds of the same models (ollama.com/library/llama3.2/tags and llama3.1/tags).

| Base | Fits in 16 GB (estimate) | Train, 1,000 rows of about 300 tokens (estimate) | Adapter, rank 8 (estimate) | `fused/` and f16 GGUF | Q4_K_M GGUF |
|---|---|---|---|---|---|
| 1B | easily, LoRA or QLoRA | under 15 min | about 11 MB | about 2.5 GB | about 0.8 GB |
| 3B | QLoRA, batch 1 to 2 | 15 to 40 min | about 24 MB | about 6.4 GB | about 2.0 GB |
| 7B to 8B | QLoRA, batch 1, 4 layers, `max_seq_length` 1024: tight | 1 to 2 h | about 42 MB | about 16 GB | about 4.9 GB |

The only official speed figure is mlx-lm's own: about 250 tokens a second for Mistral 7B on an M1 Max with 32 GB
(batch 1, 4 layers). The M1 Mac mini is slower. Each run's manifest records what it took: `timings`, the tokens a
second and the peak memory footprint (`/usr/bin/time -l`). For a 3B run, keep about 15 GB of disk free for
`fused/`, the f16 GGUF and the copy Ollama makes.

If training is slow while memory is free, mlx-lm's README suggests raising the GPU's wired-memory limit:
`sudo sysctl iogpu.wired_limit_mb=<MB>` (larger than the model, smaller than the memory; it resets at reboot).

## Where things are

```
~/ai-router/finetune/runs/<name>/
  data/            train/valid/test.jsonl as trained on
  lora.yaml        the config as trained with
  adapters/        adapters.safetensors, adapter_config.json, checkpoints every save_every steps
  fused/           base + adapter, 16-bit safetensors (mlx_lm.fuse)
  gguf/            model-<quant>.gguf, Modelfile
  train.log, fuse.log, gguf.log, quantize.log
  manifest.json
```

`manifest.json` (written by `manifest.py`, standard library only) holds: the base model and its commit, each data
file's form, rows, bytes and sha256, the config's sha256, the hyperparameters mlx-lm used (from
`adapter_config.json`), the method (`lora`, `qlora`, `dora`, `full`), the last train and validation loss, the trained
tokens, the mlx-lm, mlx and Python versions, the time each step took, and each artifact (`adapter`, `fused`, `gguf`)
with its path, bytes, sha256, format, quant and the copies made of it. A directory's sha256 is that of its file list;
the same number comes from:

```sh
cd adapters && find . -type f ! -name .DS_Store | sed 's#^\./##' | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256
```

For the adapter, `ft.sh` hashes only `adapters.safetensors` and `adapter_config.json`, not the checkpoints.

## Backup

Keep the adapter (small) and the data; the GGUF can be rebuilt from them with the same base commit, but keeping it
saves the rebuild. `fused/` need not be kept. Record each copy, so that `register` points the gateway at it:

**Cloudflare R2.** Wrangler uploads files up to 315 MB, one at a time: enough for the adapter and the data. For the
GGUF use rclone (an `r2` remote: `type = s3`, `provider = Cloudflare`, `endpoint =
https://<account id>.r2.cloudflarestorage.com`, an R2 API token's keys).

```sh
cd ~/ai-router/finetune/runs/support
npx wrangler r2 object put ai-router-models/ft/support/adapters.safetensors --file adapters/adapters.safetensors --remote
npx wrangler r2 object put ai-router-models/ft/support/adapter_config.json --file adapters/adapter_config.json --remote
npx wrangler r2 object put ai-router-models/ft/support/manifest.json --file manifest.json --remote
rclone copy gguf/model-Q4_K_M.gguf r2:ai-router-models/ft/support/ --s3-upload-cutoff=100M --s3-chunk-size=100M
/usr/bin/python3 -I ~/ai-router/mac/finetune/manifest.py backup . --kind adapter --uri r2://ai-router-models/ft/support/
/usr/bin/python3 -I ~/ai-router/mac/finetune/manifest.py backup . --kind gguf --uri r2://ai-router-models/ft/support/model-Q4_K_M.gguf
```

Datasets by content: `r2://ai-router-models/datasets/<sha256>.jsonl`, with the sha256 from `ft.sh check`.

**A private Hugging Face repo.** `hf` comes with the venv (huggingface_hub).

```sh
hf=~/ai-router/finetune/venv/bin/hf
$hf auth login
$hf repos create <you>/ft-support --repo-type model --private
$hf upload <you>/ft-support adapters/adapters.safetensors adapter/adapters.safetensors
$hf upload <you>/ft-support adapters/adapter_config.json adapter/adapter_config.json
$hf upload <you>/ft-support gguf/model-Q4_K_M.gguf gguf/model-Q4_K_M.gguf
$hf upload <you>/ft-support manifest.json manifest.json
/usr/bin/python3 -I ~/ai-router/mac/finetune/manifest.py backup . --kind gguf --uri hf://<you>/ft-support/gguf/model-Q4_K_M.gguf
```

The adapter is in MLX's layout, not PEFT's: it loads with mlx-lm (`--adapter-path`) on the same base, not with
`peft` or `convert_lora_to_gguf.py`.

## From the gateway

The Ollama custom provider `local` (`http://host.docker.internal:11434/v1`, README.md, Local models and voices on the
Mac) serves the new model with no change: call it as `local/ft-<name>`, or sync the provider's models in the console
to list it. It works only where the gateway runs in Docker on this Mac.

```sh
curl -s http://localhost:8787/v1/chat/completions -H "Authorization: Bearer <gateway token>" \
  -H 'content-type: application/json' -d '{"model":"local/ft-support","messages":[{"role":"user","content":"Xin chào"}]}'
```

To note where its weights are kept in the gateway (`ft_model`), post the body `ft.sh register` prints:

```sh
mac/finetune/ft.sh register support > /tmp/ft-support.json
curl -s -X POST http://localhost:8787/admin/fine-tuned-models -H "Authorization: Bearer <admin token>" \
  -H 'content-type: application/json' --data @/tmp/ft-support.json
```

The body has `provider` `local`, `model` `ft-<name>`, `kind` `gguf`, the base model with its commit, the training
file's sha256, and the newest backup's URI with the GGUF's sha256, bytes and quant (`file://` until there is a
backup). `manifest.py register <run dir> --kind adapter` gives the adapter's (`ft-<name>@adapter`), as a record only:
nothing serves it.

## Tests

```sh
/usr/bin/python3 -I mac/finetune/test_manifest.py
```
