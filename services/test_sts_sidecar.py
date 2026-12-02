import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path


def _load_sts_sidecar():
    path = Path(__file__).resolve().parent / "sts-sidecar.py"
    spec = importlib.util.spec_from_file_location("sts_sidecar", path)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


class StsSidecarHelpersTest(unittest.TestCase):
    def test_detects_lfm3_vs_tts_from_config(self):
        mod = _load_sts_sidecar()
        with tempfile.TemporaryDirectory() as tmp:
            lfm_dir = Path(tmp) / "lfm"
            lfm_dir.mkdir()
            (lfm_dir / "config.json").write_text(json.dumps({"model_type": "lfm3_audio"}))
            self.assertEqual(mod._detect_backend(str(lfm_dir)), "lfm3")

            kokoro_dir = Path(tmp) / "kokoro"
            kokoro_dir.mkdir()
            (kokoro_dir / "config.json").write_text(json.dumps({"model_type": "kokoro"}))
            self.assertEqual(mod._detect_backend(str(kokoro_dir)), "tts")

    def test_kokoro_lang_code_and_voice_mapping(self):
        mod = _load_sts_sidecar()
        self.assertEqual(mod._kokoro_lang_code("English"), "a")
        self.assertEqual(mod._kokoro_lang_code("British English"), "b")
        self.assertEqual(mod._kokoro_lang_code("Portuguese"), "p")
        self.assertEqual(mod._kokoro_lang_code("Spanish"), "e")
        self.assertEqual(mod._kokoro_lang_code("French"), "f")

        self.assertEqual(mod._normalize_kokoro_voice("af_bella", "English"), "af_bella")
        self.assertEqual(mod._normalize_kokoro_voice("female", "Portuguese"), "pf_dora")
        self.assertEqual(mod._normalize_kokoro_voice("male", "Portuguese"), "pm_alex")
        self.assertEqual(mod._normalize_kokoro_voice("female", "English"), "af_heart")
        self.assertEqual(mod._normalize_kokoro_voice("male", "English"), "am_adam")

    def test_pcm16_chunks_for_tts_backend(self):
        import types
        import numpy as np

        mod = _load_sts_sidecar()
        mod.BACKEND = "tts"

        class FakeModel:
            def generate(self, text, voice=None, lang_code="a"):
                self.last_call = (text, voice, lang_code)
                yield types.SimpleNamespace(audio=np.array([0.0, 0.5, -0.5], dtype=np.float32), sample_rate=24000)

        fake = FakeModel()
        mod.MODEL = fake
        chunks = list(mod._pcm16_chunks("Olá", "Portuguese", "female"))
        self.assertEqual(fake.last_call, ("Olá", "pf_dora", "p"))
        self.assertEqual(len(chunks), 1)
        self.assertEqual(len(chunks[0]), 6)  # 3 samples * 2 bytes (s16le)


if __name__ == "__main__":
    unittest.main()
