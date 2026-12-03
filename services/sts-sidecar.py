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


def _pcm16_chunks(text, language, voice, speed=1.0):
    """PCM s16le 24 kHz à medida que o modelo fala."""
    if BACKEND == "tts":
        import inspect
        import numpy as np

        is_kokoro = "kokoro" in MODEL_PATH.lower()
        gen_sig = inspect.signature(MODEL.generate)
        gen_params = gen_sig.parameters
        kwargs = {"text": text}
        if is_kokoro:
            kwargs["lang_code"] = _kokoro_lang_code(language)
            kwargs["voice"] = _normalize_kokoro_voice(voice, language)
            if "speed" in gen_params:
                kwargs["speed"] = speed
            if "split_pattern" in gen_params:
                kwargs["split_pattern"] = r"(?<=[.!?;,:])\s+" if len(text) > 80 else r"(?<=[.!?])\s+"
        else:
            if "voice" in gen_params and voice and voice.lower() not in ("female", "male"):
                kwargs["voice"] = voice
            if "lang_code" in gen_params:
                kwargs["lang_code"] = language
            if "stream" in gen_params:
                kwargs["stream"] = True
            if "streaming_interval" in gen_params:
                kwargs["streaming_interval"] = 0.5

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
            sr = SAMPLE_RATE  # contrato do /tts-stream: _pcm16_chunks já reamostra

            # Segura o lock pela geração inteira (como o /tts): o cliente lê o corpo
            # sem esperar a reprodução, então o wall time é o da geração (~1,2 s).
            with LOCK:
                gen = _pcm16_chunks(text, language, voice, speed=speed)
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
            resolved_voice = (
                _normalize_kokoro_voice(voice, language)
                if (BACKEND == "tts" and "kokoro" in (MODEL_PATH or "").lower())
                else voice
            )
            print(
                f"[sts-sidecar] POST /tts-stream 200 ({ms}ms, 1º chunk {first_ms}ms) "
                f"lang={language} voice={resolved_voice} speed={speed:.2f} bytes={sent}",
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

            with LOCK:
                if BACKEND == "tts":
                    import inspect

                    lang_code = _kokoro_lang_code(req.get("language", "English"))
                    k_voice = _normalize_kokoro_voice(voice, req.get("language", "English"))
                    gen_params = inspect.signature(MODEL.generate).parameters
                    gen_kwargs = {"text": text, "voice": k_voice, "lang_code": lang_code}
                    if "speed" in gen_params:
                        gen_kwargs["speed"] = speed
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
            print(f"[sts-sidecar] POST /tts 200 ({ms}ms) lang={language} voice={voice} bytes={len(data)}", flush=True)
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
        try:
            for _ in MODEL.generate(text="Warmup.", voice="af_heart", lang_code="a"):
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
