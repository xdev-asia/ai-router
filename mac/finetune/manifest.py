#!/usr/bin/python3
"""
The record of a fine-tuning run on the Mac (ft.sh): runs/<name>/manifest.json. Standard library only; runs on the
system Python (3.9) with -I, before the training venv exists.

  check <data dir> [--mask-prompt]          validate train/valid/test.jsonl as mlx-lm reads them; print a summary
  init <run dir> --name N --base-model M --data DIR [--base-revision R] [--config YAML] [--tool k=v ...]
  step <run dir> <step> --started T --finished T [--status ok|failed] [--log FILE]
  artifact <run dir> --kind adapter|fused|gguf --path P [--include NAME ...] [--quant Q]
  ollama <run dir> --model ft-<name> [--version V]
  backup <run dir> --kind K --uri r2://...|hf://...|s3://...|https://...
  register <run dir> [--kind gguf] [--provider local]   print the body of POST /admin/fine-tuned-models
  get <run dir> <dotted.key>                 print one value (ft.sh reads the base model with it)
  show <run dir>

The manifest keeps the columns of the gateway's ft_model table (migrations/0032_fine_tuning.sql) for each artifact,
so `register` is a projection of it. A directory artifact (adapter, fused) is hashed as a tree: the sha256 of the
lines "<sha256>  <relative path>\n" of its files, sorted by path in byte order, which is what
  cd <dir> && find . -type f ! -name .DS_Store | sed 's#^\\./##' | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256
prints.
"""
import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time

SCHEMA = "ai-router.ft-run/1"
SPLITS = ("train", "valid", "test")
ROLES = {"system", "user", "assistant", "tool", "developer"}
KINDS = ("adapter", "fused", "gguf")
FORMATS = {"adapter": "mlx-safetensors", "fused": "mlx-safetensors", "gguf": "gguf"}
URI = re.compile(r"^(r2|hf|file|https|s3)://\S{1,500}$")
MAX_ERRORS = 20
# mlx-lm keeps these from the run's arguments in adapters/adapter_config.json; the rest are paths and switches.
HYPER_KEYS = (
    "fine_tune_type", "num_layers", "batch_size", "iters", "learning_rate", "lr_schedule", "max_seq_length",
    "grad_accumulation_steps", "grad_checkpoint", "lora_parameters", "mask_prompt", "optimizer", "optimizer_config",
    "seed", "val_batches", "steps_per_eval", "save_every",
)


class Invalid(Exception):
    pass


def now():
    return int(time.time())


def sha256_file(path, chunk=1 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(chunk)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


# ---------------------------------------------------------------- datasets

def row_format(row, mask_prompt=False):
    """The format mlx-lm (tuner/datasets.py, create_dataset) picks for a row, in its order, or raises Invalid."""
    if not isinstance(row, dict):
        raise Invalid("not a JSON object")
    if "prompt" in row and "completion" in row:
        for k in ("prompt", "completion"):
            if not isinstance(row[k], str) or not row[k].strip():
                raise Invalid('"%s" must be a non-empty string' % k)
        return "completion"
    if "messages" in row:
        msgs = row["messages"]
        if not isinstance(msgs, list) or not msgs:
            raise Invalid('"messages" must be a non-empty list')
        for i, m in enumerate(msgs):
            if not isinstance(m, dict):
                raise Invalid("messages[%d] is not an object" % i)
            if m.get("role") not in ROLES:
                raise Invalid("messages[%d].role must be one of %s" % (i, ", ".join(sorted(ROLES))))
            content, calls = m.get("content"), m.get("tool_calls")
            if calls is not None and (m["role"] != "assistant" or not isinstance(calls, list)):
                raise Invalid("messages[%d].tool_calls must be a list on an assistant message" % i)
            if calls is None and not isinstance(content, (str, list)):
                raise Invalid("messages[%d].content must be a string (or a list of parts)" % i)
        if mask_prompt and msgs[-1]["role"] != "assistant":
            raise Invalid("with mask_prompt the last message is the completion: it must be the assistant's")
        if "tools" in row:
            if not isinstance(row["tools"], list):
                raise Invalid('"tools" must be a list')
            return "tools"
        return "chat"
    if "text" in row:
        if not isinstance(row["text"], str) or not row["text"].strip():
            raise Invalid('"text" must be a non-empty string')
        if mask_prompt:
            raise Invalid("mask_prompt does not work with text rows (mlx-lm refuses it)")
        return "text"
    raise Invalid('no "messages", "prompt"+"completion" or "text" key')


def family(fmt):
    # chat and tools rows are both read by mlx-lm's ChatDataset; completion and text are not interchangeable.
    return "chat" if fmt in ("chat", "tools") else fmt


def check_file(path, mask_prompt=False):
    """Summary of one jsonl file: {format, rows, bytes, sha256, errors}. mlx-lm picks the format from the first row
    and reads every row that way, so a row of another kind is an error here rather than a KeyError mid-run."""
    errors, rows, fmt, kinds = [], 0, None, set()
    with open(path, "rb") as f:
        for n, raw in enumerate(f, 1):
            if not raw.strip():
                errors.append("%s:%d: empty line (mlx-lm reads every line as a row)" % (os.path.basename(path), n))
                continue
            try:
                row = json.loads(raw.decode("utf-8"))
                k = row_format(row, mask_prompt)
            except UnicodeDecodeError:
                errors.append("%s:%d: not UTF-8" % (os.path.basename(path), n))
                continue
            except ValueError as e:
                errors.append("%s:%d: not JSON (%s); one example per line" % (os.path.basename(path), n, e))
                continue
            except Invalid as e:
                errors.append("%s:%d: %s" % (os.path.basename(path), n, e))
                continue
            rows += 1
            kinds.add(k)
            if fmt is None:
                fmt = k
            elif family(k) != family(fmt):
                errors.append("%s:%d: a %s row in a %s file (the first row decides)" % (os.path.basename(path), n, k, fmt))
    if rows == 0 and not errors:
        errors.append("%s: no rows" % os.path.basename(path))
    if fmt in ("chat", "tools") and kinds == {"chat", "tools"}:
        fmt = "tools"
    return {
        "format": fmt,
        "rows": rows,
        "bytes": os.path.getsize(path),
        "sha256": sha256_file(path),
        "errors": errors,
    }


def check_dir(data_dir, mask_prompt=False):
    """{splits: {train: {...}, valid: {...}}, errors: [...], warnings: [...]} for a directory mlx-lm takes as --data."""
    out = {"splits": {}, "errors": [], "warnings": []}
    if not os.path.isdir(data_dir):
        out["errors"].append("%s is not a directory" % data_dir)
        return out
    for split in SPLITS:
        p = os.path.join(data_dir, split + ".jsonl")
        if not os.path.isfile(p):
            continue
        r = check_file(p, mask_prompt)
        out["errors"].extend(r.pop("errors")[:MAX_ERRORS])
        out["splits"][split] = r
    if "train" not in out["splits"]:
        out["errors"].append("train.jsonl is missing (mlx-lm needs it to train)")
    if "valid" not in out["splits"]:
        out["warnings"].append("no valid.jsonl: mlx-lm trains without a validation loss")
    fams = {family(s["format"]) for s in out["splits"].values() if s["format"]}
    if len(fams) > 1:
        out["warnings"].append("the splits are in different formats: %s" % ", ".join(sorted(fams)))
    t, v = out["splits"].get("train"), out["splits"].get("valid")
    if t and v and t["sha256"] == v["sha256"]:
        out["warnings"].append("valid.jsonl is the same file as train.jsonl: its loss says nothing")
    return out


# ---------------------------------------------------------------- manifest file

def path_of(run_dir):
    return os.path.join(run_dir, "manifest.json")


def load(run_dir):
    with open(path_of(run_dir)) as f:
        return json.load(f)


def save(run_dir, m):
    m["updated_at"] = now()
    fd, tmp = tempfile.mkstemp(dir=run_dir, prefix=".manifest.", suffix=".json")
    with os.fdopen(fd, "w") as f:
        json.dump(m, f, indent=2, sort_keys=False)
        f.write("\n")
    os.replace(tmp, path_of(run_dir))


def file_uri(path):
    return "file://" + os.path.abspath(path)


def parse_kv(items):
    out = {}
    for it in items or ():
        if "=" not in it:
            raise SystemExit("expected key=value, got %r" % it)
        k, v = it.split("=", 1)
        out[k.strip()] = v.strip()
    return out


def quantized_base(base_model):
    """True/False when it can be told, else None: a local MLX model says so in config.json; a hub name by its suffix."""
    cfg = os.path.join(base_model, "config.json")
    if os.path.isfile(cfg):
        try:
            with open(cfg) as f:
                c = json.load(f)
            return bool(c.get("quantization") or c.get("quantization_config"))
        except (OSError, ValueError):
            return None
    if re.search(r"(?i)(^|[-_/])([2-8]bit|mxfp4|nvfp4|q[2-8](_k)?(_[ms])?)($|[-_])", base_model):
        return True
    return None


def init(run_dir, name, base_model, data_dir, base_revision=None, config=None, tools=None):
    summary = check_dir(data_dir)
    if summary["errors"]:
        raise Invalid("; ".join(summary["errors"]))
    created = now()
    datasets = {}
    for split, s in summary["splits"].items():
        datasets[split] = dict(s, uri=file_uri(os.path.join(data_dir, split + ".jsonl")))
    m = {
        "schema": SCHEMA,
        "name": name,
        "created_at": created,
        "updated_at": created,
        "base_model": base_model,
        "base_revision": base_revision or None,
        "quantized_base": quantized_base(base_model),
        "dataset": datasets,
        "dataset_sha256": datasets["train"]["sha256"],
        "config": None,
        "job": {
            "provider": "local-mlx",
            "method": None,
            "hyperparameters": None,
            "status": "created",
            "trained_tokens": None,
            "metrics": {},
        },
        "tools": dict(tools or {}),
        "timings": {},
        "artifacts": {},
        "ollama": None,
    }
    if config:
        m["config"] = {"path": os.path.abspath(config), "sha256": sha256_file(config)}
    if os.path.exists(path_of(run_dir)):
        old = load(run_dir)
        m["created_at"] = old.get("created_at", created)
    save(run_dir, m)
    return m


# ---------------------------------------------------------------- training log

ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
# mlx-lm 0.32 (cli_ui.py, TrainUI): "  <iter>    <loss> ▼    <tok/s>    <tokens>k" and "  <iter>    val <loss>    <t>s"
TRAIN_LINE = re.compile(r"^\s*(\d+)\s+(\d+\.\d+)\s+\S\s+([\d,]+)\s+([\d.]+)k\s*$")
VAL_LINE = re.compile(r"^\s*(\d+)\s+val\s+(\d+\.\d+)\s+([\d.]+)s\s*$")
# /usr/bin/time -l on macOS
PEAK_LINE = re.compile(r"^\s*(\d+)\s+peak memory footprint\s*$")
RSS_LINE = re.compile(r"^\s*(\d+)\s+maximum resident set size\s*$")


def parse_train_log(text):
    """Best effort: the last train and val loss, tokens/s and trained tokens mlx-lm printed, and /usr/bin/time -l's
    peak memory. Lines in another shape are skipped; an empty dict means nothing was recognised."""
    out = {}
    for line in ANSI.sub("", text).replace("\r", "\n").splitlines():
        t = TRAIN_LINE.match(line)
        if t:
            out["iter"] = int(t.group(1))
            out["train_loss"] = float(t.group(2))
            out["tokens_per_sec"] = int(t.group(3).replace(",", ""))
            out["trained_tokens"] = int(round(float(t.group(4)) * 1000))
            continue
        v = VAL_LINE.match(line)
        if v:
            out["val_iter"] = int(v.group(1))
            out["val_loss"] = float(v.group(2))
            continue
        p = PEAK_LINE.match(line)
        if p:
            out["peak_memory_bytes"] = int(p.group(1))
            continue
        r = RSS_LINE.match(line)
        if r:
            out["max_rss_bytes"] = int(r.group(1))
    return out


def read_hyperparameters(run_dir):
    p = os.path.join(run_dir, "adapters", "adapter_config.json")
    if not os.path.isfile(p):
        return None
    with open(p) as f:
        cfg = json.load(f)
    return {k: cfg[k] for k in HYPER_KEYS if k in cfg}


def method_of(hyper, quantized):
    t = (hyper or {}).get("fine_tune_type") or "lora"
    if t == "lora" and quantized:
        return "qlora"
    return t


def step(run_dir, name, started, finished, status="ok", log=None):
    m = load(run_dir)
    m["timings"][name] = {"started": started, "finished": finished, "seconds": max(0, finished - started), "status": status}
    if name == "train":
        job = m["job"]
        job["status"] = "succeeded" if status == "ok" else "failed"
        hyper = read_hyperparameters(run_dir)
        if hyper is not None:
            job["hyperparameters"] = hyper
            job["method"] = method_of(hyper, m.get("quantized_base"))
        if log and os.path.isfile(log):
            with open(log, encoding="utf-8", errors="replace") as f:
                metrics = parse_train_log(f.read())
            job["metrics"] = metrics
            job["trained_tokens"] = metrics.get("trained_tokens")
    save(run_dir, m)
    return m


# ---------------------------------------------------------------- artifacts

def tree_files(root, include=None):
    """[(relative path, abs path)] sorted in byte order; `include` limits it to those names (relative paths)."""
    if include:
        found = []
        for rel in include:
            p = os.path.join(root, rel)
            if not os.path.isfile(p):
                raise Invalid("%s is missing" % p)
            found.append((rel.replace(os.sep, "/"), p))
        return sorted(found, key=lambda x: x[0].encode())
    found = []
    for d, dirs, files in os.walk(root):
        dirs.sort()
        for fn in files:
            if fn == ".DS_Store":
                continue
            p = os.path.join(d, fn)
            found.append((os.path.relpath(p, root).replace(os.sep, "/"), p))
    return sorted(found, key=lambda x: x[0].encode())


def hash_artifact(path, include=None):
    """(sha256, bytes, files) of a file, or of a directory as a tree (see the module docstring)."""
    if os.path.isfile(path):
        return sha256_file(path), os.path.getsize(path), None
    if not os.path.isdir(path):
        raise Invalid("%s does not exist" % path)
    files, listing, total = [], [], 0
    for rel, p in tree_files(path, include):
        h, n = sha256_file(p), os.path.getsize(p)
        files.append({"path": rel, "bytes": n, "sha256": h})
        listing.append("%s  %s\n" % (h, rel))
        total += n
    if not files:
        raise Invalid("%s has no files" % path)
    return hashlib.sha256("".join(listing).encode()).hexdigest(), total, files


def fused_dtype(path):
    try:
        with open(os.path.join(path, "config.json")) as f:
            c = json.load(f)
    except (OSError, ValueError):
        return None
    return c.get("torch_dtype") or c.get("dtype")


def artifact(run_dir, kind, path, include=None, quant=None):
    if kind not in KINDS:
        raise Invalid("kind must be one of %s" % ", ".join(KINDS))
    m = load(run_dir)
    sha, size, files = hash_artifact(path, include)
    if kind == "fused" and not quant:
        quant = fused_dtype(path)
    a = {
        "kind": kind,
        "path": os.path.abspath(path),
        "artifact_uri": file_uri(path),
        "artifact_sha256": sha,
        "artifact_bytes": size,
        "artifact_format": FORMATS[kind],
        "quant": quant or None,
        "hash": "tree" if files is not None else "file",
        "created_at": now(),
        "backups": [],
    }
    if files is not None:
        a["files"] = files
    old = m["artifacts"].get(kind)
    if old and old.get("artifact_sha256") == sha:
        a["backups"] = old.get("backups", [])  # same bytes: the copies made of them still hold
    m["artifacts"][kind] = a
    save(run_dir, m)
    return a


def backup(run_dir, kind, uri):
    if not URI.match(uri):
        raise Invalid("uri must start with r2://, hf://, s3://, https:// or file://")
    m = load(run_dir)
    a = m["artifacts"].get(kind)
    if not a:
        raise Invalid("no %s artifact in this run yet" % kind)
    b = [x for x in a.get("backups", []) if x["uri"] != uri]
    b.append({"uri": uri, "at": now()})
    a["backups"] = b
    save(run_dir, m)
    return a


def ollama(run_dir, model, version=None, provider="local"):
    m = load(run_dir)
    m["ollama"] = {"model": model, "gateway_model": "%s/%s" % (provider, model), "version": version or None, "created_at": now()}
    save(run_dir, m)
    return m["ollama"]


def register_body(m, kind="gguf", provider="local"):
    """The body of POST /admin/fine-tuned-models (worker/fine-tuning.ts) for one artifact of the run. The newest
    backup is the artifact_uri when there is one, so the row points at a copy that outlives the Mac's disk."""
    a = m["artifacts"].get(kind)
    if not a:
        raise Invalid("no %s artifact in this run yet" % kind)
    if kind == "gguf" and m.get("ollama"):
        model = m["ollama"]["model"]
    else:
        model = "ft-%s" % m["name"] if kind == "gguf" else "ft-%s@%s" % (m["name"], kind)
    uri = a["backups"][-1]["uri"] if a.get("backups") else a["artifact_uri"]
    job = m.get("job") or {}
    met = job.get("metrics") or {}
    hp = job.get("hyperparameters") or {}
    lp = hp.get("lora_parameters") or {}
    bits = ["mlx-lm %s" % m.get("tools", {}).get("mlx_lm", "?")]
    if job.get("method"):
        bits.append(job["method"])
    if lp.get("rank") is not None:
        bits.append("rank %s" % lp["rank"])
    if hp.get("num_layers") is not None:
        bits.append("%s layers" % hp["num_layers"])
    if hp.get("iters") is not None:
        bits.append("%s iters" % hp["iters"])
    if "train_loss" in met:
        bits.append("train loss %.3f" % met["train_loss"])
    if "val_loss" in met:
        bits.append("val loss %.3f" % met["val_loss"])
    train = m["dataset"].get("train", {})
    bits.append("%s train rows" % train.get("rows", "?"))
    base = m["base_model"] + ("@" + m["base_revision"] if m.get("base_revision") else "")
    return {
        "provider": provider,
        "model": model,
        "base_model": base,
        "kind": kind,
        "dataset_sha256": m.get("dataset_sha256"),
        "artifact_uri": uri,
        "artifact_sha256": a["artifact_sha256"],
        "artifact_bytes": a["artifact_bytes"],
        "artifact_format": a["artifact_format"],
        "quant": a.get("quant"),
        "notes": ("run %s: " % m["name"] + ", ".join(bits))[:1000],
    }


def get(m, key):
    v = m
    for part in key.split("."):
        if not isinstance(v, dict) or part not in v:
            raise Invalid("%s is not in the manifest" % key)
        v = v[part]
    return v


# ---------------------------------------------------------------- CLI

def main(argv=None):
    p = argparse.ArgumentParser(prog="manifest.py", description=__doc__.split("\n\n")[0].strip())
    sub = p.add_subparsers(dest="cmd")
    sub.required = True

    c = sub.add_parser("check")
    c.add_argument("data_dir")
    c.add_argument("--mask-prompt", action="store_true")
    c.add_argument("--json", action="store_true")

    i = sub.add_parser("init")
    i.add_argument("run_dir")
    i.add_argument("--name", required=True)
    i.add_argument("--base-model", required=True)
    i.add_argument("--base-revision")
    i.add_argument("--data", required=True)
    i.add_argument("--config")
    i.add_argument("--tool", action="append", default=[])

    s = sub.add_parser("step")
    s.add_argument("run_dir")
    s.add_argument("step")
    s.add_argument("--started", type=int, required=True)
    s.add_argument("--finished", type=int, required=True)
    s.add_argument("--status", choices=("ok", "failed"), default="ok")
    s.add_argument("--log")

    a = sub.add_parser("artifact")
    a.add_argument("run_dir")
    a.add_argument("--kind", choices=KINDS, required=True)
    a.add_argument("--path", required=True)
    a.add_argument("--include", action="append")
    a.add_argument("--quant")

    o = sub.add_parser("ollama")
    o.add_argument("run_dir")
    o.add_argument("--model", required=True)
    o.add_argument("--version")
    o.add_argument("--provider", default="local")

    b = sub.add_parser("backup")
    b.add_argument("run_dir")
    b.add_argument("--kind", choices=KINDS, required=True)
    b.add_argument("--uri", required=True)

    r = sub.add_parser("register")
    r.add_argument("run_dir")
    r.add_argument("--kind", choices=KINDS, default="gguf")
    r.add_argument("--provider", default="local")

    g = sub.add_parser("get")
    g.add_argument("run_dir")
    g.add_argument("key")

    sh = sub.add_parser("show")
    sh.add_argument("run_dir")

    args = p.parse_args(argv)
    try:
        if args.cmd == "check":
            res = check_dir(args.data_dir, args.mask_prompt)
            if args.json:
                print(json.dumps(res, indent=2))
            else:
                for split, x in res["splits"].items():
                    print("%-6s %-10s %7d rows %11d bytes  sha256 %s" % (split, x["format"] or "-", x["rows"], x["bytes"], x["sha256"]))
                for w in res["warnings"]:
                    print("warning: " + w, file=sys.stderr)
                for e in res["errors"]:
                    print("error: " + e, file=sys.stderr)
            return 1 if res["errors"] else 0
        if args.cmd == "init":
            init(args.run_dir, args.name, args.base_model, args.data, args.base_revision, args.config, parse_kv(args.tool))
        elif args.cmd == "step":
            step(args.run_dir, args.step, args.started, args.finished, args.status, args.log)
        elif args.cmd == "artifact":
            x = artifact(args.run_dir, args.kind, args.path, args.include, args.quant)
            print("%s %s %d bytes sha256 %s" % (args.kind, x["path"], x["artifact_bytes"], x["artifact_sha256"]))
        elif args.cmd == "ollama":
            ollama(args.run_dir, args.model, args.version, args.provider)
        elif args.cmd == "backup":
            backup(args.run_dir, args.kind, args.uri)
        elif args.cmd == "register":
            print(json.dumps(register_body(load(args.run_dir), args.kind, args.provider), indent=2))
        elif args.cmd == "get":
            v = get(load(args.run_dir), args.key)
            print(v if isinstance(v, str) else json.dumps(v))
        elif args.cmd == "show":
            print(json.dumps(load(args.run_dir), indent=2))
    except Invalid as e:
        print("error: %s" % e, file=sys.stderr)
        return 1
    except FileNotFoundError as e:
        print("error: %s" % e, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
