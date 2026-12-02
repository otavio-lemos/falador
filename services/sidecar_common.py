"""Helpers compartilhados entre sts-sidecar.py (:8091) e omni-sidecar.py (:8092)."""
import io
import re
import wave

import numpy as np

FRAMES_PER_CHUNK = 4  # 4 frames de 80 ms = 320 ms de áudio por decode
SILENCE_RMS_FLOOR = 1.5e-4
SILENCE_PEAK_FLOOR = 2.0e-3
TOOL_CALL_RE = re.compile(r"<tool_call>.*?</tool_call>", re.DOTALL)


def normalize_tts_language(language: str, default: str = "English") -> str:
    """Cartão oficial LFM3: para inglês em TTS, usar American/British English."""
    s = (language or default).strip()
    if s.lower() == "english":
        return "American English"
    return s


def instruction_to_system_prompt(instruction: str) -> str:
    """Converte a instrução do nó para o system prompt oficial do cartão LFM3."""
    s = instruction.strip()
    low = s.lower()
    if low.startswith("perform asr") or "verbatim in its original language" in low:
        return "Perform ASR. Respond in text."
    for prefix in (
        "Transcribe the audio and translate it to ",
        "Translate the spoken audio directly into ",
        "Translate the following speech into ",
    ):
        if s.startswith(prefix):
            rest = s[len(prefix):]
            lang = rest.split(" in text form")[0].split(".")[0].strip()
            if lang:
                return f"Translate the following speech into {lang} in text form. Respond in text."
    if "respond in text" not in low:
        return f"{s.rstrip('.')}." + " Respond in text."
    return s


def is_silent_wav(wav_bytes: bytes) -> bool:
    """Evita alucinações ('Nada.', 'Thank you.', <tool_call>) em janelas mudas do SCK."""
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as r:
            if r.getsampwidth() != 2 or r.getnframes() == 0:
                return r.getnframes() == 0
            pcm = np.frombuffer(r.readframes(r.getnframes()), dtype=np.int16)
        if pcm.size == 0:
            return True
        f = pcm.astype(np.float32) / 32768.0
        rms = float(np.sqrt(np.mean(f * f)))
        peak = float(np.max(np.abs(f)))
        return rms < SILENCE_RMS_FLOOR and peak < SILENCE_PEAK_FLOOR
    except Exception:
        return False


def to_pcm16(wav) -> bytes:
    x = np.clip(np.asarray(wav, dtype=np.float32).squeeze(), -1.0, 1.0)
    return (x * 32767.0).astype(np.int16).tobytes()
