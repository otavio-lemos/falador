# AGENTS.md — Falador

> **MEMÓRIA VIVA DO PROJETO. Toda sessão de agente deve ler este arquivo primeiro e mantê-lo enxuto (< 20 KB), substituindo fatos superados.** Última atualização: 2026-12-02.
> **Operação (subir/usar/derrubar serviços): ver `run.md` e `./faladorctl {start|stop|restart|status}`.**

## 1. O que é o Falador & Regras do Dono

App 100% on-device (macOS, Apple Silicon M4 Pro 48 GB) para tradução e assistência em tempo real:
- **Cenário 1 (Tradução / Dublagem live):** fala A → transcrição streaming + tradução PT↔EN em tempo real (legenda palavra-por-palavra e/ou fala TTS).
- **Cenário 2 (Entrevista / Assistente TI):** captura + ASR → `llm.omlx` / `agent.tools` com `d1-2B` (`decision.llm`) e gate humano (`human.approve`).
- **Princípio da UI — NADA FIXO:** canvas React Flow + Carbon Design (`apps/web`) onde cada etapa é um nó conectável/configurável no Builder e ajustável no Runner.
- **Regras absolutas do dono (Otávio):** 100% verdadeiro; marcar `NÃO VERIFICADO` quando não medido/testado; fontes reais sempre; **fazer APENAS o que foi mandado e APENAS após autorização explícita — PROIBIDO adivinhar, supor ou inventar além do pedido**; nada de código/instalação/download sem aprovação; não reconstruir o que já existe; documentar conhecimento sempre.

## 2. Inventário Atual (O que já existe e usamos)

| Componente / Serviço | Versão / Path | Papel no Falador | Observações Críticas |
|---|---|---|---|
| **omlx** (`:8080`) | `0.8.0` (brew, Apache-2.0) | LLM texto, Tradução (`Hy-MT3-1.8B-MLX-4bit`), Decisão (`d1-2B` via `/v1/systemone`) | Exige `FALADOR_OMLX_API_KEY` (`.env.falador`); `chat_template_kwargs: {"enable_thinking": false}` em modelos thinking; suporta `tool_calls` nativo. |
| **mlx-audio** (`:8090`) | `0.6.6` (`.venv`, MIT) | Server OpenAI-compat `WS /v1/realtime` (`StreamingSession` + Silero `server_vad`) | **ALERTA:** `.venv/.../mlx_audio/server.py` tem **4 patches locais não versionados** (`_json_default`, Silero `_speech_segments`, filtro `_STT_EXTRA_KWARGS`, override `task="asr"`). Upstream `v0.6.9` traz fixes de Kokoro/Voxtral/PCM. |
| **Nemotron 3.5 ASR 0.6B** | `mlx-community/nemotron-3.5-asr-streaming-0.6b` | STT streaming real via `WS /v1/realtime` (`16 kHz` mono, 40 locales incl. PT/EN) | Presets `att_context_size`: `80 / 320 / 560 / 1120 ms`. `faladorctl` define `FALADOR_ASR_DELAY_MS` default **`320` ms** (`--realtime-transcription-delay-ms`). |
| **Hy-MT3-1.8B-MLX-4bit** | `netprojects/Hy-MT3-1.8B-MLX-4bit` | Tradutor principal (`translate.llm` via `omlx :8080`) | Prompt direto Tencent (sem `system`); `temperature=0.0` (greedy, sem `top_p`/`top_k`) + `repetition_penalty=1.05`. |
| **Kokoro-82M-bf16** (`:8091`) | `mlx-community/Kokoro-82M-bf16` | TTS principal (`services/sts-sidecar.py`, PCM s16le `24 kHz`) | Suporta PT (`pm_alex`/`pf_dora`) e EN (`am_adam`/`af_heart`), `speed=1.25` nativo e `split_pattern` sub-cláusula (`> 80 chars`). |
| **LFM3-Audio-2B / LFM3-Omni-2B** | `:8091` (`sts-sidecar.py`) / `:8092` (`omni-sidecar.py`) | TTS streaming (`stream_slots`, 24 kHz) e ASR+tradução offline (`/asr-translate`) | `LFM3-Audio` faz streaming **só na saída** (`stream_slots`), NÃO tem streaming de entrada. |
| **d1-2B / d1-Omni-2B** | `LiquidAI--d1-2B-MLX-4bit` | Decisão calibrada (`/v1/systemone`, 1 forward pass) | Usado em `decision.llm` e `turn.detector` (`LiquidAI--d1-2B-MLX-4bit`). |
| **Captura & Playback Swift** | `services/capture-sck.swift`, `services/play-pcm.swift` | Captura `16 kHz` via Core Audio Process Tap (`TODOS`) ou SCK por app; playback CoreAudio | `capture-sck` exclui `afplay`, `ffplay` e `play-pcm` no `gateNames`; `play-pcm` roda em `playbackRate=1.0` quando Kokoro usa `speed=1.25` nativo. |
| **Host Web & Orquestração** | `apps/web-server.mjs` (`:8787`), `packages/falador-cli/run-flow.mjs`, `./faladorctl` | Builder + Runner SSE/NDJSON + API `/api/*` + controle de processos | `faladorctl` gerencia `omlx`, `asr`, `tts`, `omni`, `web`. |

## 3. Índice de Decisões (`docs/adr/`)

| ADR | Tema | Status |
|---|---|---|
| `001-arquitetura` | Desenho original (contém erros históricos documentados) | Histórico |
| `002-revisao-multiagente` | Runtime: `omlx` para texto + áudio residente | ACEITO |
| `003-workflow-engine` | Motor headless + TUI + React Flow + Carbon (W7–W10) | ACEITO |
| `004-nucleo-mlx-audio` | `mlx-audio` como núcleo; registry local; "?" abre repo/HF | ACEITO |
| `spec-falador-graph v1.1` | Spec fina do motor (portas tipadas, cancel por seq, backpressure, V0–V7) | ACEITA |
| `005-cenario2-sotexto-sck` | Cenário 2 só-texto + captura SCK por app (sem eco) | ACEITO |
| `006-padroes-streaming-tempo-real` | `drop_oldest`, `interrupt` (barge-in), `turn.detector`, `trace`, export pós-sessão | IMPLEMENTADO |
| `007-rag-runbooks-conector-exec` | RAG local BM25 + `exec.command` (local/SSH) com 4 camadas de segurança | IMPLEMENTADO |
| `008-agente-tools-mcp` | `agent.tools` (`tool_calls` nativo) + porta `tool` + `tool.mcp` (`stdio`/HTTP) | IMPLEMENTADO |
| `011-output-unificado-e-instancias` | `out.speech` / `sink.captions` unificado, instâncias nomeadas, `isDefault` | IMPLEMENTADO |
| `012-assistente-ti-auditado` | Auditoria JSONL encadeada, `validateGoal` fail-closed, `save_report`, `goal.confirm` | IMPLEMENTADO |
| `013-fala-em-streaming` | `POST /tts-stream` PCM s16le 24 kHz + playback em paralelo | IMPLEMENTADO |

## 4. Fatos MEDIDOS (M4 Pro — não estimar sem re-medir)

| Fato / Componente | Medição Real | Fonte / Data |
|---|---|---|
| **Tradução live `Hy-MT3-1.8B-MLX-4bit` pós-P0/P1** | **322 completions**: prompt med **36** (máx **63**), dur med **0,12 s** (máx **0,41 s**), TTFT med **50 ms** (máx **110 ms**), ~165 tok/s | `logs/omlx.log` (2026-12-02 10:01–10:04) |
| **TTS live `Kokoro-82M-bf16` (`speed=1.25` nativo)** | **43 reqs `/tts-stream`**: total med **124 ms**, 1º chunk med **116 ms**; em frase longa (`478 KB`), `split_pattern` sub-cláusula derrubou 1º chunk de 455 → **109 ms** | `logs/tts.log` (2026-12-02 10:01–10:04) |
| **Estabilidade do fluxo live pós-P0/P1** | **0 duplicatas** de fala e **0 stalls** de 14–24 s (antes: ≥4 duplicatas e pausas de 14–24 s) | `logs/web.log` (2026-12-02 10:01–10:04) |
| **Veredito Granite Speech & STS All-in-One (`mlx-audio`)** | Granite 4.0/4.1/5.0 faz ASR+AST EN↔PT offline/chunked **sem TTS**; `turboctc` é EN-only ASR; nenhum STS (`moshi`, `nemotron_voicechat`, `lfm3_audio`, `mimo_audio`, `ming_v3_audio`, `haru`) faz input→translate→output PT↔EN em streaming. **3 estágios** é a única arquitetura streaming real PT↔EN hoje. | Auditoria código `.venv` 0.6.6 + GitHub `v0.6.9` (2026-12-02) |
| **Decisão `d1-2B-MLX-4bit`** | Frio 0,70 s; warm **~40 ms/decisão** (`omlx /v1/systemone`) | Benchmark M4 Pro |
| **`LFM3-Audio` / `LFM3-Omni` streaming** | `/tts-stream` 1º chunk: **247 ms** (LFM3-Audio) e **145 ms** (LFM3-Omni); `/asr-translate` offline: **0,31 s** | M4 Pro (2026-11-27) |
| **Agente + RAG + `exec.command`** | RAG BM25 `< 1 ms`; `agent.tools` + `exec_local` (`uptime` 11 ms) + gate fechou em **556 ms** | E2E `omlx :8080` (2026-11-21) |

## 5. Armadilhas & Lições Ativas (Não Repetir)

- **Streaming & Tradução (`translate-llm.ts`, `sinks.ts`, `queue.ts`)**:
  - `BoundedEdge.expiredNow()` e `push()` devem avaliar `head.ttl ?? this.opts.ttlMs` (senão `ttlMs` na aresta vira no-op). Arestas live devem usar `overflow: "drop_oldest"` + `ttlMs` curto (`1500/2500/4000 ms`).
  - `translate.llm` deve usar **`onToken` real** em `runStreamPartial` (nunca `() => {}`), emitir `out_stream` e `onCaption({ final: false })` token-a-token para a UI atualizar palavra-por-palavra, manter `computeAgreement` monotônica em `prevCommitted`, fatiar janelas `>= 28` palavras em cláusula (anti-O(N²)), reutilizar `inFlightPromise` no `final` quando `inFlightSrc === tailText`, e normalizar pontuação em `stripNgramLoop`.
  - `out.speech` (`sinks.ts`) emite `onCaption({ final: false })` imediato no `in_stream` (para legenda palavra-por-palavra), fala apenas `committed` estável, fatia sem pontuação em `>= 8` palavras (`drainCommittedClause`), rastreia `activeCtrls` (`Set`) para abortar também prefetches, usa `maxQueue=4` e alinha `final` por âncora/subsequência + dedup contra concatenação recente.
- **Runtimes & Modelos**:
  - `omlx`: Worktree sem `.env.falador` causa `401` em rajada (carregar de `$HOME/ml/falador/.env.falador`); LFM3-1.7B requer `enable_thinking: false`.
  - `mlx-audio`: `asr.transcript` exige path local do snapshot (`resolveLocalAsrModelPath`); apenas `nemotron_asr` e `voxtral_realtime` implementam `StreamingSession` para `/v1/realtime`.
  - `sts-sidecar.py`: usar `wfile.flush()` entre chunks no `/tts-stream`; passar `speed` nativo para Kokoro e manter `playbackRate=1.0` no `play-pcm`.
- **Áudio & Captura (`capture-sck.swift`)**:
  - Sempre atualizar `gateNames` (`["afplay", "ffplay", "play-pcm"]`) ao mudar o player; polling do `ProcessTapCapture` em `1.0 s`.
  - E2E de fala com SCK por app usa app dedicado (QuickTime), não Chrome com outras abas abertas.
- **Motor, Segurança & UI**:
  - Node 26 type-stripping não aceita parameter properties (`constructor(public x)`).
  - `runGraph` não deve `await` no `start()` de fontes contínuas; `maybeNaturalStop` exige `allStarted` e `inFlight === 0`; `stop()` permite `emit()` durante drain.
  - `exec.command`: `sshUser` vazio usa o usuário local; `classifyArgvRisk()` protege subcomandos mutantes; `opts.approved` vale só para aquela execução.
  - Carbon UI: `TableHead` = `<thead>`, `TableHeader` = `<th>`; `TabList` precisa ocultar `.cds--tabs__nav-item--close--hidden` e `.cds--tab--overflow-nav-button`; `overflow: visible` no runner bar e logs dropdown; `flex-shrink: 0` em itens de coluna flex com `overflow: hidden`; browser aberto pode sobrescrever flow editado no disco via `POST /api/flows`.

## 6. Estado Atual (2026-12-02)

- **Pipeline streaming otimizado e commitado (`cec56b1` + ajuste palavra-por-palavra pós-commit):**
  - Fluxos live validados (`4/4` `validateFlow`): `transcript.json`, `transcript-translate.json`, `transcript-translate-speech.json`, `transcript-translate-speech-fast.json`.
  - Últimas verificações locais: `143/143` testes Node (`falador-graph` + `decision-turn-translate` + `sinks-and-capture` + `asr-and-llm-paths`), `4/4` `services/test_tts_stream.py`, `bash -n faladorctl`.
- **Pendente / `NÃO VERIFICADO`:**
  - Teste E2E ao vivo na UI após legenda palavra-por-palavra (`onToken` + `out.speech`) e `FALADOR_ASR_DELAY_MS=320` (necessita `./faladorctl start omlx asr tts`).
  - Commit/push das alterações pós-`cec56b1` (legenda palavra-por-palavra + ASR 320 ms + limpeza deste `AGENTS.md`).
  - Upgrade opcional de `mlx-audio` `0.6.6 → 0.6.9` preservando os 4 patches locais do `server.py`.

## 7. Protocolo de Atualização deste Arquivo

1. Substituir fatos e métricas superadas no lugar de apenas anexar linhas novas; manter **< 20 KB** para evitar truncamento no carregamento de contexto.
2. Novo fato medido → §4; nova decisão → ADR + §3; nova armadilha → §5; estado atual → §6; sempre marcar `NÃO VERIFICADO` o que não foi executado.
