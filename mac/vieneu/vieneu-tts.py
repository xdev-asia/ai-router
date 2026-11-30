"""
vieneu-tts: an OpenAI-compatible /v1/audio/speech on top of VieNeu-TTS v3 Turbo (Vietnamese, 48 kHz), on the CPU
through ONNX Runtime. Same API shape and limits as ../mac-tts.py.

  GET  /v1/models          {"object":"list","data":[{"id":"vieneu-v3-turbo",...}]}
  GET  /v1/voices          the preset voices and the cloned ones
  POST /v1/audio/speech    {model, input, voice?, response_format?, speed?} -> audio bytes

`voice` is a VieNeu voice name, matched without case or Vietnamese marks ("hai dang" is "Hải Đăng"). None, or an
OpenAI voice name ("alloy"), means the default voice. Any other unknown name is a 400.
Cloned voices: each audio file in VIENEU_TTS_VOICES_DIR (3-8 s, one speaker) is enrolled at start under its file
name without the extension. Restart the daemon after adding one.

VieNeu's own server (`python -m apps.openai_speech`) answers only wav and pcm, takes only its own voice names and
ignores `speed`; ai-router clients ask for mp3 (Clip Studio) and OpenAI voice names. This wrapper calls the
`vieneu` library in-process and encodes with ffmpeg. Runs with the venv's Python (install.sh); listens on 127.0.0.1.
The first start downloads the model from Hugging Face (about 640 MB) into ~/.cache/huggingface.
"""
import json
import os
import re
import subprocess
import tempfile
import threading
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("VIENEU_TTS_HOST", "127.0.0.1")
PORT = int(os.environ.get("VIENEU_TTS_PORT", "8796"))
FFMPEG = os.environ.get("VIENEU_TTS_FFMPEG", "/opt/homebrew/bin/ffmpeg")
MODEL_REPO = os.environ.get("VIENEU_TTS_MODEL", "pnnbao-ump/VieNeu-TTS-v3-Turbo")
BACKEND = os.environ.get("VIENEU_TTS_BACKEND", "onnx")  # onnx (CPU) | pytorch (a fine-tuned model)
DEVICE = os.environ.get("VIENEU_TTS_DEVICE", "cpu")
PRECISION = os.environ.get("VIENEU_TTS_PRECISION", "fp32")  # int8 needs x86 VNNI, see README
THREADS = int(os.environ.get("VIENEU_TTS_THREADS", "0"))
DEFAULT_VOICE = os.environ.get("VIENEU_TTS_VOICE", "")  # empty: the model's default (Hải Đăng in vieneu 3.8.5)
VOICES_DIR = os.environ.get("VIENEU_TTS_VOICES_DIR", os.path.expanduser("~/ai-router/vieneu/voices"))
MODEL_ID = "vieneu-v3-turbo"
MAX_INPUT = 4096
MAX_BODY = 64 * 1024
TIMEOUT_S = 120
BUSY = threading.BoundedSemaphore(1)  # the CPU engine runs one synthesis in real time, not two

OPENAI_VOICES = {"alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse", "marin", "cedar"}
CLIP_EXTS = (".wav", ".mp3", ".flac", ".m4a", ".ogg")
VOICE_NAME = re.compile(r"[^\W_][\w .\-]{0,63}")

FORMATS = {
    "mp3": ("audio/mpeg", ["-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3"]),
    "wav": ("audio/wav", ["-c:a", "pcm_s16le", "-f", "wav"]),
    "aac": ("audio/aac", ["-c:a", "aac", "-b:a", "128k", "-f", "adts"]),
    "opus": ("audio/ogg", ["-c:a", "libopus", "-b:a", "64k", "-ar", "48000", "-f", "ogg"]),
    "flac": ("audio/flac", ["-c:a", "flac", "-f", "flac"]),
    "pcm": ("audio/pcm", ["-c:a", "pcm_s16le", "-ar", "24000", "-f", "s16le"]),
}

TTS = None
VOICES = {}  # key() of a name or alias -> the name VieNeu knows
DEFAULT = None


def key(name):
    """Lower case, no Vietnamese marks, single spaces: "Hải  Đăng" -> "hai dang"."""
    s = unicodedata.normalize("NFD", name.replace("Đ", "D").replace("đ", "d"))
    return " ".join("".join(c for c in s if not unicodedata.combining(c)).lower().split())


def load_engine():
    from vieneu import Vieneu

    kw = dict(backbone_repo=MODEL_REPO, backend=BACKEND, device=DEVICE, threads=THREADS)
    if BACKEND == "onnx":
        kw["precision"] = PRECISION
    else:
        kw["dtype"] = "float32"
    return Vieneu(mode="v3turbo", **kw)


def enroll(tts, folder):
    """Each clip in `folder` becomes a voice named after the file. A bad clip is skipped, not fatal."""
    if not os.path.isdir(folder):
        return []
    added = []
    builtin = {key(n) for _, n in tts.list_preset_voices()}
    for f in sorted(os.listdir(folder)):
        name, ext = os.path.splitext(f)
        name = unicodedata.normalize("NFC", name)  # macOS file names are NFD
        if ext.lower() not in CLIP_EXTS:
            continue
        if not VOICE_NAME.fullmatch(name) or key(name) in builtin:
            print("skipped voice file %r: the name must be 1-64 letters, digits, spaces, '.', '-' or '_', and not a preset's" % f, flush=True)
            continue
        try:
            tts.add_voice(name, os.path.join(folder, f), denoise=True, description="cloned")
        except Exception as e:  # noqa: BLE001
            print("skipped voice file %r: %s" % (f, e), flush=True)
            continue
        added.append(name)
    return added


def init(tts, voices_dir=VOICES_DIR, default_voice=DEFAULT_VOICE):
    global TTS, VOICES, DEFAULT
    added = enroll(tts, voices_dir)
    names = [n for _, n in tts.list_preset_voices()]
    voices = {}
    for alias, target in getattr(tts, "_voice_aliases", {}).items():  # old names VieNeu still answers to
        voices[key(alias)] = target
    for n in names:  # a real name wins over an alias
        voices[key(n)] = n
    TTS, VOICES = tts, voices
    DEFAULT = voices.get(key(default_voice)) if default_voice else None
    if default_voice and DEFAULT is None:
        print("VIENEU_TTS_VOICE %r is not a voice; using the model's default" % default_voice, flush=True)
    return names, added


def pick_voice(model, voice):
    """(name or None for the default, error message or None)."""
    if isinstance(voice, str) and voice.strip():
        v = voice.strip()
        if v.lower() in OPENAI_VOICES:
            return DEFAULT, None
        if key(v) in VOICES:
            return VOICES[key(v)], None
        return None, "voice: %r is not a VieNeu voice (GET /v1/voices)" % v
    if isinstance(model, str) and key(model) in VOICES:
        return VOICES[key(model)], None
    return DEFAULT, None


def atempo(speed):
    """ffmpeg atempo filters for `speed` (0.25 to 4), each factor within 0.5 to 2."""
    parts = []
    while speed > 2:
        parts.append(2.0)
        speed /= 2
    while speed < 0.5:
        parts.append(0.5)
        speed /= 0.5
    parts.append(speed)
    return ",".join("atempo=%s" % round(p, 4) for p in parts)


def synthesize(text, voice, speed, fmt):
    audio = TTS.infer(text, voice=voice)
    if len(audio) == 0:
        raise ValueError("input: nothing to speak")
    with tempfile.TemporaryDirectory(prefix="vieneu-tts-") as d:
        wav = os.path.join(d, "out.wav")
        TTS.save(audio, wav)
        cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-i", wav, "-ac", "1"]
        if speed != 1:
            cmd += ["-filter:a", atempo(speed)]
        _, codec = FORMATS[fmt]
        return subprocess.run([*cmd, *codec, "pipe:1"], check=True, capture_output=True, timeout=TIMEOUT_S).stdout


class Handler(BaseHTTPRequestHandler):
    server_version = "vieneu-tts/1"

    def log_message(self, fmt, *args):  # no request text in the log
        print("%s %s" % (self.command, self.path), flush=True)

    def send_json(self, status, body):
        data = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def error(self, status, message, code=None):
        self.send_json(status, {"error": {"message": message, "type": "invalid_request_error" if status < 500 else "api_error", "code": code}})

    def do_GET(self):
        path = self.path.rstrip("/")
        if path in ("/v1/models", "/models"):
            return self.send_json(200, {"object": "list", "data": [{"id": MODEL_ID, "object": "model", "owned_by": "vieneu"}]})
        if path in ("/v1/voices", "/voices"):
            data = [{"id": n, "name": label, "default": n == DEFAULT} for label, n in TTS.list_preset_voices()]
            return self.send_json(200, {"object": "list", "data": data})
        if path == "/health":
            return self.send_json(200, {"ok": True})
        self.error(404, "not found", "not_found")

    def do_POST(self):
        if self.path.rstrip("/") not in ("/v1/audio/speech", "/audio/speech"):
            return self.error(404, "not found", "not_found")
        n = int(self.headers.get("content-length") or 0)
        if n <= 0 or n > MAX_BODY:
            return self.error(400, "body: a JSON object of at most 64 KB")
        try:
            body = json.loads(self.rfile.read(n))
        except ValueError:
            return self.error(400, "body must be JSON")
        if not isinstance(body, dict):
            return self.error(400, "body must be a JSON object")
        text = body.get("input")
        if not isinstance(text, str) or not text.strip():
            return self.error(400, "input: the text to speak")
        if len(text) > MAX_INPUT:
            return self.error(400, "input: at most %d characters" % MAX_INPUT)
        fmt = body.get("response_format") or "mp3"
        if fmt not in FORMATS:
            return self.error(400, "response_format: one of " + ", ".join(FORMATS))
        speed = body.get("speed", 1)
        if not isinstance(speed, (int, float)) or isinstance(speed, bool) or not 0.25 <= speed <= 4:
            return self.error(400, "speed: 0.25 to 4")
        voice, bad = pick_voice(body.get("model"), body.get("voice"))
        if bad:
            return self.error(400, bad)
        if not BUSY.acquire(timeout=60):
            return self.error(429, "busy, try again", "rate_limit")
        try:
            audio = synthesize(text, voice, float(speed), fmt)
        except ValueError as e:
            return self.error(400, str(e))
        except subprocess.TimeoutExpired:
            return self.error(504, "encoding took too long", "timeout")
        except subprocess.CalledProcessError as e:
            return self.error(500, "encoding failed: " + (e.stderr or b"").decode("utf-8", "replace")[-300:])
        except Exception as e:  # noqa: BLE001 - the engine's own errors
            return self.error(500, "speech failed: " + str(e)[-300:])
        finally:
            BUSY.release()
        self.send_response(200)
        self.send_header("content-type", FORMATS[fmt][0])
        self.send_header("content-length", str(len(audio)))
        self.end_headers()
        self.wfile.write(audio)


if __name__ == "__main__":
    print("vieneu-tts: loading %s (backend %s, %s)" % (MODEL_REPO, BACKEND, PRECISION if BACKEND == "onnx" else DEVICE), flush=True)
    engine = load_engine()
    names, added = init(engine)
    engine.infer("Xin chào.", voice=DEFAULT)  # warm-up, so the first client does not pay for it
    print("vieneu-tts on %s:%d, %d voices (cloned: %s), default %s" % (HOST, PORT, len(names), ", ".join(added) or "none", DEFAULT or "the model's"), flush=True)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
