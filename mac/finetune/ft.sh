#!/bin/sh
# Fine-tunes a small model on the Mac with mlx-lm (LoRA, QLoRA on a 4-bit base) and serves it through Ollama as
# ft-<name>, which the gateway calls as local/ft-<name>. Steps and sizes: README.md next to this file.
#   mac/finetune/ft.sh setup                                    venv, mlx-lm, llama.cpp (once; again after an upgrade)
#   mac/finetune/ft.sh check <data dir> [config.yaml]           validate train/valid/test.jsonl
#   mac/finetune/ft.sh train <name> <base model> <data dir> [config.yaml]
#   mac/finetune/ft.sh fuse <name>                              adapter + base -> fused/ (dequantized safetensors)
#   mac/finetune/ft.sh gguf <name> [quant]                      fused/ -> gguf/model-<quant>.gguf (default Q4_K_M)
#   mac/finetune/ft.sh ollama <name>                            ollama create ft-<name>
#   mac/finetune/ft.sh all <name> <base model> <data dir> [config.yaml] [quant]
#   mac/finetune/ft.sh register <name>                          print the gateway's POST /admin/fine-tuned-models body
# Runs as the user (no sudo). Everything lands in $FT_HOME (default ~/ai-router/finetune): venv/, convert-venv/,
# llama.cpp/ and runs/<name>/ (data/, adapters/, fused/, gguf/, *.log, manifest.json).
# FT_KEEP_F16=1 keeps the f16 GGUF; FT_MODELFILE_EXTRA=<file> appends lines (TEMPLATE, PARAMETER) to the Modelfile.
set -eu

MLX_LM_VERSION=0.32.2   # PyPI, 2026-10-16
LLAMA_CPP_TAG=v1.1.0    # the tag Homebrew's llama.cpp 1.1.0 is built from
FT_HOME="${FT_HOME:-$HOME/ai-router/finetune}"
here=$(cd "$(dirname "$0")" && pwd)
venv="$FT_HOME/venv"
cvenv="$FT_HOME/convert-venv"
llama="$FT_HOME/llama.cpp"

say() { echo "ft: $*"; }
die() { echo "ft: $*" >&2; exit 1; }
manifest() { /usr/bin/python3 -I "$here/manifest.py" "$@"; }

valid_name() { # an Ollama model name part, and a directory name
  case "$1" in
    ''|[._-]*|*[!a-z0-9._-]*) die "name must be lowercase letters, digits, '.', '_' or '-', got '$1'" ;;
  esac
  [ "${#1}" -le 60 ] || die "name is longer than 60 characters"
}
run_of() { valid_name "$1"; echo "$FT_HOME/runs/$1"; }
need_run() { [ -f "$1/manifest.json" ] || die "no run at $1: train it first"; }
need_venv() { [ -x "$venv/bin/mlx_lm.lora" ] || die "mlx-lm is not set up: $0 setup"; }

pick_python() { # mlx-lm $MLX_LM_VERSION needs Python 3.11 or later; the system one is 3.9
  for p in "${FT_PYTHON:-}" /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.13 /opt/homebrew/bin/python3.11; do
    [ -n "$p" ] && [ -x "$p" ] && "$p" -c 'import sys; sys.exit(sys.version_info < (3, 11))' && { echo "$p"; return 0; }
  done
  return 1
}

quantize_bin() {
  for q in "$(command -v llama-quantize 2>/dev/null || true)" /opt/homebrew/bin/llama-quantize "$llama/build/bin/llama-quantize"; do
    [ -n "$q" ] && [ -x "$q" ] && { echo "$q"; return 0; }
  done
  return 1
}

ollama_bin() {
  for o in "$(command -v ollama 2>/dev/null || true)" /opt/homebrew/opt/ollama/bin/ollama; do
    [ -n "$o" ] && [ -x "$o" ] && { echo "$o"; return 0; }
  done
  return 1
}

mask_flag() { # check the data the way the config will train on it
  if grep -Eq '^[[:space:]]*mask_prompt:[[:space:]]*true' "$1"; then echo --mask-prompt; fi
}

# Runs "$@" with its output on the terminal and in a log; leaves the exit status in $rc (set -e would stop at it).
logged() { # <log> <command...>
  log=$1; shift
  { r=0; "$@" 2>&1 || r=$?; echo "$r" > "$log.rc"; } | tee "$log"
  rc=$(cat "$log.rc"); rm -f "$log.rc"
}

setup() {
  [ "$(uname -s)/$(uname -m)" = Darwin/arm64 ] || die "mlx-lm needs a Mac with Apple silicon"
  command -v brew >/dev/null || die "needs Homebrew (https://brew.sh)"
  py=$(pick_python) || die "needs Python 3.11 or later: brew install python@3.12"
  mkdir -p "$FT_HOME/runs"

  say "mlx-lm $MLX_LM_VERSION in $venv"
  [ -x "$venv/bin/python" ] || "$py" -m venv "$venv"
  "$venv/bin/python" -m pip install -q --upgrade pip
  "$venv/bin/python" -m pip install -q "mlx-lm[train]==$MLX_LM_VERSION"

  # Homebrew's llama.cpp installs llama-quantize but not convert_hf_to_gguf.py (its CMake installs no script), and
  # the script imports conversion/ and gguf-py/ from beside it: it runs from a clone at the same tag. Its pinned
  # transformers (4.57) conflicts with mlx-lm's (>= 5.7), hence a venv of its own.
  brew list llama.cpp >/dev/null 2>&1 || brew install llama.cpp
  have=$(brew list --versions llama.cpp | awk '{print $2}')
  [ "$have" = "${LLAMA_CPP_TAG#v}" ] || say "note: Homebrew has llama.cpp $have, the converter is $LLAMA_CPP_TAG"
  if [ ! -d "$llama/.git" ]; then
    git clone -q --depth 1 --branch "$LLAMA_CPP_TAG" https://github.com/ggml-org/llama.cpp.git "$llama"
  else
    git -C "$llama" fetch -q --depth 1 origin "refs/tags/$LLAMA_CPP_TAG:refs/tags/$LLAMA_CPP_TAG"
    git -C "$llama" checkout -q "$LLAMA_CPP_TAG"
  fi
  say "llama.cpp converter in $cvenv"
  [ -x "$cvenv/bin/python" ] || "$py" -m venv "$cvenv"
  "$cvenv/bin/python" -m pip install -q --upgrade pip
  "$cvenv/bin/python" -m pip install -q -r "$llama/requirements/requirements-convert_hf_to_gguf.txt"

  if ! quantize_bin >/dev/null; then
    say "no llama-quantize from Homebrew: building it from $llama"
    command -v cmake >/dev/null || brew install cmake
    cmake -S "$llama" -B "$llama/build" -DLLAMA_BUILD_TESTS=OFF -DCMAKE_BUILD_TYPE=Release >/dev/null
    cmake --build "$llama/build" --target llama-quantize -j "$(sysctl -n hw.ncpu)"
  fi
  ollama_bin >/dev/null || say "note: no Ollama yet (brew install ollama; sudo mac/install.sh ollama)"

  say "ready: $("$venv/bin/python" -c 'import importlib.metadata as m; print("mlx-lm", m.version("mlx-lm"), "mlx", m.version("mlx"))'), llama-quantize $(quantize_bin)"
}

check() { # <data dir> [config]
  [ $# -ge 1 ] || die "usage: $0 check <data dir> [config.yaml]"
  cfg=${2:-$here/lora.yaml}
  [ -f "$cfg" ] || die "no config at $cfg"
  # shellcheck disable=SC2046 # the flag is one word or none
  manifest check "$1" $(mask_flag "$cfg")
}

base_revision() { # <base model>: the commit of a Hugging Face repo, fetched now so training uses the same files
  [ -d "$1" ] && return 0
  "$venv/bin/python" - "$1" <<'EOF' || true
import os, sys
from huggingface_hub import snapshot_download
# the files mlx-lm reads; a repo's other files (original/, *.gguf, *.bin) are not fetched
path = snapshot_download(sys.argv[1], allow_patterns=["*.json", "*.safetensors", "*.py", "*.model", "*.tiktoken", "*.txt", "*.jinja"])
print(os.path.basename(os.path.realpath(path)))
EOF
}

free_memory() { # unified memory is shared with Ollama and the other daemons
  if o=$(ollama_bin); then
    "$o" ps 2>/dev/null | awk 'NR > 1 && $1 != "" {print $1}' | while read -r m; do
      say "unloading $m from Ollama (a request to it loads it again: keep the gateway quiet while training)"
      "$o" stop "$m" || true
    done
  fi
  gb=$(( $(sysctl -n hw.memsize) / 1073741824 ))
  [ "$gb" -ge 16 ] || say "note: ${gb} GB of memory; lora.yaml is written for 16 GB"
}

train() { # <name> <base model> <data dir> [config]
  [ $# -ge 3 ] || die "usage: $0 train <name> <base model> <data dir> [config.yaml]"
  name=$1 base=$2 data=$3 cfg=${4:-$here/lora.yaml}
  run=$(run_of "$name")
  need_venv
  [ -f "$cfg" ] || die "no config at $cfg"
  [ ! -e "$run/adapters/adapters.safetensors" ] || die "run '$name' is trained already: pick another name, or rm -rf $run"
  # shellcheck disable=SC2046
  manifest check "$data" $(mask_flag "$cfg") || die "fix the data first"

  mkdir -p "$run/data"
  for s in train valid test; do
    if [ -f "$data/$s.jsonl" ]; then cp "$data/$s.jsonl" "$run/data/$s.jsonl"; fi
  done
  cp "$cfg" "$run/lora.yaml"
  say "fetching $base"
  rev=$(base_revision "$base")
  versions=$("$venv/bin/python" -c 'import importlib.metadata as m, platform; print("mlx_lm=%s mlx=%s python=%s" % (m.version("mlx-lm"), m.version("mlx"), platform.python_version()))')
  set -- --name "$name" --base-model "$base" --data "$run/data" --config "$run/lora.yaml"
  if [ -n "$rev" ]; then set -- "$@" --base-revision "$rev"; fi
  for v in $versions; do set -- "$@" --tool "$v"; done
  manifest init "$run" "$@"

  free_memory
  say "training $name on $base (log: $run/train.log)"
  t0=$(date +%s)
  # /usr/bin/time -l adds the peak memory footprint to the log
  logged "$run/train.log" /usr/bin/time -l "$venv/bin/mlx_lm.lora" --config "$run/lora.yaml" --model "$base" \
    --train --data "$run/data" --adapter-path "$run/adapters"
  t1=$(date +%s)
  if [ "$rc" = 0 ]; then st=ok; else st=failed; fi
  manifest step "$run" train --started "$t0" --finished "$t1" --status "$st" --log "$run/train.log"
  [ "$rc" = 0 ] || die "training failed (exit $rc): $run/train.log"
  manifest artifact "$run" --kind adapter --path "$run/adapters" \
    --include adapters.safetensors --include adapter_config.json
  say "try it: $venv/bin/mlx_lm.generate --model $base --adapter-path $run/adapters --prompt 'Xin chào'"
}

fuse() { # <name>
  [ $# -ge 1 ] || die "usage: $0 fuse <name>"
  run=$(run_of "$1"); need_run "$run"; need_venv
  [ -f "$run/adapters/adapters.safetensors" ] || die "no adapter in $run: train first"
  base=$(manifest get "$run" base_model)
  rm -rf "$run/fused"
  say "fusing into $run/fused"
  t0=$(date +%s)
  # --dequantize: llama.cpp's converter reads float weights, not MLX's quantized ones
  logged "$run/fuse.log" "$venv/bin/mlx_lm.fuse" --model "$base" --adapter-path "$run/adapters" \
    --save-path "$run/fused" --dequantize
  t1=$(date +%s)
  if [ "$rc" = 0 ]; then st=ok; else st=failed; fi
  manifest step "$run" fuse --started "$t0" --finished "$t1" --status "$st"
  [ "$rc" = 0 ] || die "fuse failed (exit $rc): $run/fuse.log"
  manifest artifact "$run" --kind fused --path "$run/fused"
}

gguf() { # <name> [quant]
  [ $# -ge 1 ] || die "usage: $0 gguf <name> [quant]"
  run=$(run_of "$1"); need_run "$run"
  quant=$(echo "${2:-Q4_K_M}" | tr '[:lower:]' '[:upper:]')
  case "$quant" in ''|*[!A-Z0-9_]*) die "quant must look like Q4_K_M, Q5_K_M, Q8_0, F16 or BF16" ;; esac
  [ -f "$run/fused/config.json" ] || die "no fused model in $run: $0 fuse $1"
  [ -x "$cvenv/bin/python" ] && [ -f "$llama/convert_hf_to_gguf.py" ] || die "llama.cpp is not set up: $0 setup"
  # the 16-bit GGUF is about the size of fused/, and the quantized one smaller: ask for twice fused/
  need_kb=$(( $(du -sk "$run/fused" | awk '{print $1}') * 2 ))
  free_kb=$(df -k "$run" | awk 'NR == 2 {print $4}')
  [ "$free_kb" -ge "$need_kb" ] || die "needs about $((need_kb / 1048576)) GB free next to $run, has $((free_kb / 1048576)) GB"

  mkdir -p "$run/gguf"
  out="$run/gguf/model-$quant.gguf"
  case "$quant" in F16|BF16) src=$out; srctype=$(echo "$quant" | tr '[:upper:]' '[:lower:]') ;; *) src="$run/gguf/model-F16.gguf"; srctype=f16 ;; esac
  t0=$(date +%s)
  # not with -I: the converter imports conversion/ from its own directory
  logged "$run/gguf.log" "$cvenv/bin/python" "$llama/convert_hf_to_gguf.py" "$run/fused" --outfile "$src" --outtype "$srctype"
  [ "$rc" = 0 ] || die "convert_hf_to_gguf.py failed (exit $rc): $run/gguf.log"
  if [ "$src" != "$out" ]; then
    q=$(quantize_bin) || die "no llama-quantize: $0 setup"
    logged "$run/quantize.log" "$q" "$src" "$out" "$quant"
    [ "$rc" = 0 ] && [ -s "$out" ] || die "llama-quantize failed (exit $rc): $run/quantize.log"
    [ "${FT_KEEP_F16:-0}" = 1 ] || rm -f "$src"
  fi
  t1=$(date +%s)
  manifest step "$run" gguf --started "$t0" --finished "$t1"
  manifest artifact "$run" --kind gguf --path "$out" --quant "$quant"
}

ollama_create() { # <name>
  [ $# -ge 1 ] || die "usage: $0 ollama <name>"
  name=$1; run=$(run_of "$name"); need_run "$run"
  o=$(ollama_bin) || die "Ollama is not installed: brew install ollama; sudo mac/install.sh ollama"
  file=$(manifest get "$run" artifacts.gguf.path 2>/dev/null) || die "no GGUF in $run: $0 gguf $name"
  [ -f "$file" ] || die "$file is gone: $0 gguf $name"
  model="ft-$name"
  # Ollama dropped LoRA ADAPTER lines (PR #14969): the model is the fused, quantized GGUF.
  { echo "FROM $file"; if [ -n "${FT_MODELFILE_EXTRA:-}" ]; then cat "$FT_MODELFILE_EXTRA"; fi; } > "$run/gguf/Modelfile"
  t0=$(date +%s)
  "$o" create "$model" -f "$run/gguf/Modelfile"
  t1=$(date +%s)
  manifest step "$run" ollama --started "$t0" --finished "$t1"
  manifest ollama "$run" --model "$model" --version "$("$o" -v 2>/dev/null | awk '{print $NF}' | tail -n 1)"
  say "created $model: $o run $model 'Xin chào'; from the gateway: local/$model"
}

cmd=${1:-}
[ $# -gt 0 ] && shift
case "$cmd" in
  setup) setup ;;
  check) check "$@" ;;
  train) train "$@" ;;
  fuse) fuse "$@" ;;
  gguf) gguf "$@" ;;
  ollama) ollama_create "$@" ;;
  register) [ $# -ge 1 ] || die "usage: $0 register <name>"; r=$(run_of "$1"); need_run "$r"; manifest register "$r" ;;
  all)
    [ $# -ge 3 ] || die "usage: $0 all <name> <base model> <data dir> [config.yaml] [quant]"
    train "$1" "$2" "$3" "${4:-$here/lora.yaml}"
    fuse "$1"
    gguf "$1" "${5:-Q4_K_M}"
    ollama_create "$1"
    manifest register "$(run_of "$1")" ;;
  *) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 1 ;;
esac
