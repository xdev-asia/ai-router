"""vieneu-tts with a fake VieNeu engine and a fake ffmpeg: standard library only, runs on any OS.
`python3 -m unittest discover -s mac/vieneu`."""
import importlib.util
import json
import os
import stat
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))

FAKE_FFMPEG = """#!/bin/sh
# Answers its arguments and the wav it was given, on stdout.
in=""; prev=""
for a in "$@"; do [ "$prev" = "-i" ] && in="$a"; prev="$a"; done
echo "ffmpeg $*"; cat "$in"
"""

FAILING_FFMPEG = """#!/bin/sh
echo "codec broke" >&2; exit 1
"""


class FakeTTS:
    """The parts of vieneu's V3TurboVieNeuTTS the wrapper uses."""

    def __init__(self, bad_clips=()):
        self.presets = {"Hải Đăng": "⭐ Hải Đăng — Nam · Bắc", "Mai Anh": "⭐ Mai Anh — Nữ · Bắc", "Adam": "Adam — Nam · Nam", "Adam bựa": "⭐ Adam bựa — Nam · Bắc"}
        self._voice_aliases = {"Minh Quân": "Hải Đăng"}
        self.bad_clips = bad_clips
        self.enrolled = []

    def list_preset_voices(self):
        return [(label, n) for n, label in self.presets.items()]

    def add_voice(self, name, path, denoise=True, description=""):
        if os.path.basename(path) in self.bad_clips:
            raise RuntimeError("clip too short")
        self.enrolled.append((name, os.path.basename(path), denoise))
        self.presets[name] = name

    def infer(self, text, voice=None):
        if text == "boom":
            raise RuntimeError("engine broke")
        if text == "...":
            return []
        return ["voice=%s" % (voice or "DEFAULT"), text]

    def save(self, audio, path):
        with open(path, "w", encoding="utf-8") as f:
            f.write("|".join(audio))


def script(d, name, body):
    p = os.path.join(d, name)
    with open(p, "w") as f:
        f.write(body)
    os.chmod(p, os.stat(p).st_mode | stat.S_IEXEC)
    return p


def load(env):
    os.environ.update(env)
    spec = importlib.util.spec_from_file_location("vieneu_tts", os.path.join(HERE, "vieneu-tts.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class VieneuTtsTest(unittest.TestCase):
    def start(self, ffmpeg=FAKE_FFMPEG, clips=(), default_voice="", tts=None):
        self.tmp = tempfile.TemporaryDirectory()
        voices = os.path.join(self.tmp.name, "voices")
        os.mkdir(voices)
        for c in clips:
            open(os.path.join(voices, c), "wb").close()
        self.mod = load({"VIENEU_TTS_FFMPEG": script(self.tmp.name, "ffmpeg", ffmpeg)})
        self.tts = tts or FakeTTS()
        self.names, self.added = self.mod.init(self.tts, voices_dir=voices, default_voice=default_voice)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.mod.Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = "http://127.0.0.1:%d" % self.server.server_address[1]

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def get(self, path):
        with urllib.request.urlopen(self.base + path) as r:
            return json.load(r)

    def post(self, body, path="/v1/audio/speech"):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        req = urllib.request.Request(self.base + path, data=data, headers={"content-type": "application/json", "authorization": "Bearer local"})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.headers.get("content-type"), r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("content-type"), e.read()

    def test_lists_the_model_and_the_voices(self):
        self.start(default_voice="Mai Anh")
        self.assertEqual(self.get("/v1/models")["data"], [{"id": "vieneu-v3-turbo", "object": "model", "owned_by": "vieneu"}])
        voices = self.get("/v1/voices")["data"]
        self.assertEqual([v["id"] for v in voices], ["Hải Đăng", "Mai Anh", "Adam", "Adam bựa"])
        self.assertEqual([v["id"] for v in voices if v["default"]], ["Mai Anh"])
        self.assertEqual(self.get("/health"), {"ok": True})

    def test_speaks_with_the_default_voice_as_mp3_when_the_voice_is_an_openai_name_or_none(self):
        self.start()
        for voice in ("alloy", None, ""):
            status, ctype, body = self.post({"model": "vieneu-v3-turbo", "input": "Xin chào", "voice": voice})
            self.assertEqual((status, ctype), (200, "audio/mpeg"), voice)
            text = body.decode()
            self.assertIn("libmp3lame", text)
            self.assertTrue(text.endswith("voice=DEFAULT|Xin chào"), text)
            self.assertNotIn("atempo", text)

    def test_a_configured_default_voice_is_used_for_openai_names(self):
        self.start(default_voice="mai anh")
        _, _, body = self.post({"model": "vieneu-v3-turbo", "input": "x", "voice": "nova"})
        self.assertTrue(body.decode().endswith("voice=Mai Anh|x"))

    def test_takes_a_voice_without_case_or_vietnamese_marks_and_old_aliases(self):
        self.start()
        for asked, used in [("Hải Đăng", "Hải Đăng"), ("hai dang", "Hải Đăng"), ("HAI  ĐĂNG", "Hải Đăng"), ("Minh Quan", "Hải Đăng"), ("adam bua", "Adam bựa"), ("Adam", "Adam")]:
            _, _, body = self.post({"model": "vieneu-v3-turbo", "input": "x", "voice": asked})
            self.assertTrue(body.decode().endswith("voice=%s|x" % used), (asked, body))

    def test_the_model_may_name_the_voice(self):
        self.start()
        _, _, body = self.post({"model": "mai anh", "input": "x"})
        self.assertTrue(body.decode().endswith("voice=Mai Anh|x"))

    def test_an_unknown_voice_is_a_400_not_a_silent_fallback(self):
        self.start()
        status, _, body = self.post({"model": "vieneu-v3-turbo", "input": "x", "voice": "Giọng lạ"})
        self.assertEqual(status, 400)
        self.assertIn("/v1/voices", json.loads(body)["error"]["message"])

    def test_enrolls_the_clips_in_the_voices_folder_and_skips_bad_ones(self):
        tts = FakeTTS(bad_clips=("Hỏng.wav",))
        self.start(clips=["Giọng của Duy.wav", "Lan.m4a", "notes.txt", "Hỏng.wav", "hai dang.wav", "bad;name.wav"], tts=tts)
        self.assertEqual(sorted(self.added), ["Giọng của Duy", "Lan"])
        self.assertEqual(sorted(n for n, _, _ in tts.enrolled), ["Giọng của Duy", "Lan"])
        self.assertTrue(all(denoise for _, _, denoise in tts.enrolled))
        _, _, body = self.post({"model": "vieneu-v3-turbo", "input": "x", "voice": "giong cua duy"})
        self.assertTrue(body.decode().endswith("voice=Giọng của Duy|x"))

    def test_speed_and_format(self):
        self.start()
        cases = [(1.2, "wav", "audio/wav", "atempo=1.2 ", "pcm_s16le"), (0.25, "opus", "audio/ogg", "atempo=0.5,atempo=0.5 ", "libopus"),
                 (4, "pcm", "audio/pcm", "atempo=2.0,atempo=2.0 ", "s16le"), (1, "flac", "audio/flac", "", "flac"), (1, "aac", "audio/aac", "", "adts")]
        for speed, fmt, ctype, tempo, codec in cases:
            status, got, body = self.post({"model": "vieneu-v3-turbo", "input": "x", "speed": speed, "response_format": fmt})
            self.assertEqual((status, got), (200, ctype), fmt)
            self.assertIn(codec, body.decode())
            if tempo:
                self.assertIn("-filter:a " + tempo, body.decode())

    def test_refuses_bad_requests_in_the_openai_error_shape(self):
        self.start()
        for bad, field in [
            ({"model": "vieneu-v3-turbo"}, "input"),
            ({"model": "vieneu-v3-turbo", "input": "   "}, "input"),
            ({"model": "vieneu-v3-turbo", "input": "x" * 4097}, "input"),
            ({"model": "vieneu-v3-turbo", "input": "x", "response_format": "midi"}, "response_format"),
            ({"model": "vieneu-v3-turbo", "input": "x", "speed": 9}, "speed"),
            ({"model": "vieneu-v3-turbo", "input": "x", "speed": True}, "speed"),
            ({"model": "vieneu-v3-turbo", "input": "..."}, "input"),
            ([1, 2], "JSON object"),
        ]:
            status, ctype, body = self.post(bad)
            self.assertEqual(status, 400, bad)
            self.assertEqual(ctype, "application/json")
            self.assertIn(field, json.loads(body)["error"]["message"], bad)
        self.assertEqual(self.post(b"not json")[0], 400)
        self.assertEqual(self.post(b"x" * (64 * 1024 + 1))[0], 400)
        self.assertEqual(self.post({"input": "x"}, path="/v1/other")[0], 404)

    def test_engine_and_encoder_failures_are_500s_with_their_message(self):
        self.start()
        status, _, body = self.post({"model": "vieneu-v3-turbo", "input": "boom"})
        self.assertEqual(status, 500)
        self.assertIn("engine broke", json.loads(body)["error"]["message"])
        self.tearDown()
        self.start(ffmpeg=FAILING_FFMPEG)
        status, _, body = self.post({"model": "vieneu-v3-turbo", "input": "x"})
        self.assertEqual(status, 500)
        self.assertIn("codec broke", json.loads(body)["error"]["message"])

    def test_text_starting_with_a_dash_is_spoken_not_read_as_an_option(self):
        self.start()
        _, _, body = self.post({"model": "vieneu-v3-turbo", "input": "-o /etc/passwd"})
        self.assertTrue(body.decode().endswith("|-o /etc/passwd"))


if __name__ == "__main__":
    unittest.main()
