#!/bin/sh
# Sets up VieNeu-TTS v3 Turbo for the vieneu-tts daemon, as the user who will own it (not root):
#   ~/ai-router/vieneu/VieNeu-TTS     the official repo at tag v3.8.5 (the vieneu 3.8.5 release), checked by commit
#   ~/ai-router/vieneu/venv           its locked environment (uv sync --frozen): Python 3.12, ONNX Runtime, no torch
#   ~/ai-router/vieneu/vieneu-tts.py  the server the daemon runs
#   ~/ai-router/vieneu/voices/        reference clips of cloned voices (README.md)
# `sudo mac/install.sh vieneu` runs this, then starts the daemon. Needs: brew install uv ffmpeg; git (xcode-select --install).
# Downloads the repo, uv's Python 3.12 and 82 locked packages (no torch), no model weights: the daemon fetches
# those from Hugging Face on its first start, about 640 MB into ~/.cache/huggingface. Safe to run again.
set -eu
[ "$(id -u)" != 0 ] || { echo "run as the daemon's user, not root (sudo mac/install.sh vieneu does that)" >&2; exit 1; }
TAG=v3.8.5
COMMIT=6566468cf14974807050495036ab75cd041143f7
REPO=https://github.com/pnnbao97/VieNeu-TTS.git
UV=/opt/homebrew/bin/uv
here=$(cd "$(dirname "$0")" && pwd)
base="$HOME/ai-router/vieneu"
src="$base/VieNeu-TTS"

[ -x "$UV" ] || { echo "vieneu needs uv: brew install uv" >&2; exit 1; }
command -v git >/dev/null || { echo "vieneu needs git: xcode-select --install" >&2; exit 1; }
mkdir -p "$base/voices"

if [ "$(git -C "$src" rev-parse HEAD 2>/dev/null || true)" != "$COMMIT" ]; then
  rm -rf "$src.new"
  git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$TAG" "$REPO" "$src.new"
  if [ "$(git -C "$src.new" rev-parse HEAD)" != "$COMMIT" ]; then
    rm -rf "$src.new"
    echo "upstream tag $TAG is no longer commit $COMMIT: read what changed before changing COMMIT" >&2
    exit 1
  fi
  rm -rf "$src" && mv "$src.new" "$src"
fi

# The model card asks for `uv sync`, not pip, on CPU: it "reproduces the locked environment with the optimized ONNX
# Runtime build".
# uv's own Python 3.12, so a brew upgrade cannot pull the interpreter out from under the venv. --inexact keeps torch
# when it was added for a fine-tuned model (README.md).
(cd "$src" && UV_PROJECT_ENVIRONMENT="$base/venv" "$UV" sync --frozen --no-dev --managed-python --inexact --quiet)
install -m 644 "$here/vieneu-tts.py" "$base/vieneu-tts.py"
"$base/venv/bin/python" -I -c 'import importlib.metadata as m, onnxruntime as o; print("vieneu", m.version("vieneu"), "onnxruntime", o.__version__)'
