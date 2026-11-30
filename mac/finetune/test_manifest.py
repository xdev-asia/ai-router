"""manifest.py on made-up runs: needs no model, no mlx-lm, any OS. `/usr/bin/python3 -I mac/finetune/test_manifest.py`."""
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import manifest as M  # noqa: E402

CHAT = {"messages": [{"role": "user", "content": "Xin chào"}, {"role": "assistant", "content": "Chào bạn"}]}
TOOLS = {"messages": [{"role": "user", "content": "weather?"}, {"role": "assistant", "tool_calls": [{"id": "c", "type": "function", "function": {"name": "w", "arguments": "{}"}}]}], "tools": [{"type": "function", "function": {"name": "w"}}]}
COMPLETION = {"prompt": "2+2", "completion": "4"}
TEXT = {"text": "Một câu."}

# What mlx-lm 0.32.2 prints while training, colours and all (cli_ui.py, TrainUI), then /usr/bin/time -l.
LOG = (
    "\x1b[1m  iter   train_loss     tok/s     tokens\x1b[0m\n"
    "  \x1b[38;2;128;128;128m  10\x1b[0m    \x1b[1;32m2.345 ▼\x1b[0m    \x1b[1m  812\x1b[0m    \x1b[38;2;128;128;128m  3.1k\x1b[0m\n"
    "  \x1b[38;2;128;128;128m 200\x1b[0m    \x1b[1;35mval\x1b[0m \x1b[1m1.987\x1b[0m    \x1b[38;2;128;128;128m4.20s\x1b[0m\n"
    "   600    1.234 ▲    1,034    184.5k\n"
    "   600    val 1.456    3.90s\n"
    "train ━━━━ 100% ·   600/600\r\n"
    "      123.45 real       100.00 user        10.00 sys\n"
    "          5368709120  maximum resident set size\n"
    "          9663676416  peak memory footprint\n"
)


def write_jsonl(path, rows, raw_lines=()):
    with open(path, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
        for line in raw_lines:
            f.write(line + "\n")


class Tmp(unittest.TestCase):
    def setUp(self):
        self._t = tempfile.TemporaryDirectory()
        self.tmp = self._t.name

    def tearDown(self):
        self._t.cleanup()

    def data(self, train, valid=None, test=None, raw=()):
        d = os.path.join(self.tmp, "data")
        os.makedirs(d, exist_ok=True)
        write_jsonl(os.path.join(d, "train.jsonl"), train, raw)
        if valid is not None:
            write_jsonl(os.path.join(d, "valid.jsonl"), valid)
        if test is not None:
            write_jsonl(os.path.join(d, "test.jsonl"), test)
        return d

    def run_dir(self):
        r = os.path.join(self.tmp, "runs", "demo")
        os.makedirs(r, exist_ok=True)
        return r


class RowFormat(unittest.TestCase):
    def test_formats_in_mlx_lm_order(self):
        self.assertEqual(M.row_format(CHAT), "chat")
        self.assertEqual(M.row_format(TOOLS), "tools")
        self.assertEqual(M.row_format(COMPLETION), "completion")
        self.assertEqual(M.row_format(TEXT), "text")
        # prompt+completion wins over messages and text, as in create_dataset
        self.assertEqual(M.row_format(dict(COMPLETION, text="x", messages=[])), "completion")

    def test_rejects(self):
        bad = [
            [],
            {"foo": 1},
            {"messages": []},
            {"messages": [{"role": "bot", "content": "x"}]},
            {"messages": [{"role": "user"}]},
            {"messages": [{"role": "user", "content": "x", "tool_calls": []}]},
            {"prompt": "x", "completion": ""},
            {"text": 3},
            dict(CHAT, tools={}),
        ]
        for row in bad:
            with self.assertRaises(M.Invalid, msg=row):
                M.row_format(row)

    def test_mask_prompt(self):
        with self.assertRaises(M.Invalid):
            M.row_format(TEXT, mask_prompt=True)
        with self.assertRaises(M.Invalid):
            M.row_format({"messages": [{"role": "user", "content": "x"}]}, mask_prompt=True)
        self.assertEqual(M.row_format(CHAT, mask_prompt=True), "chat")
        self.assertEqual(M.row_format(COMPLETION, mask_prompt=True), "completion")


class CheckDir(Tmp):
    def test_good_dir(self):
        d = self.data([CHAT] * 3 + [TOOLS], valid=[CHAT], test=[CHAT, CHAT])
        r = M.check_dir(d)
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["warnings"], [])
        t = r["splits"]["train"]
        self.assertEqual((t["format"], t["rows"]), ("tools", 4))
        with open(os.path.join(d, "train.jsonl"), "rb") as f:
            body = f.read()
        self.assertEqual(t["sha256"], hashlib.sha256(body).hexdigest())
        self.assertEqual(t["bytes"], len(body))
        self.assertEqual(r["splits"]["test"]["rows"], 2)

    def test_mixed_and_broken_rows(self):
        d = self.data([CHAT, COMPLETION, TEXT], raw=["", "{not json", '"a string"'])
        r = M.check_dir(d)
        joined = "\n".join(r["errors"])
        self.assertIn("train.jsonl:2: a completion row in a chat file", joined)
        self.assertIn("train.jsonl:3: a text row", joined)
        self.assertIn("train.jsonl:4: empty line", joined)
        self.assertIn("train.jsonl:5: not JSON", joined)
        self.assertIn("train.jsonl:6: not a JSON object", joined)
        self.assertEqual(r["splits"]["train"]["rows"], 3)

    def test_missing_train_and_valid(self):
        d = os.path.join(self.tmp, "empty")
        os.makedirs(d)
        r = M.check_dir(d)
        self.assertTrue(any("train.jsonl is missing" in e for e in r["errors"]))
        self.assertTrue(any("no valid.jsonl" in w for w in r["warnings"]))
        self.assertTrue(M.check_dir(os.path.join(self.tmp, "nope"))["errors"])

    def test_warnings(self):
        d = self.data([CHAT], valid=[CHAT])
        r = M.check_dir(d)
        self.assertTrue(any("same file" in w for w in r["warnings"]))
        d = self.data([CHAT], valid=[COMPLETION])
        self.assertTrue(any("different formats" in w for w in M.check_dir(d)["warnings"]))

    def test_empty_file(self):
        d = self.data([])
        self.assertTrue(any("no rows" in e for e in M.check_dir(d)["errors"]))

    def test_errors_capped(self):
        d = self.data([CHAT], raw=["{"] * 50)
        self.assertEqual(len(M.check_dir(d)["errors"]), M.MAX_ERRORS)


class Log(unittest.TestCase):
    def test_parse(self):
        m = M.parse_train_log(LOG)
        self.assertEqual(m["iter"], 600)
        self.assertEqual(m["train_loss"], 1.234)
        self.assertEqual(m["tokens_per_sec"], 1034)
        self.assertEqual(m["trained_tokens"], 184500)
        self.assertEqual((m["val_iter"], m["val_loss"]), (600, 1.456))
        self.assertEqual(m["peak_memory_bytes"], 9663676416)
        self.assertEqual(m["max_rss_bytes"], 5368709120)

    def test_unknown_shape(self):
        self.assertEqual(M.parse_train_log("Iter 10: Train loss 2.0, It/sec 1.0\nhello\n"), {})


class Quantized(Tmp):
    def test_names_and_local_config(self):
        self.assertTrue(M.quantized_base("mlx-community/Llama-3.2-3B-Instruct-4bit"))
        self.assertTrue(M.quantized_base("mlx-community/Qwen3-1.7B-8bit"))
        self.assertIsNone(M.quantized_base("mlx-community/Llama-3.2-1B-Instruct-bf16"))
        self.assertIsNone(M.quantized_base("meta-llama/Llama-3.2-3B-Instruct"))
        d = os.path.join(self.tmp, "m")
        os.makedirs(d)
        with open(os.path.join(d, "config.json"), "w") as f:
            json.dump({"quantization": {"group_size": 64, "bits": 4}}, f)
        self.assertTrue(M.quantized_base(d))
        with open(os.path.join(d, "config.json"), "w") as f:
            json.dump({"torch_dtype": "bfloat16"}, f)
        self.assertFalse(M.quantized_base(d))


class Run(Tmp):
    def full_run(self):
        d = self.data([CHAT] * 5, valid=[TOOLS])
        run = self.run_dir()
        cfg = os.path.join(self.tmp, "lora.yaml")
        with open(cfg, "w") as f:
            f.write("batch_size: 1\n")
        M.init(run, "demo", "mlx-community/Llama-3.2-3B-Instruct-4bit", d, "abc123", cfg, {"mlx_lm": "0.32.2", "mlx": "0.32.2"})
        ad = os.path.join(run, "adapters")
        os.makedirs(ad)
        with open(os.path.join(ad, "adapters.safetensors"), "wb") as f:
            f.write(b"A" * 100)
        with open(os.path.join(ad, "0000100_adapters.safetensors"), "wb") as f:
            f.write(b"C" * 100)
        with open(os.path.join(ad, "adapter_config.json"), "w") as f:
            json.dump({"fine_tune_type": "lora", "num_layers": 8, "batch_size": 1, "iters": 600, "learning_rate": 1e-5,
                       "lora_parameters": {"rank": 8, "scale": 20.0, "dropout": 0.0}, "model": "x", "data": "y"}, f)
        log = os.path.join(run, "train.log")
        with open(log, "w") as f:
            f.write(LOG)
        M.step(run, "train", 1000, 1600, "ok", log)
        return run, d

    def test_init_records_dataset_and_config(self):
        run, d = self.full_run()
        m = M.load(run)
        self.assertEqual(m["schema"], M.SCHEMA)
        self.assertEqual(m["dataset"]["train"]["rows"], 5)
        self.assertEqual(m["dataset"]["valid"]["format"], "tools")
        self.assertEqual(m["dataset_sha256"], m["dataset"]["train"]["sha256"])
        self.assertTrue(m["dataset"]["train"]["uri"].startswith("file:///"))
        self.assertEqual(len(m["config"]["sha256"]), 64)
        self.assertEqual(m["tools"]["mlx_lm"], "0.32.2")
        self.assertTrue(m["quantized_base"])

    def test_init_refuses_bad_data(self):
        d = self.data([{"x": 1}])
        with self.assertRaises(M.Invalid):
            M.init(self.run_dir(), "demo", "m", d)
        self.assertFalse(os.path.exists(os.path.join(self.run_dir(), "manifest.json")))

    def test_train_step(self):
        run, _ = self.full_run()
        job = M.load(run)["job"]
        self.assertEqual(job["status"], "succeeded")
        self.assertEqual(job["method"], "qlora")
        self.assertEqual(job["hyperparameters"]["lora_parameters"]["rank"], 8)
        self.assertNotIn("model", job["hyperparameters"])
        self.assertEqual(job["trained_tokens"], 184500)
        self.assertEqual(job["metrics"]["val_loss"], 1.456)
        self.assertEqual(M.load(run)["timings"]["train"]["seconds"], 600)
        M.step(run, "train", 2000, 2010, "failed")
        self.assertEqual(M.load(run)["job"]["status"], "failed")

    def test_adapter_tree_hash_matches_shell_recipe(self):
        run, _ = self.full_run()
        a = M.artifact(run, "adapter", os.path.join(run, "adapters"), ["adapters.safetensors", "adapter_config.json"])
        self.assertEqual(a["hash"], "tree")
        self.assertEqual([f["path"] for f in a["files"]], ["adapter_config.json", "adapters.safetensors"])
        listing = "".join("%s  %s\n" % (f["sha256"], f["path"]) for f in a["files"])
        self.assertEqual(a["artifact_sha256"], hashlib.sha256(listing.encode()).hexdigest())
        self.assertEqual(a["artifact_bytes"], sum(f["bytes"] for f in a["files"]))
        self.assertEqual(a["artifact_format"], "mlx-safetensors")
        whole = M.artifact(run, "adapter", os.path.join(run, "adapters"))
        self.assertEqual(len(whole["files"]), 3)  # the checkpoint too, without --include
        if os.path.exists("/usr/bin/shasum"):  # the recipe in manifest.py's docstring gives the same hash
            out = subprocess.run(
                ["/bin/sh", "-c",
                 "cd \"$1\" && find . -type f ! -name .DS_Store | sed 's#^\\./##' | LC_ALL=C sort | xargs shasum -a 256 | shasum -a 256",
                 "sh", os.path.join(run, "adapters")],
                check=True, stdout=subprocess.PIPE, universal_newlines=True)
            self.assertEqual(out.stdout.split()[0], whole["artifact_sha256"])

    def test_missing_include(self):
        run, _ = self.full_run()
        with self.assertRaises(M.Invalid):
            M.artifact(run, "adapter", os.path.join(run, "adapters"), ["nope.safetensors"])
        with self.assertRaises(M.Invalid):
            M.artifact(run, "gguf", os.path.join(run, "gguf", "x.gguf"))

    def test_fused_dtype_and_gguf_file(self):
        run, _ = self.full_run()
        fused = os.path.join(run, "fused")
        os.makedirs(fused)
        with open(os.path.join(fused, "config.json"), "w") as f:
            json.dump({"torch_dtype": "bfloat16"}, f)
        with open(os.path.join(fused, "model.safetensors"), "wb") as f:
            f.write(b"F" * 10)
        with open(os.path.join(fused, ".DS_Store"), "wb") as f:
            f.write(b"junk")
        a = M.artifact(run, "fused", fused)
        self.assertEqual(a["quant"], "bfloat16")
        self.assertEqual(len(a["files"]), 2)
        g = os.path.join(run, "gguf")
        os.makedirs(g)
        p = os.path.join(g, "model-Q4_K_M.gguf")
        with open(p, "wb") as f:
            f.write(b"GGUF" + b"\0" * 60)
        a = M.artifact(run, "gguf", p, quant="Q4_K_M")
        self.assertEqual(a["hash"], "file")
        self.assertNotIn("files", a)
        self.assertEqual(a["artifact_sha256"], hashlib.sha256(b"GGUF" + b"\0" * 60).hexdigest())
        self.assertEqual(a["artifact_bytes"], 64)

    def gguf(self, run, content=b"GGUF1"):
        g = os.path.join(run, "gguf")
        os.makedirs(g, exist_ok=True)
        p = os.path.join(g, "model-Q4_K_M.gguf")
        with open(p, "wb") as f:
            f.write(content)
        return M.artifact(run, "gguf", p, quant="Q4_K_M")

    def test_register_body(self):
        run, _ = self.full_run()
        self.gguf(run)
        M.ollama(run, "ft-demo", "0.40.19")
        m = M.load(run)
        self.assertEqual(m["ollama"]["gateway_model"], "local/ft-demo")
        b = M.register_body(m)
        self.assertEqual(set(b), {"provider", "model", "base_model", "kind", "dataset_sha256", "artifact_uri",
                                  "artifact_sha256", "artifact_bytes", "artifact_format", "quant", "notes"})
        self.assertEqual((b["provider"], b["model"], b["kind"], b["quant"]), ("local", "ft-demo", "gguf", "Q4_K_M"))
        self.assertEqual(b["base_model"], "mlx-community/Llama-3.2-3B-Instruct-4bit@abc123")
        self.assertTrue(b["artifact_uri"].startswith("file:///"))
        self.assertRegex(b["artifact_uri"], M.URI)
        self.assertIn("qlora", b["notes"])
        self.assertIn("val loss 1.456", b["notes"])
        # the model name passes the gateway's check
        self.assertRegex(b["model"], r"^[A-Za-z0-9._:/@+-]+$")

    def test_backups(self):
        run, _ = self.full_run()
        self.gguf(run)
        M.backup(run, "gguf", "r2://ai-router-models/ft/demo/model-Q4_K_M.gguf")
        M.backup(run, "gguf", "hf://me/ft-demo")
        M.backup(run, "gguf", "r2://ai-router-models/ft/demo/model-Q4_K_M.gguf")  # again: moves to newest
        a = M.load(run)["artifacts"]["gguf"]
        self.assertEqual([x["uri"] for x in a["backups"]], ["hf://me/ft-demo", "r2://ai-router-models/ft/demo/model-Q4_K_M.gguf"])
        self.assertEqual(M.register_body(M.load(run))["artifact_uri"], "r2://ai-router-models/ft/demo/model-Q4_K_M.gguf")
        # same bytes again keep the backups; new bytes drop them
        self.gguf(run)
        self.assertEqual(len(M.load(run)["artifacts"]["gguf"]["backups"]), 2)
        self.gguf(run, b"GGUF2")
        self.assertEqual(M.load(run)["artifacts"]["gguf"]["backups"], [])
        with self.assertRaises(M.Invalid):
            M.backup(run, "gguf", "ftp://x")
        with self.assertRaises(M.Invalid):
            M.backup(run, "fused", "r2://x/y")

    def test_register_adapter_name(self):
        run, _ = self.full_run()
        M.artifact(run, "adapter", os.path.join(run, "adapters"), ["adapters.safetensors", "adapter_config.json"])
        b = M.register_body(M.load(run), "adapter")
        self.assertEqual((b["model"], b["kind"]), ("ft-demo@adapter", "adapter"))
        with self.assertRaises(M.Invalid):
            M.register_body(M.load(run), "gguf")


class Cli(Tmp):
    def call(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = M.main(list(argv))
        return rc, out.getvalue(), err.getvalue()

    def test_check(self):
        d = self.data([CHAT, CHAT], valid=[CHAT, TOOLS])
        rc, out, err = self.call("check", d)
        self.assertEqual(rc, 0, err)
        self.assertIn("train  chat", out)
        rc, out, _ = self.call("check", d, "--json")
        self.assertEqual(json.loads(out)["splits"]["valid"]["format"], "tools")
        d = self.data([TEXT])
        rc, _, err = self.call("check", d, "--mask-prompt")
        self.assertEqual(rc, 1)
        self.assertIn("mask_prompt", err)

    def test_flow(self):
        d = self.data([COMPLETION] * 2)
        run = self.run_dir()
        self.assertEqual(self.call("init", run, "--name", "demo", "--base-model", "m-4bit", "--data", d, "--tool", "mlx_lm=0.32.2")[0], 0)
        rc, out, _ = self.call("get", run, "base_model")
        self.assertEqual((rc, out.strip()), (0, "m-4bit"))
        rc, out, _ = self.call("get", run, "dataset.train.rows")
        self.assertEqual(out.strip(), "2")
        rc, _, err = self.call("get", run, "nope.key")
        self.assertEqual(rc, 1)
        self.assertEqual(self.call("step", run, "fuse", "--started", "5", "--finished", "9")[0], 0)
        p = os.path.join(run, "m.gguf")
        with open(p, "wb") as f:
            f.write(b"x")
        rc, out, _ = self.call("artifact", run, "--kind", "gguf", "--path", p, "--quant", "Q8_0")
        self.assertEqual(rc, 0)
        self.assertIn("1 bytes", out)
        self.assertEqual(self.call("ollama", run, "--model", "ft-demo")[0], 0)
        rc, out, _ = self.call("register", run)
        self.assertEqual(json.loads(out)["model"], "ft-demo")
        rc, out, _ = self.call("show", run)
        self.assertEqual(json.loads(out)["timings"]["fuse"]["seconds"], 4)
        self.assertEqual(self.call("show", os.path.join(self.tmp, "none"))[0], 1)

    def test_script_runs_isolated(self):
        d = self.data([CHAT])
        r = subprocess.run([sys.executable, "-I", os.path.join(HERE, "manifest.py"), "check", d],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
