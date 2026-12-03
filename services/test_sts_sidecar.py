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
        mod.MODEL_PATH = "/models/Kokoro-82M-bf16"  # rota kokoro do _resolve_voice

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

    def test_resolve_voice_qwen_customvoice(self):
        import types

        mod = _load_sts_sidecar()
        mod.BACKEND = "tts"
        mod.MODEL_PATH = "/models/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit"

        class FakeQwen:
            def get_supported_speakers(self):
                return ["serena", "vivian", "uncle_fu", "ryan", "aiden", "ono_anna", "sohee", "eric", "dylan"]
            def generate(self, text, voice=None, lang_code="auto", instruct=None,
                         speed=1.0, stream=False, streaming_interval=0.5, **kw):
                self.last_call = dict(text=text, voice=voice, lang_code=lang_code,
                                      instruct=instruct, speed=speed, stream=stream)
                yield types.SimpleNamespace(audio=np.array([0.1], dtype=np.float32), sample_rate=24000)

        mod.MODEL = FakeQwen()
        mod._load_supported_voices()

        # speaker explícito passa; 'female'/'male'/inválido viram timbre real (nunca vazio)
        self.assertEqual(mod._resolve_voice("vivian", "Portuguese"), "vivian")
        self.assertIn(mod._resolve_voice("female", "Portuguese"), mod.SUPPORTED_VOICES)
        self.assertIn(mod._resolve_voice("af_heart", "Portuguese"), mod.SUPPORTED_VOICES)
        # não existe timbre FEMININO nativo de inglês: fica o primeiro feminino;
        # masculino em inglês escolhe o nativo (ryan)
        self.assertEqual(mod._resolve_voice("female", "English"), "serena")
        self.assertEqual(mod._resolve_voice("male", "English"), "ryan")
        self.assertEqual(mod._resolve_voice("female", "Japanese"), "ono_anna")  # nativa do idioma

        kwargs = mod._tts_generate_kwargs("Olá", "Portuguese", "female", 1.0, stream=True)
        self.assertIn(kwargs["voice"], mod.SUPPORTED_VOICES)
        self.assertEqual(kwargs["lang_code"], "portuguese")
        self.assertTrue(kwargs["stream"])
        self.assertIn("instruct", kwargs)  # prompt automático de idioma

    def test_audio_token_cap_por_clausula(self):
        """Teto de tokens cresce com o texto e nunca passa do teto duro.

        Medido ao vivo: frase de 9 palavras sem pontuação final gerou 154 s de áudio e
        travou a fala por 2,5 min (7223 KB em uma cláusula).
        """
        mod = _load_sts_sidecar()
        curta = mod._audio_token_cap("HR box, right?")
        media = mod._audio_token_cap("With a lot of hard work, I think everyone should be celebrating because we have achieved it.")
        enorme = mod._audio_token_cap("palavra " * 400)
        self.assertGreaterEqual(curta, mod.TTS_MIN_CLAUSE_TOKENS)
        self.assertGreater(media, curta)
        self.assertLessEqual(enorme, int(mod.TTS_MAX_CLAUSE_SEC * mod.TTS_FRAMES_PER_SEC))

    def test_qwen_recebe_max_tokens_mas_outros_nao(self):
        """`max_tokens` só é aplicado onde significa frame de áudio (qwen3_tts)."""
        import types

        mod = _load_sts_sidecar()

        class FakeQwen:
            model_type = "qwen3_tts"

            def generate(self, text, voice=None, lang_code="auto", max_tokens=None, temperature=None, top_k=None, instruct=None, stream=False, speed=1.0):
                return iter(())

        class FakeOutro:
            model_type = "bark"

            def generate(self, text, voice=None, max_tokens=None):
                return iter(())

        mod.MODEL, mod.MODEL_PATH, mod.SUPPORTED_VOICES = FakeQwen(), "/tmp/qwen3-tts", ["ryan"]
        mod.BACKEND = "tts"
        kwargs = mod._tts_generate_kwargs("Olá", "English", "male", 1.0, stream=False)
        self.assertEqual(kwargs["max_tokens"], mod._audio_token_cap("Olá"))

        mod.MODEL, mod.SUPPORTED_VOICES = FakeOutro(), ["voz"]
        kwargs = mod._tts_generate_kwargs("Olá", "English", "voz", 1.0, stream=False)
        self.assertNotIn("max_tokens", kwargs)


if __name__ == "__main__":
    unittest.main()
