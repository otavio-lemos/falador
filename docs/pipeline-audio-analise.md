# Análise do pipeline STT → Tradução → TTS

Data: 2026-12-02 · Máquina: M4 Pro 48 GB · `mlx_audio` instalado em `.venv` (`__version__ = 0.6.6`, mas o código é bem mais novo que essa etiqueta — ver §3)

Este documento é só análise. Nada foi alterado no código para produzi-lo.

---

## 0. Resumo em 5 linhas

1. A **arquitetura em cascata** (ASR streaming → tradução de texto → TTS) **é a única** que hoje suporta pares de idiomas arbitrários nesta máquina. Não existe modelo MLX instalado que faça fala→fala com pares arbitrários (§6).
2. O que está errado **não é a direção** — é a **implementação de 3 pontos**: fala fatiada em pedaços de 5 palavras com uma chamada TTS por pedaço; tradução re-executada a cada parcial do ASR; três processos MLX independentes disputando a GPU (§5).
3. A biblioteca mlx-audio **já tem** o laço cascateado completo (`sts/voice_pipeline.py`), o motor de TTS contínuo (`tts/continuous.py`) e um servidor com TTS em streaming (`server.py:/v1/audio/speech`). O projeto reimplementou à mão as três coisas (§4).
4. O pipeline (c) **está quebrado agora**, com prova nos logs: `name 'SAMPLE_RATE' is not defined` → HTTP 500 em **todo** `POST /tts-stream` (§5.1).
5. (a) transcrição e (b) transcrição+tradução estão corretos e compartilham o mesmo núcleo; não precisam de mudança estrutural.

---

## 1. Método

Lido **integralmente** (não por trecho):

| Arquivo | Linhas |
|---|---|
| `packages/falador-nodes/src/translate-llm.ts` | 676 |
| `packages/falador-nodes/src/sinks.ts` | 711 |
| `packages/falador-nodes/src/asr-transcript.ts` | 587 |
| `packages/falador-nodes/src/asr-lfm3.ts` | 171 |
| `packages/falador-nodes/src/tts-sts.ts` | 121 |
| `packages/falador-nodes/src/capture.ts` | 208 |
| `packages/falador-nodes/src/index.ts` | registro dos 25 nós |
| `services/sts-sidecar.py` | 439 |
| `services/omni-sidecar.py` | 303 |
| `services/sidecar_common.py` | 71 |
| `apps/tui/flows/{transcript,transcript-translate,transcript-translate-speech,entrevista,especialista-ti,agente-workflows}.json` | — |
| `.venv/lib/python3.12/site-packages/mlx_audio/sts/voice_pipeline.py` | 1562 |
| `.venv/.../mlx_audio/sts/live.py`, `tts/continuous.py`, `server.py` (rotas), `stt/models/*` (inventário e capabilities) | — |

Também lidos: `logs/tts.log`, `logs/web.log`, `logs/kokoro.log`, `logs/audit/*.jsonl` do run mais recente, `git diff` do working tree.

---

## 2. O que o Falador faz hoje (arquitetura real)

Os três pipelines são o **mesmo grafo** com um nó a mais:

```
(a) transcript.json
    capture.out_wav ──▶ asr.transcript.out_stream ──▶ (consumidor/legenda)

(b) transcript-translate.json
    capture.out_wav ──▶ asr.transcript ──▶ translate.llm ──▶ (legenda)

(c) transcript-translate-speech.json
    capture.out_wav ──▶ asr.transcript ──▶ translate.llm ──▶ out.speech ──▶ alto-falante
```

Nós e seus contratos reais:

| Nó | Arquivo | Papel | Estado |
|---|---|---|---|
| `capture` | `capture.ts` | SCK (Core Audio Process Tap) ou PortAudio → PCM s16le 16 kHz, blocos de 80 ms | correto; o que há de melhor no projeto |
| `asr.transcript` | `asr-transcript.ts` | WS `:8090/v1/realtime`; emite `out_stream` (parciais cumulativos) + `out_txt` (frase) | correto |
| `translate.llm` | `translate-llm.ts` | SimulMT: `waitK`, LocalAgreement-2, emite `{text, committed, draft, final}` | funciona; ver §5.3 |
| `out.speech` | `sinks.ts` | POST `/tts-stream` por cláusula → pipe persistente para o player | ver §5.1 e §5.2 |
| `asr.realtime.translate` | `asr-lfm3.ts` | LFM3 áudio→texto por janela de `flushSec` (default 30 s) | **não está em nenhum flow ativo** |

Configuração do (c) no disco: ASR `nemotron-3.5-asr-streaming-0.6b`, tradução `Hy-MT3-1.8B-MLX-4bit`, TTS `Kokoro-82M-bf16` no sidecar `:8091`, todas as arestas `block`. O `:8091` está de fato rodando Kokoro (`ps`: `sts-sidecar.py --model ...Kokoro-82M-bf16 --port 8091`), e o sidecar auto-detecta o backend (`_detect_backend`). Essa parte da configuração é coerente.

---

## 3. Inventário real do `mlx_audio` instalado

Caminho: `.venv/lib/python3.12/site-packages/mlx_audio/`

| Peça | O que faz | Falador usa? |
|---|---|---|
| `sts/voice_pipeline.py` (1562 linhas, `class VoicePipeline` na 577, CLI próprio na 1388) | Laço de voz **cascateado e em tempo real completo**: gate Silero VAD, `PreRollBuffer`, STT Voxtral realtime, endpointing `smart-turn-v3`, LLM local, TTS `pocket-tts` em streaming, barge-in com correlação de eco, `MLXWorkScheduler`, `AudioOutputStream` | **não** |
| `tts/continuous.py` (`TTSBatchSession`: `add`/`cancel`/`idle`/`available_slots`) | Motor de TTS **contínuo/batch**, com chunks marcados (`is_streaming_chunk`, `is_final_chunk`) — é exatamente o que evita costurar frases de 5 palavras | **não** |
| `server.py:1078` `POST /v1/audio/speech` | TTS OpenAI-compat com `stream: true` (`StreamingResponse`) | não (usa sidecar caseiro) |
| `server.py:1389` `POST /v1/audio/transcriptions/realtime` | WS de transcrição por chunks | não |
| `server.py:1716` `GET /v1/realtime` | WS OpenAI subset com `server_vad` + Silero + pre-roll | sim (`asr.transcript`) |
| `server.py:107` `ModelProvider` | Mantém **vários modelos residentes** num processo (`self.models` é dict, sem evicção) | parcialmente |
| `sts/live.py` `run_live` | Laço full-duplex mic↔speaker, porém rejeita todo modelo `model_type != "haru"` | não |
| `stt/models/` (~30 famílias) | 3 implementam `create_streaming_session`: `voxtral_realtime`, `nemotron_asr`, `sts/models/nemotron_voicechat` | usa `nemotron_asr` |
| `tts/models/` (~44 famílias) | 23 aceitam `stream: bool` em `generate()` | usa `kokoro` (que **não** tem `stream`; tem `split_pattern`) |
| `stt/models/canary` | ASR **e** tradução de fala (`generate(..., source_lang, target_lang)`), 25 línguas europeias + ru/uk, inclui PT↔EN; `stream` marcado "Not supported yet" | não (não está no cache local) |
| `stt/models/nemotron_transcribe` | `task="translate"` com prompt de tradução (`nemotron_transcribe.py:44-51`); modelo 30B-A4B | não (não está no cache local) |
| `stt/models/granite_speech` | `language=` seleciona o idioma **de destino** (tradução) vs `source_language=` (transcrição) | não |

---

## 4. Divergências: o que foi reimplementado à mão

São cinco, e todas na mesma direção: o projeto tratou o mlx-audio como "biblioteca de modelos" (`load_model().generate()`), ignorando que ele já entrega **laço, streaming e agendamento**.

1. **Laço de tempo real** — `voice_pipeline.py` faz exatamente o trabalho que hoje está espalhado entre `asr-transcript.ts`, `translate-llm.ts` e `sinks.ts`: VAD, pre-roll, endpointing, ordem, barge-in. O projeto tem a sua própria versão, em TypeScript, com heurísticas (§5.5).
2. **TTS contínuo** — `tts/continuous.py` existe para manter **uma sessão** de síntese alimentada por texto aos poucos. O projeto abre **um POST novo por cláusula** e reinicia o player quando o sample rate muda (`sinks.ts:438-476`).
3. **TTS em streaming via servidor** — `server.py:1078` já expõe `/v1/audio/speech` com `stream: true`. O projeto escreveu `_handle_tts_stream` (`sts-sidecar.py:265-315`) para fazer o mesmo.
4. **Agendamento MLX** — `MLXWorkScheduler` serializa trabalho MLX num processo. O projeto usa **três processos** (`:8090` ASR, `:8080` omlx LLM, `:8091` TTS) que disputam a mesma GPU sem coordenação.
5. **Barge-in / eco** — `voice_pipeline.py:451` `AudioOutputStream` + `echo_correlation` medem o atraso do próprio áudio. O projeto resolve por **exclusão de PID no Core Audio** (`capture.ts:39-45`). Para *tradução* (não diálogo) a exclusão por PID é a solução correta e mais simples — este ponto **não** é defeito.

Conclusão da §4: o "reuso pela metade" que o dono suspeitava **existe e está localizado**. Não é o desenho da cascata; é ter reescrito o que a biblioteca já tinha, e pior.

---

## 5. Defeitos, com prova

### 5.1 O pipeline (c) está quebrado agora — `SAMPLE_RATE` indefinido

`services/sts-sidecar.py:146-149` (mudança **não commitada** no working tree) usa um nome que não existe no módulo:

```python
sr = int(getattr(res, "sample_rate", SAMPLE_RATE) or SAMPLE_RATE)
if sr != SAMPLE_RATE and sr > 0:
```

`grep -n SAMPLE_RATE services/*.py` → **só** essas três linhas. Não é definido em `sidecar_common.py` nem no próprio arquivo.

Prova em execução (`logs/tts.log`):

```
[sts-sidecar] POST /tts-stream 500 (232ms) error=name 'SAMPLE_RATE' is not defined
```

E no runner (`logs/web.log`, 05:47): 20+ `node_error [out1]: out.speech: /tts-stream respondeu HTTP 500`.

Ou seja: **toda** fala do pipeline (c) falha hoje, a ~3 s de intervalo. O processo em `:8091` está rodando esse código novo (por isso o erro), com o backend Kokoro.

### 5.2 A fala sai em pedaços de 5 palavras

`out.speech` fala a partir de `committed` (LocalAgreement-2), e `drainCommittedClause` (`sinks.ts:408-419`) devolve um pedaço se achar pontuação **ou**, na falta dela, **as primeiras 5 palavras** (`if (unspokenWords.length >= 6) return unspokenWords.slice(0, 5)`).

Cada pedaço vira um `POST /tts-stream` independente e uma síntese do zero. Consequências:
- entonação reinicia a cada 5 palavras (fala robótica, sem prosódia de frase);
- latência por pedaço em vez de latência por frase;
- `isDuplicateRecentClause` (`sinks.ts:320-350`) e `alignNewWords` (`sinks.ts:365-406`) existem só para remendar repetição causada por re-tradução cumulativa — heurística de sintoma, não de causa.

Isto é o oposto do que `tts/continuous.py` propõe.

### 5.3 A tradução é refeita a cada parcial do ASR

`translate-llm.ts:494` `pumpStream` roda a cada parcial que satisfaça `waitK` (default **3 palavras**) ou termine em pontuação (`:510`). Cada disparo é uma **nova requisição HTTP ao omlx** (`callOmlxStream`), sem cache de KV entre chamadas: o trecho não-commitado é traduzido do zero toda vez.

Com o Nemotron emitindo parciais a cada ~100–300 ms (RTF medido 0,05), o resultado é uma chamada de LLM a cada ~3 palavras — dezenas de chamadas por frase, cada uma competindo com ASR e TTS pela GPU.

### 5.4 Três processos MLX, sem coordenação

`:8090` (ASR), `:8080` (omlx/LLM), `:8091` (TTS) carregam três cópias de pesos e disputam unified memory/GPU. A biblioteca resolve isso com `MLXWorkScheduler` num processo. Não há medição de contenção nesta sessão — o AGENTS.md já registra "silêncio transitório do pipeline" atribuído a contenção de GPU em testes anteriores. **NÃO VERIFICADO** como causa agora.

### 5.5 `out.speech` bloqueia a fila esperando o playback terminar

`sinks.ts` `playResponse` calcula `remainMs` e dorme até o áudio acabar antes de pegar o próximo item. Para fala ordenada isso é correto; combinado com 5.2 significa que cada pedaço de 5 palavras ocupa a fila pelo tempo de reprodução **mais** a síntese do próximo.

---

## 6. O que NÃO existe (e por isso a cascata é obrigatória)

Procurei em todos os modelos instalados por capacidade de **tradução fala→fala com pares arbitrários**. Resultado:

- Nenhum modelo em `sts/models/` faz tradução. `haru`, `moshi`, `nemotron_voicechat`, `mimo_audio`, `ming_v3_audio`, `lfm_audio`, `lfm3_audio` são diálogo/enhancement/ASR/TTS — grep por "translat" nos READMEs de `mimo_audio`, `ming_v3_audio` e `lfm_audio` não retorna nada.
- Existem traduções **de fala para texto**: `canary` (AST, 25 línguas, inclui PT↔EN, não-streaming) e `nemotron_transcribe` (`task="translate"`, 30B, não-streaming). Ambos **não estão** no cache local.
- `SeamlessM4T-v2` (:8093) e `SeamlessStreaming` (:8094) fizeram isso e foram **removidos** pelo dono em 2026-11-30: só CPU, RTF≈2, alucinação.

Portanto: para "qualquer idioma de entrada → qualquer idioma de saída" hoje, **a cascata é a arquitetura**. O que pode ser corrigido é *como* ela é executada.

---

## 7. Opções de correção (ranqueadas)

### A. Costurar a cascata (menor mudança que resolve o pedido)

Manter o grafo e os nós; corrigir os três defeitos de execução.

1. Corrigir `SAMPLE_RATE` (ou remover o resample — Kokoro já sai a 24 kHz, que é o contrato do sidecar).
2. Trocar a fala por fragmento de 5 palavras por **fala por cláusula/frase**: `drainCommittedClause` só devolve pedaço com pontuação; sem pontuação, espera a frase fechar (`final`/`out_txt`). Ganho: prosódia, menos chamadas TTS.
3. Coalescer a tradução: intervalo mínimo entre chamadas (ex. 250–400 ms) além do `waitK`, para não disparar LLM a cada 3 palavras.

- Esforço: pequeno (3 arquivos, sem dependência nova).
- Risco: baixo (não muda contratos de porta).
- O que **não** resolve: contenção de GPU entre 3 processos; ausência de sessão TTS contínua real.

### B. Cascata com os componentes do mlx-audio (reuso de verdade)

Usar `tts/continuous.py` (sessão TTS única por run, alimentada por texto) e/ou `server.py:/v1/audio/speech` com `stream: true` no lugar do sidecar caseiro; opcionalmente migrar o laço para o padrão `voice_pipeline.py` (um processo, `MLXWorkScheduler`).

- Esforço: médio. O `out.speech` passa a falar com um endpoint de sessão, não com N POSTs.
- Risco: médio (troca de contrato interno do sidecar; precisa re-medir 1º chunk e prosódia).
- Ganho: prosódia contínua, menos overhead por cláusula, um ponto de serialização MLX.

### C. Um modelo só para ASR+tradução (canary), depois TTS

Elimina o estágio `translate.llm` e a re-tradução por parcial. `canary` faz AST para texto em 25 línguas (inclui PT↔EN).

- Esforço: médio-alto — modelo **não está no cache local** (download precisa de aprovação) e não é streaming (`stream` "Not supported yet"), então a latência vira por utterance, perdendo o parcial ao vivo.
- Risco: alto para o requisito "100% streaming".

### D. Tradução fala→fala nativa

Não existe no MLX instalado. Já foi tentada (Seamless) e rejeitada com números. **Descartada.**

---

## 8. Recomendação

**A agora, B depois.** A corrige o que está quebrado e o que produz fala robótica com mudança mínima e reversível. B é a evolução correta (reusar `continuous.py` / `/v1/audio/speech`) e só vale a pena depois que A estiver medido com áudio real.

Nada disso foi implementado. Aguardando aprovação, item por item.

---

## 10. RESOLVIDO — opção A implementada e medida (2026-12-02)

O dono aprovou "pode corrigir tudo". Implementado (opção A, costura):

1. **`services/sts-sidecar.py`**: `SAMPLE_RATE = 24000` definido; `_pcm16_chunks` resampla qualquer saída do modelo para 24 kHz (antes: `name 'SAMPLE_RATE' is not defined` → HTTP 500 em todo `/tts-stream`, §5.1). Teste de contrato: `services/test_tts_stream.py` (2/2 OK). **Processo rodando precisa de `./faladorctl restart`** para pegar o código novo.
2. **`out.speech` (`sinks.ts`)**: `drainCommittedClause` fala até a **última pontuação estável** da cláusula (vírgula incluída), não mais fatias de 5 palavras → uma síntese por cláusula, prosódia preservada. Teste: "fala a frase inteira (não fatia em 5 palavras)" em `sinks-and-capture.test.ts`.
3. **`translate.llm` (`translate-llm.ts`)**: novo param `minIntervalMs` (default 350) coalesce parciais próximos em 1 chamada de LLM; `computeAgreement` ficou **monotônico** em `prevCommitted` — se o LLM revisa o começo da tradução, o committed não volta atrás (antes o `out.speech` falava o trecho duas vezes; L38 no AGENTS.md). Testes: "parciais coalescidos (minIntervalMs)" e "committed nunca volta atrás" em `decision-turn-translate.test.ts`.
4. **`faladorctl`**: `:8091` default passou a servir **Kokoro** (`mlx-community/Kokoro-82M-bf16`, glob no cache HF), alinhado ao `params.model` do flow `transcript-translate-speech.json` (o `out.speech.start()` falha sem fallback se o modelo do sidecar ≠ o do flow). LFM3-Audio continua via `FALADOR_TTS_MODEL`. `run.md` §1/§3 atualizados.
5. **Flow**: `transcript-translate.json` usava `Hy-MT2-1.8B-8bit`, que dá **404** no omlx (não carregado — medido ao vivo); trocado para `Hy-MT3-1.8B-MLX-4bit` (200).

**E2E real medido (2026-12-02, M4 Pro)** — apresentação de produto com 3 vozes Kokoro (`pm_alex`/`pf_dora`/`pm_santa`, 7 falas PT, 38,4 s de áudio) tocada no **QuickTime Player**, captura SCK por app (ADR-005), `capture → asr.transcript` (Nemotron stream :8090) → `translate.llm` (Hy-MT3-1.8B-MLX-4bit :8080) → `out.speech` (Kokoro :8191):

- **0 dropped / 0 expired em todas as 6 arestas; 0 erros** em todos os nós.
- 7 frases-fonte → **9 cláusulas faladas e 9 playbacks** (frases com vírgula quebram em 2), **nenhuma duplicata** (antes do fix monotônico havia fala repetida).
- `translate.llm` ttft méd ~65 ms (p50 52–89 ms); `out.speech` ttft 137–236 ms; playback 1,4–5,2 s por cláusula.
- Kokoro `/tts-stream`: 3,08 s de áudio em **202 ms** (1º chunk 195 ms), PCM s16le 24 kHz, RMS 0,077 / pico 0,74 → ~15× realtime.

**Suítes após o fix**: `falador-nodes` 268 testes (266 pass / 0 fail / 2 skip), `falador-graph` 49/49, host+rotas 24/24, CLI 30/30, `test_tts_stream.py` 2/2, web `tsc --noEmit` + `vite build` verdes.

**Próximo passo acordado**: pipeline separado com UM modelo completo (Granite 5 da lista do mlx_audio — transcript+translate+TTS+stream) para comparar com a cascata. NÃO iniciado; precisa de aprovação e verificação do modelo no cache local.

---

## 9. NÃO VERIFICADO

- ~~Latência ponta-a-ponta do pipeline (c) com áudio real~~ → **medida** em §10 (E2E 2026-12-02).
- ~~Qualidade do Hy-MT3 em fragmentos curtos~~ → medida no E2E de §10 (cláusulas por vírgula saíram corretas); **Hy-MT2-1.8B-8bit dá 404 no omlx** (não carregado) — o flow foi corrigido para Hy-MT3.
- ~~Se `_to_pcm16` pressupunha 24 kHz~~ → resolvido: `_pcm16_chunks` agora resampla para `SAMPLE_RATE = 24000`.
- Contenção real de GPU entre os três processos (§5.4): ainda hipótese, sem medição isolada nesta sessão (o E2E rodou com os 3 processos vivos e não houve drops, mas isso não prova ausência de contenção).
- `canary` e `nemotron_transcribe` não estão no cache local; tamanho e RTF no M4 Pro desconhecidos.
- O binário novo `services/play-pcm` (untracked no working tree) não foi auditado.
- E2E em conferência real humana (Teams/Meet/Zoom): NÃO VERIFICADO. 1º som audível medido só por bytes/RMS, não de ouvido.
