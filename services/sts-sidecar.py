#!/usr/bin/env python
"""sts-sidecar.py — serviço RESIDENTE de TTS/STS para o Falador (regra L2).

Por que existe: o server HTTP do mlx-audio 0.6.6 (/v1/audio/speech) NÃO serve
modelos STS como o LFM3-Audio-2B (bug: repassa speed/gender/pitch que o
generate() do STS não aceita, e o endpoint é TTS-only). O modelo em si tem o
modo TTS via `model.generate(text=..., task="tts")` — este sidecar expõe só
isso por HTTP, mantendo o modelo carregado (carga fria 1,5–1,8 s não pode
ocorrer por frase).

Uso:
    .venv/bin/python services/sts-sidecar.py --model <caminho-do-snapshot> --port 8091

Endpoints:
    POST /tts  {"text": "...", "language": "English", "voice": "female", "sample_rate": 16000}
    → resposta: audio/wav bruto (generate() acumula a frase inteira; RTF 3,6×/4,9×).
    POST /tts-stream  (mesmo corpo)
    → resposta: PCM s16le mono 24 kHz cru, escrito POR FRAME enquanto o modelo fala
      (stream_slots + codec.decode a cada 4 frames = 320 ms). Medido: 1º chunk em
      262 ms e frase de 6,88 s em 1,46 s (o /tts só respondia ao fim dos 1,46 s).
      Headers: X-Sample-Rate, X-Sample-Format.
    GET  /health → {"model": "..."}
"""
import argparse
import io
import os
import sys
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import time

import numpy as np

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from sidecar_common import (
    FRAMES_PER_CHUNK,
    SILENCE_PEAK_FLOOR,
    SILENCE_RMS_FLOOR,
    TOOL_CALL_RE,
    instruction_to_system_prompt as _instruction_to_system_prompt,
    normalize_tts_language as _normalize_tts_language,
    to_pcm16 as _to_pcm16,
)

MODEL = None
MODEL_PATH = None
BACKEND = "lfm3"
# Speakers nativos do modelo (Qwen3-TTS CustomVoice, Kokoro, ...). Fonte da lista
# obrigatória de voz: nenhuma requisição sai sem um speaker válido.
SUPPORTED_VOICES: list[str] = []
# Idiomas que o MODELO fala (get_supported_languages()). Fora desta lista o idioma
# pedido é substituído por 'auto' com aviso — nunca degrada em silêncio.
SUPPORTED_LANGUAGES: list[str] = []
# Vozes/idiomas já avisados (evita repetir o aviso a cada cláusula falada).
_VOICE_WARNED: set[str] = set()
_LANG_WARNED: set[str] = set()

# Timbre → idioma NATIVO (model card Qwen3-TTS-12Hz-*-CustomVoice, tabela "Native language").
# Usado só para (a) preferir timbre nativo do idioma pedido e (b) montar o PROMPT automático.
QWEN3_TTS_SPEAKER_LANG: dict[str, str] = {
    "vivian": "chinese",
    "serena": "chinese",
    "uncle_fu": "chinese",
    "dylan": "chinese",
    "eric": "chinese",
    "ryan": "english",
    "aiden": "english",
    "ono_anna": "japanese",
    "sohee": "korean",
}
# Nome legível por idioma (para o prompt e para o log).
_LANG_DISPLAY: dict[str, str] = {
    "chinese": "Chinese",
    "english": "English",
    "german": "German",
    "italian": "Italian",
    "portuguese": "Portuguese",
    "spanish": "Spanish",
    "japanese": "Japanese",
    "korean": "Korean",
    "french": "French",
    "russian": "Russian",
    "beijing_dialect": "Beijing dialect",
    "sichuan_dialect": "Sichuan dialect",
}
# Nomes/etiquetas que a UI manda → chave do modelo.
_LANG_ALIASES: dict[str, str] = {
    "pt": "portuguese",
    "pt-br": "portuguese",
    "pt-pt": "portuguese",
    "português": "portuguese",
    "portugues": "portuguese",
    "en": "english",
    "en-us": "english",
    "en-gb": "english",
    "es": "spanish",
    "fr": "french",
    "de": "german",
    "it": "italian",
    "ru": "russian",
    "ja": "japanese",
    "ko": "korean",
    "zh": "chinese",
    "mandarin": "chinese",
}
# Contrato do PCM que sai do /tts-stream (X-Sample-Rate). O nó out.speech toca
# nesse rate; modelos cujo sample rate diverge são reamostrados em _pcm16_chunks.
SAMPLE_RATE = 24000
LOCK = threading.Lock()  # MLX não é thread-safe entre generates


def _detect_backend(model_path: str) -> str:
    """Detecta se o snapshot é LFM3-Audio (sts) ou modelo mlx_audio.tts (ex.: Kokoro)."""
    from pathlib import Path

    cfg_path = Path(model_path) / "config.json"
    if cfg_path.is_file():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            mt = str(cfg.get("model_type") or "").lower()
            if "lfm" in mt:
                return "lfm3"
            if mt:
                return "tts"
        except Exception:
            pass
    if "lfm" in model_path.lower() and "audio" in model_path.lower():
        return "lfm3"
    return "tts"


def _kokoro_lang_code(language: str) -> str:
    low = (language or "English").strip().lower()
    if "british" in low or low in ("en-gb", "uk"):
        return "b"
    if "portuguese" in low or "português" in low or "portugues" in low or low in ("pt", "pt-br", "pt-pt"):
        return "p"
    if "spanish" in low or "espanhol" in low or low == "es":
        return "e"
    if "french" in low or "francês" in low or "frances" in low or low == "fr":
        return "f"
    if "italian" in low or "italiano" in low or low == "it":
        return "i"
    if "japanese" in low or "japonês" in low or "japones" in low or low == "ja":
        return "j"
    if "chinese" in low or "chinês" in low or "chines" in low or "mandarin" in low or low == "zh":
        return "z"
    if "hindi" in low or low == "hi":
        return "h"
    return "a"


def _normalize_kokoro_voice(voice: str, language: str) -> str:
    v = (voice or "").strip()
    if v and v.lower() not in ("female", "male"):
        return v
    lang_code = _kokoro_lang_code(language)
    is_male = v.lower() == "male"
    defaults = {
        "a": ("am_adam" if is_male else "af_heart"),
        "b": ("bm_george" if is_male else "bf_emma"),
        "p": ("pm_alex" if is_male else "pf_dora"),
        "e": ("em_alex" if is_male else "ef_dora"),
        "f": ("ff_siwis" if is_male else "ff_siwis"),
        "i": ("im_nicola" if is_male else "if_sara"),
        "j": ("jm_kumo" if is_male else "jf_alpha"),
        "z": ("zm_yunxi" if is_male else "zf_xiaobei"),
        "h": ("hm_omega" if is_male else "hf_alpha"),
    }
    return defaults.get(lang_code, "am_adam" if is_male else "af_heart")


def _is_kokoro() -> bool:
    return "kokoro" in (MODEL_PATH or "").lower()


def _load_supported_voices() -> None:
    """Descobre os speakers do modelo carregado (mlx_audio ou diretório voices/)."""
    global SUPPORTED_VOICES
    get_spk = getattr(MODEL, "get_supported_speakers", None)
    if callable(get_spk):
        try:
            spk = [str(s).strip() for s in (get_spk() or []) if str(s).strip()]
        except Exception:
            spk = []
        if spk:
            SUPPORTED_VOICES = spk
            return
    from pathlib import Path

    voices_dir = Path(MODEL_PATH or "") / "voices"
    if voices_dir.is_dir():
        SUPPORTED_VOICES = sorted(
            f.stem for f in voices_dir.iterdir() if f.suffix in (".safetensors", ".pt")
        )


def _load_supported_languages() -> None:
    """Descobre os idiomas do modelo carregado (Qwen3-TTS, ...)."""
    global SUPPORTED_LANGUAGES
    get_langs = getattr(MODEL, "get_supported_languages", None)
    if not callable(get_langs):
        return
    try:
        langs = [str(x).strip().lower() for x in (get_langs() or []) if str(x).strip()]
    except Exception:
        return
    SUPPORTED_LANGUAGES = [x for x in langs if x != "auto"]


def _resolve_language(language: str) -> str:
    """Idioma no formato que o MODELO entende.

    Fora da lista do modelo → 'auto' (o modelo adapta pelo texto) com aviso uma vez,
    em vez de mandar um valor que ele ignora em silêncio.
    """
    raw = (language or "").strip()
    low = _LANG_ALIASES.get(raw.lower(), raw.lower())
    if not SUPPORTED_LANGUAGES:
        # modelo não expõe a lista: normaliza para minúsculas (os modelos comparam
        # em minúsculas) em vez de repassar o texto cru da UI
        return low or "auto"
    if low in SUPPORTED_LANGUAGES:
        return low
    if low in ("", "auto"):
        return "auto"
    if low not in _LANG_WARNED:
        _LANG_WARNED.add(low)
        print(
            f"[sts-sidecar] idioma '{raw}' não é falado por este modelo; "
            f"usando 'auto' (idiomas: {', '.join(SUPPORTED_LANGUAGES)})",
            flush=True,
        )
    return "auto"


def _auto_instruct(language: str, speaker: str) -> str:
    """PROMPT automático do idioma da fala.

    Muda JUNTO com a língua escolhida no Runner: o nó manda o idioma e o sidecar monta
    a instrução (idioma + sotaque) para o modelo — o dono não precisa editar prompt.
    """
    lang = _resolve_language(language)
    if lang in ("", "auto"):
        return ""
    name = _LANG_DISPLAY.get(lang, lang.capitalize())
    parts = [f"Speak in {name} with a natural {name} accent."]
    native = QWEN3_TTS_SPEAKER_LANG.get((speaker or "").lower())
    if native and native != lang:
        # O timbre escolhido não é nativo deste idioma (ex.: serena/chinês falando português):
        # deixa explícito para o modelo não arrastar o sotaque nativo.
        parts.append(
            f"The voice's native language is {_LANG_DISPLAY.get(native, native)}; "
            f"keep a clear {name} pronunciation."
        )
    return " ".join(parts)


# Gênero de cada timbre (model card Qwen3-TTS-12Hz-*-CustomVoice). Necessário porque a UI
# e os fluxos antigos mandam 'male'/'female' em vez do nome.
_SPEAKER_GENDER: dict[str, str] = {
    "vivian": "female",
    "serena": "female",
    "ono_anna": "female",
    "sohee": "female",
    "uncle_fu": "male",
    "ryan": "male",
    "aiden": "male",
    "dylan": "male",
    "eric": "male",
}


def _resolve_voice(voice: str, language: str, gender: str = "") -> str:
    """Voz REAL do modelo — nunca vazia.

    A UI manda o speaker explícito; se chegar vazio ou um gênero/valor que o modelo não
    aceita (ex.: 'male' num Qwen3-TTS CustomVoice), escolhe um speaker válido — preferindo
    um NATIVO do idioma pedido (Ryan/Aiden em inglês, Ono_Anna em japonês, Sohee em coreano)
    — e loga a substituição uma vez.
    """
    v = (voice or "").strip()
    if _is_kokoro():
        return _normalize_kokoro_voice(v or "female", language)
    if v and any(v.lower() == s.lower() for s in SUPPORTED_VOICES):
        return v
    if not SUPPORTED_VOICES:
        return v
    lang = _resolve_language(language)
    want = (v if v.lower() in ("male", "female") else gender).lower()
    # 1) respeita o gênero pedido  2) prefere nativo do idioma  3) depois nativo de inglês
    # (língua latina mais próxima quando o modelo não tem timbre nativo do idioma pedido)
    cand = [s for s in SUPPORTED_VOICES if not want or _SPEAKER_GENDER.get(s.lower()) == want] or list(SUPPORTED_VOICES)
    natives = [s for s in cand if QWEN3_TTS_SPEAKER_LANG.get(s.lower()) == lang]
    latin = [s for s in cand if QWEN3_TTS_SPEAKER_LANG.get(s.lower()) == "english"]
    chosen = (natives or latin or cand)[0]
    if v not in _VOICE_WARNED:
        _VOICE_WARNED.add(v)
        print(
            f"[sts-sidecar] voz '{v or '(vazia)'}' não é um timbre deste modelo; "
            f"usando '{chosen}' para idioma '{lang}' "
            f"(disponíveis: {', '.join(SUPPORTED_VOICES)})",
            flush=True,
        )
    return chosen


def _tts_generate_kwargs(
    text: str,
    language: str,
    voice: str,
    speed: float,
    stream: bool,
    temperature: float = 0.0,
    top_k: int = 1,
) -> dict:
    """kwargs de MODEL.generate para modelos mlx_audio.tts (Kokoro, Qwen3-TTS, ...).

    Cada família escolhe o idioma de um jeito: Kokoro por `lang_code` de uma letra,
    Qwen3-TTS por nome; a voz é sempre o speaker resolvido (obrigatório).

    Sampling: o checkpoint do Qwen3-TTS traz `temperature 0.9 / top_k 50`, o que faz o
    TIMBRE variar a cada frase (medido: F0 129–232 Hz no mesmo texto). Padrão aqui é
    greedy (`temperature 0 / top_k 1`) = voz bit-a-bit igual; o corpo da requisição pode
    sobrescrever para ter mais expressividade.
    """
    import inspect

    gen_params = inspect.signature(MODEL.generate).parameters
    kwargs: dict = {"text": text}
    resolved = _resolve_voice(voice, language)
    if "voice" in gen_params and resolved:
        kwargs["voice"] = resolved
    if _is_kokoro():
        if "lang_code" in gen_params:
            kwargs["lang_code"] = _kokoro_lang_code(language)
        if "split_pattern" in gen_params:
            kwargs["split_pattern"] = r"(?<=[.!?;,:])\s+" if len(text) > 80 else r"(?<=[.!?])\s+"
    elif "lang_code" in gen_params:
        kwargs["lang_code"] = _resolve_language(language)
        # PROMPT automático: acompanha a língua escolhida no Runner (sotaque/timbre).
        if "instruct" in gen_params:
            instruct = _auto_instruct(language, resolved)
            if instruct:
                kwargs["instruct"] = instruct
    if "speed" in gen_params:
        kwargs["speed"] = speed
    if "temperature" in gen_params:
        kwargs["temperature"] = temperature
    if "top_k" in gen_params:
        kwargs["top_k"] = top_k
    # Teto por cláusula só onde `max_tokens` = frame de áudio (Qwen3-TTS); nas outras
    # famílias o parâmetro é de texto e cortaria a fala no meio.
    if "max_tokens" in gen_params and getattr(MODEL, "model_type", "") == "qwen3_tts":
        kwargs["max_tokens"] = _audio_token_cap(text)
    if stream and "stream" in gen_params:
        kwargs["stream"] = True
    if stream and "streaming_interval" in gen_params:
        kwargs["streaming_interval"] = 0.5
    return kwargs


def _pcm16_chunks(text, language, voice, speed=1.0, temperature=0.0, top_k=1):
    """PCM s16le 24 kHz à medida que o modelo fala."""
    if BACKEND == "tts":
        kwargs = _tts_generate_kwargs(text, language, voice, speed, stream=True, temperature=temperature, top_k=top_k)
        for res in MODEL.generate(**kwargs):
            audio = getattr(res, "audio", None)
            if audio is None:
                continue
            sr = int(getattr(res, "sample_rate", SAMPLE_RATE) or SAMPLE_RATE)
            arr = np.asarray(audio, dtype=np.float32).reshape(-1)
            if arr.size == 0:
                continue
            if sr != SAMPLE_RATE and sr > 0:
                n_out = max(1, int(round(arr.size * SAMPLE_RATE / sr)))
                idx = np.linspace(0, arr.size - 1, n_out, dtype=np.float32)
                arr = np.interp(idx, np.arange(arr.size, dtype=np.float32), arr).astype(np.float32)
            yield _to_pcm16(arr)
        return

    import zlib
    import mlx.core as mx

    mx.random.seed(zlib.crc32(str(voice).encode()) & 0x7FFFFFFF)
    tts_lang = _normalize_tts_language(language)
    messages = [
        {"role": "system", "content": f"Perform TTS in {tts_lang} using a {voice} voice."},
        {"role": "user", "content": [{"type": "text", "text": text}]},
    ]
    inputs = MODEL.processor.prepare(messages)
    codec = MODEL.codec()
    eos = MODEL.config.audio_eos_code
    batch = []
    for _token, codes in MODEL.stream_slots(**inputs, generation_mode="audio"):
        if codes is None:
            continue
        if int(codes[0].item()) == eos:
            break
        batch.append(codes)
        if len(batch) == FRAMES_PER_CHUNK:
            yield _to_pcm16(codec.decode(mx.stack(batch, axis=-1)))
            batch = []
    if batch:
        yield _to_pcm16(codec.decode(mx.stack(batch, axis=-1)))



# Tetos de áudio por cláusula (anti-runaway do TTS).
# Medido: uma frase de 9 palavras SEM pontuação final gerou 154 s / 7223 KB de áudio no
# Qwen3-TTS (sem EOS, ~1926 tokens) e travou a fala por 2,5 min. O checkpoint permite até
# `max_new_tokens: 8192` (~10 min de áudio).
TTS_FRAMES_PER_SEC = 12.5  # codec do Qwen3-TTS-12Hz
TTS_MAX_CLAUSE_SEC = 32.0  # teto duro (≈400 tokens)
TTS_MIN_CLAUSE_TOKENS = 96


def _audio_token_cap(text: str) -> int:
    """Teto de tokens (framas de áudio) para UMA cláusula, em função do texto.

    ~0,5 s por palavra + 8 s de folga, limitado ao teto duro. Texto curto segue curto;
    só corta o caso patológico (frase sem fim). Aplicado apenas a modelos cujo `max_tokens`
    significa FRAME de áudio (`qwen3_tts`) — em outras famílias o parâmetro é de texto.
    """
    words = max(1, len((text or "").split()))
    want = round((words * 0.5 + 8) * TTS_FRAMES_PER_SEC)
    return int(min(TTS_MAX_CLAUSE_SEC * TTS_FRAMES_PER_SEC, max(TTS_MIN_CLAUSE_TOKENS, want)))


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # evita ruído do GET /health; erros inesperados ainda são logados
        if self.path == "/health":
            return
        print(f"[sts-sidecar] {self.command} {self.path} - {fmt % args}", flush=True)

    def do_GET(self):
        if self.path == "/health":
            body = json.dumps({"model": MODEL_PATH, "backend": BACKEND, "ready": MODEL is not None}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/voices":
            # Speakers + idiomas REAIS do modelo — a UI usa estas listas (obrigatórias)
            # nos dropdowns de voz e de idioma.
            body = json.dumps(
                {
                    "model": MODEL_PATH,
                    "backend": BACKEND,
                    "voices": SUPPORTED_VOICES,
                    "languages": SUPPORTED_LANGUAGES,
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _handle_asr_translate(self):
        """Transcrição+tradução por utterance (NÃO streaming) via task='chat' + áudio tipado.

        VERIFICADO no código do mlx_audio (sts/models/lfm3_audio/model.py):
        messages aceita bloco {"type":"audio","audio": <array>} + {"type":"text", ...},
        e result.text traz a decodificação (modo TEXT para task='chat').
        Pedido: {"audioB64": <WAV PCM16 base64>, "instruction": "...", "sample_rate": 16000}
        Resposta: {"text": "..."}
        """
        if BACKEND != "lfm3":
            self._send_json(400, {"error": "asr-translate requer modelo STS (LFM3-Audio); modelo atual é TTS-only"})
            return
        import base64
        t0 = time.monotonic()
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n) or b"{}")
            wav_b64 = req.get("audioB64", "")
            instruction = (req.get("instruction") or "").strip()
            sample_rate = int(req.get("sample_rate", 16000))
            if not wav_b64:
                raise ValueError("audioB64 obrigatorio (WAV PCM16)")
            if not instruction:
                raise ValueError("instruction obrigatoria")
            wav = base64.b64decode(wav_b64)
            with wave.open(io.BytesIO(wav), "rb") as r:
                if r.getnchannels() != 1 or r.getsampwidth() != 2:
                    raise ValueError("esperado WAV mono PCM16")
                sr = r.getframerate()
                pcm = np.frombuffer(r.readframes(r.getnframes()), dtype=np.int16)
            if sample_rate != sr:
                raise ValueError(f"sample_rate do body ({sample_rate}) != do WAV ({sr})")
            audio = (pcm.astype(np.float32) / 32768.0).squeeze()
            dur_s = len(pcm) / max(1, sample_rate)
            rms = float(np.sqrt(np.mean(audio * audio))) if audio.size else 0.0
            peak = float(np.max(np.abs(audio))) if audio.size else 0.0
            if audio.size == 0 or (rms < SILENCE_RMS_FLOOR and peak < SILENCE_PEAK_FLOOR):
                ms = int((time.monotonic() - t0) * 1000)
                print(f"[sts-sidecar] POST /asr-translate 200 ({ms}ms) audio={dur_s:.1f}s silent=true chars=0", flush=True)
                self._send_json(200, {"text": ""})
                return

            # Contrato oficial LFM3-Audio-2B: instrução em role='system' e só o áudio em
            # role='user' (evita que o modelo traduza o texto da instrução em janelas curtas).
            sys_prompt = _instruction_to_system_prompt(instruction)
            with LOCK:
                result = MODEL.generate(
                    messages=[
                        {"role": "system", "content": sys_prompt},
                        {"role": "user", "content": [{"type": "audio", "audio": audio}]},
                    ],
                    task="chat",
                    sample_rate=sample_rate,
                    temperature=0.0,
                    top_k=1,
                )
            text_out = TOOL_CALL_RE.sub("", result.text or "").strip()
            ms = int((time.monotonic() - t0) * 1000)
            print(f"[sts-sidecar] POST /asr-translate 200 ({ms}ms) audio={dur_s:.1f}s chars={len(text_out)}", flush=True)
            self._send_json(200, {"text": text_out})
        except Exception as e:
            ms = int((time.monotonic() - t0) * 1000)
            print(f"[sts-sidecar] POST /asr-translate 500 ({ms}ms) error={e}", flush=True)
            self._send_json(500, {"error": str(e)})

    def _handle_tts_stream(self):
        t0 = time.monotonic()
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n) or b"{}")
            text = (req.get("text") or "").strip()
            if not text:
                self._send_json(400, {"error": "text obrigatorio"})
                return
            language = req.get("language", "English")
            voice = req.get("voice", "female")
            raw_speed = req.get("speed", 1.0)
            speed = max(0.5, min(2.0, float(1.0 if raw_speed is None else raw_speed)))
            # Estabilidade do timbre: greedy por padrão (voz igual em toda frase).
            temperature = float(req.get("temperature", 0.0))
            top_k = int(req.get("top_k", 1))
            sr = SAMPLE_RATE  # contrato do /tts-stream: _pcm16_chunks já reamostra

            # Segura o lock pela geração inteira (como o /tts): o cliente lê o corpo
            # sem esperar a reprodução, então o wall time é o da geração (~1,2 s).
            with LOCK:
                gen = _pcm16_chunks(text, language, voice, speed=speed, temperature=temperature, top_k=top_k)
                first = next(gen, None)  # erro aqui ainda vira 500
                if first is None:
                    self._send_json(500, {"error": "sem audio gerado"})
                    return
                first_ms = int((time.monotonic() - t0) * 1000)
                self.send_response(200)
                self.send_header("Content-Type", "audio/pcm")
                self.send_header("X-Sample-Rate", str(sr))
                self.send_header("X-Sample-Format", "s16le-mono")
                self.end_headers()
                sent = len(first)
                self.wfile.write(first)
                self.wfile.flush()
                for chunk in gen:
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    sent += len(chunk)
            ms = int((time.monotonic() - t0) * 1000)
            resolved_voice = _resolve_voice(voice, language)
            prompt = _auto_instruct(language, resolved_voice) if not _is_kokoro() else ""
            max_tok = _audio_token_cap(text) if getattr(MODEL, "model_type", "") == "qwen3_tts" else 0
            print(
                f"[sts-sidecar] POST /tts-stream 200 ({ms}ms, 1o chunk {first_ms}ms) "
                f"lang={_resolve_language(language)} voice={resolved_voice} speed={speed:.2f} "
                f"temp={temperature:.2f} top_k={top_k}"
                + (f" max_tok={max_tok}" if max_tok else "")
                + f" bytes={sent}" + (f" prompt='{prompt}'" if prompt else ""),
                flush=True,
            )
        except (BrokenPipeError, ConnectionResetError):
            print("[sts-sidecar] /tts-stream: cliente desconectou", flush=True)
        except Exception as e:  # delivery-friendly: erro em json
            ms = int((time.monotonic() - t0) * 1000)
            print(f"[sts-sidecar] POST /tts-stream 500 ({ms}ms) error={e}", flush=True)
            try:
                self._send_json(500, {"error": str(e)})
            except OSError:
                pass

    def do_POST(self):
        if self.path == "/asr-translate":
            self._handle_asr_translate()
            return
        if self.path == "/tts-stream":
            self._handle_tts_stream()
            return
        if self.path != "/tts":
            self.send_response(404)
            self.end_headers()
            return
        t0 = time.monotonic()
        try:
            n = int(self.headers.get("Content-Length", 0))
            req = json.loads(self.rfile.read(n) or b"{}")
            text = req.get("text", "").strip()
            if not text:
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                body = b'{"error": "text obrigatorio"}'
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            language = _normalize_tts_language(req.get("language", "English"))
            voice = req.get("voice", "female")
            sample_rate = int(req.get("sample_rate", 16000))
            raw_speed = req.get("speed", 1.0)
            speed = max(0.5, min(2.0, float(1.0 if raw_speed is None else raw_speed)))
            temperature = float(req.get("temperature", 0.0))
            top_k = int(req.get("top_k", 1))

            with LOCK:
                if BACKEND == "tts":
                    gen_kwargs = _tts_generate_kwargs(
                        text, req.get("language", "English"), voice, speed, stream=False,
                        temperature=temperature, top_k=top_k,
                    )
                    chunks = []
                    sr = 24000
                    for res in MODEL.generate(**gen_kwargs):
                        if getattr(res, "audio", None) is not None:
                            chunks.append(np.asarray(res.audio, dtype=np.float32).squeeze())
                        if getattr(res, "sample_rate", None):
                            sr = int(res.sample_rate)
                    audio = np.concatenate(chunks) if chunks else np.zeros((0,), dtype=np.float32)
                else:
                    import zlib
                    import mlx.core as mx

                    mx.random.seed(zlib.crc32(str(voice).encode()) & 0x7FFFFFFF)
                    result = MODEL.generate(
                        text=text,
                        task="tts",
                        language=language,
                        voice=voice,
                        sample_rate=sample_rate,
                    )
                    audio = np.asarray(result.audio).squeeze()
                    sr = int(result.sample_rate)
            if audio.dtype != np.int16:
                pcm16 = np.clip(audio, -1.0, 1.0)
                pcm16 = (pcm16 * 32767.0).astype(np.int16)
            else:
                pcm16 = audio

            buf = io.BytesIO()
            with wave.open(buf, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(sr)
                w.writeframes(pcm16.tobytes())
            data = buf.getvalue()
            ms = int((time.monotonic() - t0) * 1000)
            resolved_voice = _resolve_voice(voice, req.get("language", "English"))
            print(
                f"[sts-sidecar] POST /tts 200 ({ms}ms) lang={_resolve_language(req.get('language', 'English'))} "
                f"voice={resolved_voice} bytes={len(data)}",
                flush=True,
            )
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:  # delivery-friendly: erro em json
            ms = int((time.monotonic() - t0) * 1000)
            print(f"[sts-sidecar] POST /tts 500 ({ms}ms) error={e}", flush=True)
            body = json.dumps({"error": str(e)}).encode()
            self.send_response(500)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)


def main():
    global MODEL, MODEL_PATH, BACKEND
    p = argparse.ArgumentParser()
    p.add_argument("--model", required=True, help="caminho do snapshot (ou repo HF)")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8091)
    args = p.parse_args()
    MODEL_PATH = args.model
    BACKEND = _detect_backend(args.model)

    print(f"[sts-sidecar] carregando modelo ({BACKEND}) {args.model} ...", flush=True)
    if BACKEND == "tts":
        from pathlib import Path
        from mlx_audio.tts.utils import load_model

        MODEL = load_model(Path(args.model))
        _load_supported_voices()
        _load_supported_languages()
        if SUPPORTED_VOICES:
            print(f"[sts-sidecar] vozes do modelo: {', '.join(SUPPORTED_VOICES)}", flush=True)
        if SUPPORTED_LANGUAGES:
            print(f"[sts-sidecar] idiomas do modelo: {', '.join(SUPPORTED_LANGUAGES)}", flush=True)
        warm_voice = SUPPORTED_VOICES[0] if SUPPORTED_VOICES else ("af_heart" if _is_kokoro() else "")
        warm_kwargs = {"text": "Warmup."}
        if warm_voice:
            warm_kwargs["voice"] = warm_voice
        if _is_kokoro():
            warm_kwargs["lang_code"] = "a"
        try:
            for _ in MODEL.generate(**warm_kwargs):
                pass
        except Exception as e:
            print(f"[sts-sidecar] aviso warmup tts: {e}", flush=True)
    else:
        from mlx_audio.sts.models.lfm3_audio.model import Model as Lfm3Model

        MODEL = Lfm3Model.from_pretrained(args.model)
    print("[sts-sidecar] PRONTO", flush=True)

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"[sts-sidecar] http://{args.host}:{args.port}/tts", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
