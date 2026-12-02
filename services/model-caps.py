#!/usr/bin/env python3
"""Lista modelos STT locais e diz se suportam streaming.

Fonte da verdade: a própria classe do modelo. O mlx-audio aceita /v1/realtime
somente quando a classe implementa `create_streaming_session` (é o mesmo teste
que o server faz em server.py). Nada de lista fixa de nomes.

Uso: python model-caps.py            -> imprime JSON {"<org/repo>": true|false}
"""
import importlib
import json
import os
import sys
from pathlib import Path

HUB = Path(os.path.expanduser("~/.cache/huggingface/hub"))


def arch_of(config: dict) -> str | None:
    from mlx_audio.stt.utils import MODEL_REMAPPING

    mt = str(config.get("model_type") or "").strip()
    if not mt:
        return None
    return MODEL_REMAPPING.get(mt, mt)


def supports_streaming(config: dict) -> bool:
    arch = arch_of(config)
    if not arch:
        return False
    try:
        mod = importlib.import_module(f"mlx_audio.stt.models.{arch}")
    except Exception:
        return False  # não é modelo de STT do mlx-audio (ex.: LFM3-Audio é sts)
    return hasattr(getattr(mod, "Model", None), "create_streaming_session")


def main() -> None:
    out: dict[str, bool] = {}
    if not HUB.is_dir():
        print(json.dumps(out))
        return
    for d in sorted(HUB.iterdir()):
        if not d.name.startswith("models--"):
            continue
        snaps = d / "snapshots"
        if not snaps.is_dir():
            continue
        for snap in sorted(snaps.iterdir()):
            cfg = snap / "config.json"
            if not cfg.is_file():
                continue
            try:
                config = json.loads(cfg.read_text())
            except Exception:
                continue
            key = d.name[len("models--"):].replace("--", "/")
            out[key] = supports_streaming(config)
            break  # primeiro snapshot válido basta
    print(json.dumps(out))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # nunca derruba o host por causa disso
        print(json.dumps({}), file=sys.stdout)
        print(f"model-caps: {e}", file=sys.stderr)
