# Atribuição — FluidAudio e diarização offline

## SDK

- **FluidAudio**: https://github.com/FluidInference/FluidAudio — licenciado sob **Apache-2.0** (ver `FluidAudio/LICENSE` no clone local).
- **Fluid Inference**: https://github.com/FluidInference.

## Modelos de diarização Community-1 em Core ML

Os artefatos offline usados pelo adaptador são conversões Core ML da pipeline **pyannote Community-1**: segmentação, embeddings **WeSpeaker**, PLDA e clusterização **VBx**.

- Origem registrada no `provenance.json` local: `pyannote/speaker-diarization-community-1`.
- Referência de conversão registrada: https://github.com/FluidInference/mobius — revisão `33fd6eab634966ae7db4d73da3376a90379642fb`.
- Licença registrada no provenance dos artefatos Core ML: **CC-BY-4.0** — https://creativecommons.org/licenses/by/4.0/.
- **pyannote**: https://github.com/pyannote/pyannote-audio.
- **WeSpeaker**: https://github.com/wenet-e2e/wespeaker.
- **VBx / BUT Speech@FIT**: licença Apache-2.0 no arquivo local `FluidAudio/ThirdPartyLicenses/vbx-LICENSE.md`; copyright 2021–2024 BUT Speech@FIT.

Os arquivos Core ML são conversões/modificações dos artefatos originais. O provenance local informa que a revisão histórica exata da conversão não foi verificada; manter esse registro junto da distribuição.

## Limitação da validação

O smoke offline com áudio **sintético de duas vozes** executou o pipeline, mas o transcript e a diarização não foram bons o suficiente para validar qualidade: todos os turns receberam `S1`. Esse resultado é apenas evidência mecânica de execução, **não** validação de qualidade multi-falante.
