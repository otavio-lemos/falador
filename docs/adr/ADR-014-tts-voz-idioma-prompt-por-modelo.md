# ADR-014 — Voz, idioma e prompt do TTS por família de modelo

Data: 2026-12-03 · Status: **ACEITO (implementado; E2E ao vivo na UI pendente)** · Origem: reclamação do dono — "por que muda de voz? cada hora é uma voz" + "quando mudar a língua no Runner deve automaticamente mudar o prompt"

## Contexto

O caminho **texto → voz** tem dois donos diferentes:

| Quem fala | Endpoint | Quem resolve a voz |
|---|---|---|
| nó `out.speech` / `tts.sts` (`ttsUrl: :8091` ou `:8092`) | `POST /tts-stream` (PCM por frame) e `POST /tts` (WAV) em `services/sts-sidecar.py` | o **sidecar** |
| nó `full.translate.omlx` | `POST /v1/audio/speech` no oMLX `:8080` | `encodeTtsLanguage()`/`resolveKokoroVoice()` em `packages/falador-nodes/src/full-translate-omlx.ts` |

Os modelos carregáveis não têm o mesmo contrato de voz/idioma, e o nó só mandava `voice` e `language` "crus".

## Problema (todos medidos)

1. **500 em loop.** O nó manda `voice: "female"|"male"` (gênero, é o default do param). O `Qwen3-TTS-...-CustomVoice` **não tem gênero** — tem 9 timbres nomeados. Sem nome, o mlx_audio levanta `CustomVoice model requires 'voice' (speaker name)`. Antes da correção o sidecar ainda **descartava** `male`/`female` de propósito (`if voice.lower() not in ("female","male")`), então o servidor devolvia 500 em toda cláusula (`logs/tts.log`).
2. **Idioma errado/ignorado.** `POST /tts` mandava `lang_code="p"` (código do Kokoro) para qualquer modelo. No Qwen3-TTS o idioma só entra se a chave existir em `codec_language_id`; fora dela o modelo **ignora em silêncio** (não dá erro).
3. **Prompt inexistente.** Trocar o idioma no Runner não mudava nada no modelo: o `instruct` (o "prompt" do CustomVoice) nunca era enviado.
4. **Timbre mudava a cada frase.** `generation_config.json` do checkpoint traz `temperature 0.9 / top_k 50`. Medição (mesmo texto, mesmo timbre `ryan`, PT, `:8099`):

| sampling | F0 mediana em 3 execuções | duração | md5 |
|---|---|---|---|
| `temperature 0.9 / top_k 50` (default) | 129,7 / **231,9** / 161,1 Hz (≈1 oitava) | 3,20 / 4,88 / 3,60 s | diferentes |
| `0.3 / 50` | 120,9 / 127,3 / 110,6 Hz | 3,76 / 4,08 / 3,60 s | diferentes |
| **`0.0 / 1` (greedy)** | **105,7 Hz** (3× igual) | 3,52 s sempre | **idêntico** |

Fonte dos dados do modelo: model card HF `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` — 10 idiomas, 9 timbres com idioma nativo (`ryan`/`aiden`=EN, `ono_anna`=JA, `sohee`=KO, `vivian`/`serena`/`uncle_fu`=ZH, `dylan`=Pequim, `eric`=Sichuan); **nenhum timbre nativo em PT/ES/FR/DE/IT/RU**.

## Decisão

1. **Dicionário único** — `packages/falador-nodes/src/tts-dictionary.ts` (fonte: model card + contrato Kokoro). Nenhum argumento de voz sai do sistema sem ser valor REAL do modelo; `resolveTtsSpeaker`, `voiceOptionsForTtsModel`, `ttsLanguagesOf`, `QWEN3_TTS_SPEAKERS`. Usado pelo nó (`full.translate-omlx.ts`) e pela UI (`live-utils.ts`).
2. **Sidecar resolve a voz** (`_resolve_voice`): nome válido passa; gênero/nome inválido vira timbre real escolhendo, nesta ordem, (a) nativo do idioma pedido, (b) nativo de inglês, (c) qualquer timbre do gênero pedido. Loga a substituição **uma vez** por voz. Nunca envia `voice` vazio.
3. **Sidecar valida o idioma** (`_resolve_language`) contra `get_supported_languages()`: fora da lista → `auto` **com aviso** (1× por idioma), nunca degrada calado. `_LANG_ALIASES` aceita `pt`/`pt-BR`/`Português`/`Portuguese`.
4. **Prompt automático da língua** (`_auto_instruct`): `"Speak in <X> with a natural <X> accent."` + aviso explícito quando o timbre não é nativo (`"The voice's native language is English; keep a clear Portuguese pronunciation."`). **Trocar o idioma no Runner troca o prompt** — sem editar prompt na mão.
5. **Sampling estável**: greedy (`temperature 0 / top_k 1`) por padrão no sidecar; o corpo pode sobrescrever `temperature`/`top_k` (ex.: `0.3`) quando o dono quiser expressividade. O 200 log mostra `lang= voice= speed= temp= top_k= prompt=`.
6. **Descoberta na UI**: `GET /voices` no sidecar devolve `{model, backend, voices, languages}`; o host expõe `GET /api/sidecar/voices?url=` (**loopback-only**, 400 para host não-local). Builder (`NodeEditor`) e Runner (`LiveView`) populam os dropdowns de voz e de idioma com essas listas.
7. **`out.speech` mantém `voice` como gênero ou nome**: `male`/`female` continuam válidos (portáveis entre Kokoro/LFM3/Qwen3-TTS) porque o sidecar traduz por modelo. O `model` do nó continua sendo validado contra `/health` (fail-closed).

## Consequências

**Ganhos**
- Fim do 500 por voz ausente; identidade (timbre) coerente com o idioma; prompt acompanha a língua; voz idêntica em toda frase; greedy também é mais rápido (~1,1 s contra ~2,8 s por frase no teste).
- Uma única fonte de verdade de voz/idioma (dicionário compartilhado nó ↔ UI).

**Custos e limites**
- Greedy é menos expressivo (sem variação de prosódia). Override por requisição resolve, ao custo de voltar a variar o timbre.
- PT/ES/FR/DE/IT/RU **não têm timbre nativo** neste modelo: o melhor é timbre de nativo inglês (masculino) ou aceitar sotaque (feminino). Alternativa de voz PT feminina nativa continua sendo Kokoro (`pf_dora`) ou LFM3-Audio.
- `Qwen3-TTS CustomVoice` **não clona voz** (só preset). Clonagem exige a variante **Base** (`ref_audio`+`ref_text`, caminho ICL do `mlx_audio`) ou famílias clonáveis (`chatterbox`, `indextts`, `higgs_audio`, `confucius4`, `vibevoice`...). O oMLX `POST /v1/audio/speech` já aceita `ref_audio`/`ref_text`; o sidecar `:8091` **não** os repassa.
- `out.speech` recusa o run quando o `model` do fluxo ≠ modelo carregado no sidecar — o erro é intencional (não há fallback silencioso).

## Não verificado (marcado de propósito)

- E2E ao vivo na UI após restart de `:8091`/`:8787` (as medições acima foram em `:8099` e via `curl`).
- Se o `instruct` realmente melhora o sotaque PT — só escuta humana decide.
- Latência de um modelo **clonável** no pipeline live (uma cláusula por vez, alvo < 300 ms).
- `speed` no Qwen3-TTS: o mlx_audio aceita e **ignora** ("not directly supported yet"); o 1.25× que se ouve vem do `play-pcm --speed`.

## Evidência

- Código: `services/sts-sidecar.py` (`_resolve_voice`, `_resolve_language`, `_auto_instruct`, `_tts_generate_kwargs`, `GET /voices`), `packages/falador-nodes/src/tts-dictionary.ts`, `apps/web-server.mjs` (`/api/sidecar/voices`), `apps/web/src/{api.ts,live-utils.ts}`, `apps/web/src/components/NodeEditor.tsx`, `apps/web/src/views/LiveView.tsx`.
- Testes: `packages/falador-nodes/test/full-translate-omlx.test.ts` (8/8), `services/test_sts_sidecar.py` (4/4, `python -m unittest services.test_sts_sidecar`).
- Medições: `AGENTS.md` §4 (linha "Estabilidade de voz Qwen3-TTS").
- Commits: `fdee3da` (sidecar + dicionário + UI), `ff7d1c2` (nomes/cores STT·Translate·TTS do nó unificado).