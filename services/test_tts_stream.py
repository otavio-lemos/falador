"""Teste do POST /tts-stream do sts-sidecar.

Cobre o contrato que o nó out.speech depende:
  - a constante SAMPLE_RATE existe (o contrato anunciado em X-Sample-Rate);
  - todo áudio sai a 24 kHz, independente do sample rate do modelo.

Rodar: .venv/bin/python services/test_tts_stream.py
"""

import importlib.util
import os
import sys
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def load_sidecar():
    spec = importlib.util.spec_from_file_location("sts_sidecar", os.path.join(HERE, "sts-sidecar.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sidecar = load_sidecar()


class FakeResult:
    def __init__(self, audio, sample_rate):
        self.audio = audio
        self.sample_rate = sample_rate


class FakeTtsModel:
    """Modelo mlx_audio.tts mínimo: generate() devolve um GenerarionResult por trecho."""

    def __init__(self, sample_rate, seconds=0.5):
        self.sample_rate = sample_rate
        self.seconds = seconds
        self.last_kwargs = None

    def generate(self, *, text, voice=None, lang_code=None, split_pattern=None, speed=None):
        self.last_kwargs = {
            "text": text,
            "voice": voice,
            "lang_code": lang_code,
            "split_pattern": split_pattern,
            "speed": speed,
        }
        yield FakeResult(np.zeros(int(self.sample_rate * self.seconds), dtype=np.float32), self.sample_rate)


class FakeTtsModelNoSpeed:
    """Modelo sem parâmetro speed na assinatura de generate()."""

    def __init__(self, sample_rate=24000, seconds=0.2):
        self.sample_rate = sample_rate
        self.seconds = seconds
        self.last_kwargs = None

    def generate(self, *, text, voice=None, lang_code=None, split_pattern=None):
        self.last_kwargs = {
            "text": text,
            "voice": voice,
            "lang_code": lang_code,
            "split_pattern": split_pattern,
        }
        yield FakeResult(np.zeros(int(self.sample_rate * self.seconds), dtype=np.float32), self.sample_rate)


class TtsStreamContract(unittest.TestCase):
    def setUp(self):
        sidecar.BACKEND = "tts"
        sidecar.MODEL_PATH = "/models/Kokoro-82M-bf16"

    def test_sample_rate_declarado(self):
        self.assertEqual(sidecar.SAMPLE_RATE, 24000)

    def test_pcm_sempre_24k(self):
        esperado = int(round(0.5 * sidecar.SAMPLE_RATE))
        for origem in (24000, 16000):
            sidecar.MODEL = FakeTtsModel(origem)
            pcm = b"".join(sidecar._pcm16_chunks("olá mundo", "English", "male"))
            amostras = len(pcm) // 2
            self.assertLessEqual(
                abs(amostras - esperado),
                2,
                f"origem {origem} Hz: {amostras} amostras, esperado ~{esperado}",
            )

    def test_speed_repassado_quando_suportado(self):
        model = FakeTtsModel(24000, seconds=0.2)
        sidecar.MODEL = model
        b"".join(sidecar._pcm16_chunks("olá mundo.", "Portuguese", "female", speed=1.25))
        self.assertEqual(model.last_kwargs["speed"], 1.25)

        no_speed_model = FakeTtsModelNoSpeed()
        sidecar.MODEL = no_speed_model
        b"".join(sidecar._pcm16_chunks("olá mundo.", "Portuguese", "female", speed=1.25))
        self.assertNotIn("speed", no_speed_model.last_kwargs)

    def test_split_pattern_por_tamanho(self):
        model = FakeTtsModel(24000, seconds=0.2)
        sidecar.MODEL = model

        texto_curto = "Frase curta."
        self.assertLessEqual(len(texto_curto), 80)
        b"".join(sidecar._pcm16_chunks(texto_curto, "Portuguese", "female"))
        self.assertEqual(model.last_kwargs["split_pattern"], r"(?<=[.!?])\s+")

        texto_longo = "Esta é uma frase propositalmente longa, com vírgulas e mais de oitenta caracteres no total."
        self.assertGreater(len(texto_longo), 80)
        b"".join(sidecar._pcm16_chunks(texto_longo, "Portuguese", "female"))
        self.assertEqual(model.last_kwargs["split_pattern"], r"(?<=[.!?;,:])\s+")


if __name__ == "__main__":
    unittest.main(verbosity=2)
