# vieneu-tts

A Vietnamese voice on the Mac mini: [VieNeu-TTS](https://github.com/pnnbao97/VieNeu-TTS) v3 Turbo (Apache-2.0: code,
weights, preset voices and the MOSS-Audio-Tokenizer-Nano codec) behind the same `/v1/audio/speech` as
[mac-tts](../mac-tts.py). It runs on the CPU through ONNX Runtime, torch-free, at 48 kHz. The official repo's own
server, `python -m apps.openai_speech`, answers only `wav` and `pcm`, takes only its own voice names and ignores
`speed`. [vieneu-tts.py](vieneu-tts.py) calls the `vieneu` library directly and encodes with ffmpeg, so clients of
ai-router can ask for mp3 and an OpenAI voice name, as with mac-tts.

| | |
|---|---|
| Version | `vieneu` 3.8.5, repo tag `v3.8.5` (commit `6566468c`), installed by `uv sync --frozen` |
| Listens | `127.0.0.1:8796`. Log: `~/Library/Logs/vieneu-tts.log` |
| Model | `vieneu-v3-turbo` (`pnnbao-ump/VieNeu-TTS-v3-Turbo`, fp32 ONNX). The first start downloads about 640 MB into `~/.cache/huggingface` |
| Request | `{model, input, voice?, response_format?, speed?}`. `input` up to 4096 characters. Formats mp3 (default), wav, aac, opus, flac, pcm (24 kHz s16le). `speed` 0.25 to 4 (ffmpeg `atempo`) |
| Voices | `GET /v1/voices`. Matched without case or Vietnamese marks: `hai dang` is Hải Đăng. None, or an OpenAI name such as `alloy`, means the default voice. Another unknown name is a 400 |
| Load | One request at a time. The next waits up to 60 s, then gets a 429 |

The 25 preset voices in 3.8.5, with Hải Đăng the default (the editors' picks first):
Adam bựa, Trúc Ly, Thiện Minh, Mai Anh, Hải Đăng, Thùy Dung, Thiền Tâm Đức, Ngọc Huyền, Quang Sơn, Ngọc Trân;
then Minh Đức, Phạm Tuyên, Thái Sơn, Xuân Vĩnh, Thanh Bình, Ngọc Linh, Đoan Trang, Thục Đoan, Minh Triết, Mỹ Duyên,
Quỳnh Anh, Đức Trí, Kim Thanh, Adam, Quốc Tuấn. Older names still work: Minh Quân is Hải Đăng, Anh Khôi is Thiện
Minh, Mạnh Dũng is Quốc Tuấn. The model card says the speakers behind these voices consented to synthetic speech and
that their audio may be used commercially.

## Install

```sh
brew install uv ffmpeg
sudo mac/install.sh vieneu          # vieneu/install.sh as you, then the launchd daemon
tail -f ~/Library/Logs/vieneu-tts.log   # wait for "vieneu-tts on 127.0.0.1:8796"
curl -s 127.0.0.1:8796/v1/audio/speech -H 'content-type: application/json' \
  -d '{"model":"vieneu-v3-turbo","input":"Xin chào, đây là giọng đọc tiếng Việt.","voice":"Mai Anh"}' -o /tmp/vieneu.mp3
```

Then in the console, Providers, add a custom provider `vieneu`, format OpenAI, base
`http://host.docker.internal:8796/v1`, with a connection of any key, and sync its models. Call `vieneu/vieneu-v3-turbo`.
In Clip Studio: `tts_model: vieneu/vieneu-v3-turbo`, `voice: Mai Anh`.

`sudo mac/install.sh vieneu` again after pulling a new `vieneu-tts.py`. To move to a newer VieNeu, change `TAG` and
`COMMIT` in [install.sh](install.sh), read the upstream changes (voice names, API), and run the tests:
`/usr/bin/python3 -I -m unittest discover -s mac/vieneu`.

Settings are environment variables in [the plist](asia.xdev.vieneu-tts.plist): `VIENEU_TTS_VOICE` (default voice),
`VIENEU_TTS_PRECISION` (`fp32`; upstream says `int8` needs an x86 CPU with VNNI and can garble audio elsewhere, so
leave it on Apple silicon), `VIENEU_TTS_THREADS` (0: the engine's choice), `VIENEU_TTS_MODEL`, `VIENEU_TTS_BACKEND`,
`VIENEU_TTS_DEVICE` (for a fine-tuned model, below).

## Clone a voice

Clone only a voice you have the right to use: your own, or that of someone who agreed in writing to a synthetic copy
of their voice and to what it will say. Upstream says the same: its consent covers the preset voices only. Do not
clone a public figure, and do not make audio that passes as something the person said.

1. Record 3 to 8 seconds of one person speaking, clean, no music or echo. VieNeu removes noise and trims to 8 s itself.
2. Save it as `~/ai-router/vieneu/voices/<Name>.wav` (or `.mp3`, `.flac`, `.m4a`, `.ogg`). The file name is the
   voice name: letters, digits, spaces, `.`, `-`, `_`, at most 64, and not a preset's name.
3. `sudo launchctl kickstart -k system/asia.xdev.vieneu-tts`. The log lists the cloned voices, or why a clip was
   skipped.
4. Call it like a preset: `"voice": "<Name>"`.

Delete the file and restart to remove the voice. Clips stay on the Mac; nothing is uploaded.

## Fine-tune (LoRA) on a rented GPU

Clone first. Fine-tune only when a clone does not match closely enough, or for one reading style. From upstream's
[finetune/README.md](https://github.com/pnnbao97/VieNeu-TTS/blob/v3.8.5/finetune/README.md):

- One LoRA is one voice. 10 to 30 minutes of clean audio from one speaker, 100 to 300 different sentences, each clip
  3 to 15 s, its text exact (punctuation included). Same consent rule as cloning.
- Training needs a CUDA GPU (`train_lora.py` stops without one); about 6 GB of VRAM with the defaults (rank 16,
  batch 4 × 4, 3 epochs, bf16). The Mac cannot train.

Upstream names no cloud. The cheapest path it documents is one consumer GPU with about 6 GB, so rent the smallest
CUDA instance by the hour. bf16 needs an Ampere or newer card (RTX 30xx, A10, L4); on an older one such as a T4, add
`--no-bf16`, which needs more VRAM.

```sh
# on the GPU machine
git clone --depth 1 --branch v3.8.5 https://github.com/pnnbao97/VieNeu-TTS.git && cd VieNeu-TTS
uv sync --extra finetune
# finetune/dataset/metadata.csv: one "file_name|text" line per clip; the clips in finetune/dataset/raw_audio/
uv run python finetune/prepare_dataset.py --dataset-dir finetune/dataset      # CPU: phonemes, codec codes, speaker embedding
uv run python finetune/train_lora.py --data finetune/dataset/train.parquet --run my_voice --merge
uv run python finetune/make_voice.py --audio ref.wav --name "Giọng của tôi" --gender female --default \
  --description "Nữ · Bắc" --out finetune/output/my_voice/merged                 # packs the voice into the model
tar czf my_voice.tgz -C finetune/output/my_voice merged                         # copy this back, then stop the instance
```

Watch `acc_cb0` in the log: upstream says it starts at 0.2 to 0.4 and rises; near 0 means the text or the audio is
wrong. Keep evaluation on and stop when the eval loss stops falling.

## Serve a fine-tuned model

Upstream: the merged model runs on PyTorch; the CPU/ONNX path uses the base model's exported graphs and does not
load a fine-tune yet. So on the Mac it runs on PyTorch on the CPU, which upstream neither documents nor measures for
macOS: expect it to be slower than the ONNX path, and check it before relying on it.

```sh
# as the daemon's user: add torch 2.8.0 (macOS wheel from PyPI) to the venv
cd ~/ai-router/vieneu/VieNeu-TTS && UV_PROJECT_ENVIRONMENT=~/ai-router/vieneu/venv uv sync --frozen --managed-python --extra cuda
mkdir -p ~/ai-router/vieneu/models && tar xzf my_voice.tgz -C ~/ai-router/vieneu/models
```

Then add to the plist's `EnvironmentVariables` `VIENEU_TTS_MODEL` = `__HOME__/ai-router/vieneu/models/merged`,
`VIENEU_TTS_BACKEND` = `pytorch`, `VIENEU_TTS_DEVICE` = `cpu`, and run `sudo mac/install.sh vieneu`. The packed
voice is the default (`--default` above); preset voices still load but the fine-tune was taught one voice, so use the base model
(the plist without these three) for presets and clones. Going back is removing them and installing again; torch stays in the venv until you run `uv sync --frozen` there without `--extra cuda`.
