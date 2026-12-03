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
| **omlx** (`:8080`) | `oMLX.app` (Apache-2.0) | STT (`WS /v1/audio/transcriptions/realtime`), Tradução (`POST /v1/chat/completions`), TTS (`POST /v1/audio/speech` stream WAV), Vozes (`GET /v1/audio/voices`), Decisão (`d1-2B` via `/v1/systemone`) | Base do novo nó unificado `full.translate.omlx`. Exige `FALADOR_OMLX_API_KEY` (`.env.falador`); `chat_template_kwargs: {"enable_thinking": false}` em thinking models; `hf_cache_enabled: true` descobre modelos locais. |
| **mlx-audio** (`:8090`) | `0.6.6` (`.venv`, MIT) | Server OpenAI-compat `WS /v1/realtime` (`StreamingSession` + Silero `server_vad`) | **ALERTA:** `.venv/.../mlx_audio/server.py` tem **4 patches locais não versionados** (`_json_default`, Silero `_speech_segments`, filtro `_STT_EXTRA_KWARGS`, override `task="asr"`). Upstream `v0.6.9` traz fixes de Kokoro/Voxtral/PCM. |
| **Nemotron 3.5 ASR 0.6B** | `mlx-community/nemotron-3.5-asr-streaming-0.6b` | STT streaming real via `WS /v1/realtime` (`16 kHz` mono, 40 locales incl. PT/EN) | Presets `att_context_size`: `80 / 320 / 560 / 1120 ms`. `faladorctl` define `FALADOR_ASR_DELAY_MS` default **`320` ms** (`--realtime-transcription-delay-ms`). |
| **Hy-MT3-1.8B-MLX-4bit** | `netprojects/Hy-MT3-1.8B-MLX-4bit` | Tradutor principal (`translate.llm` via `omlx :8080`) | Prompt direto Tencent (sem `system`); `temperature=0.0` (greedy, sem `top_p`/`top_k`) + `repetition_penalty=1.05`. |
| **Kokoro-82M-bf16** (`:8091`) | `mlx-community/Kokoro-82M-bf16` | TTS principal (`services/sts-sidecar.py`, PCM s16le `24 kHz`) | Suporta PT (`pm_alex`/`pf_dora`) e EN (`am_adam`/`af_heart`), `speed=1.25` nativo e `split_pattern` sub-cláusula (`> 80 chars`). |
| **LFM3-Audio-2B / LFM3-Omni-2B** | `:8091` (`sts-sidecar.py`) / `:8092` (`omni-sidecar.py`) | TTS streaming (`stream_slots`, 24 kHz) e ASR+tradução offline (`/asr-translate`) | `LFM3-Audio` faz streaming **só na saída** (`stream_slots`), NÃO tem streaming de entrada. |
| **d1-2B / d1-Omni-2B** | `LiquidAI--d1-2B-MLX-4bit` | Decisão calibrada (`/v1/systemone`, 1 forward pass) | Usado em `decision.llm` e `turn.detector` (`LiquidAI--d1-2B-MLX-4bit`). |
| **Captura & Playback Swift** | `services/capture-sck.swift`, `services/play-pcm.swift` | Captura `16 kHz` via Core Audio Process Tap (`TODOS`) ou SCK por app; playback CoreAudio | `capture-sck` exclui `afplay`, `ffplay` e `play-pcm` no `gateNames`; `play-pcm` roda em `playbackRate=1.0` quando Kokoro usa `speed=1.25` nativo. |
| **Host Web & Orquestração** | `apps/web-server.mjs` (`:8787`), `packages/falador-cli/run-flow.mjs`, `./faladorctl` | Builder + Runner SSE/NDJSON + API `/api/*` + controle de processos | `faladorctl` gerencia `omlx`, `asr`, `tts`, `omni`, `web`. `GET /api/sidecar/voices?url=` é loopback-only. |

**Pipelines × portas (não confundir):** `full-translate-omlx` usa **só `:8080`** (STT+Trad+TTS no oMLX); `transcript*` usam `:8090` (ASR) + `:8080` (tradução) e, com fala, `:8091` (sidecar); `entrevista`/`especialista-ti`/`agente-workflows` usam `:8090` + `:8080` + `:8091`/`:8092`. Mapa completo em `run.md` §4c. `.web-run.tmp.json` **não é pipeline** — é o retrato do último run da tela (gitignored).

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
| `014-tts-voz-idioma-prompt-por-modelo` | Voz/idioma REAIS por família (`tts-dictionary.ts`), `GET /voices`, prompt automático da língua, greedy = voz estável | ACEITO (E2E na UI pendente) |

## 4. Fatos MEDIDOS (M4 Pro — não estimar sem re-medir)

| Fato / Componente | Medição Real | Fonte / Data |
|---|---|---|
| **Tradução live `Hy-MT3-1.8B-MLX-4bit` pós-P0/P1** | **322 completions**: prompt med **36** (máx **63**), dur med **0,12 s** (máx **0,41 s**), TTFT med **50 ms** (máx **110 ms**), ~165 tok/s | `logs/omlx.log` (2026-12-02 10:01–10:04) |
| **TTS live `Kokoro-82M-bf16` (`speed=1.25` nativo)** | **43 reqs `/tts-stream`**: total med **124 ms**, 1o chunk med **116 ms**; em frase longa (`478 KB`), `split_pattern` sub-cláusula derrubou 1o chunk de 455 → **109 ms** | `logs/tts.log` (2026-12-02 10:01–10:04) |
| **Estabilidade de voz `Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit`** | Mesmo texto/timbre (`ryan`, PT) 3×: **`temperature=0.9` (default do checkpoint)** → F0 mediana **129,7 / 231,9 / 161,1 Hz** (~1 oitava de variação = “outra pessoa” a cada frase); **`0.3`** → 120,9 / 127,3 / 110,6 Hz; **`0.0`+`top_k=1` (greedy)** → **105,7 Hz idêntico**, 3 arquivos PCM com **md5 igual** | Medição local `:8099` (2026-12-03) |
| **Estabilidade do fluxo live pós-P0/P1** | **0 duplicatas** de fala e **0 stalls** de 14–24 s (antes: ≥4 duplicatas e pausas de 14–24 s) | `logs/web.log` (2026-12-02 10:01–10:04) |
| **Veredito Granite Speech & STS All-in-One (`mlx-audio`)** | Granite 4.0/4.1/5.0 faz ASR+AST EN↔PT offline/chunked **sem TTS**; `turboctc` é EN-only ASR; nenhum STS (`moshi`, `nemotron_voicechat`, `lfm3_audio`, `mimo_audio`, `ming_v3_audio`, `haru`) faz input→translate→output PT↔EN em streaming. **3 estágios** é a única arquitetura streaming real PT↔EN hoje. | Auditoria código `.venv` 0.6.6 + GitHub `v0.6.9` (2026-12-02) |
| **Decisão `d1-2B-MLX-4bit`** | Frio 0,70 s; warm **~40 ms/decisão** (`omlx /v1/systemone`) | Benchmark M4 Pro |
| **`LFM3-Audio` / `LFM3-Omni` streaming** | `/tts-stream` 1º chunk: **247 ms** (LFM3-Audio) e **145 ms** (LFM3-Omni); `/asr-translate` offline: **0,31 s** | M4 Pro (2026-11-27) |
| **Agente + RAG + `exec.command`** | RAG BM25 `< 1 ms`; `agent.tools` + `exec_local` (`uptime` 11 ms) + gate fechou em **556 ms** | E2E `omlx :8080` (2026-11-21) |

## 5. Armadilhas & Lições Ativas (Não Repetir)

- **Streaming & Tradução (`translate-llm.ts`, `sinks.ts`, `queue.ts`)**:
  - **Nó unificado = 1 nó, 3 COMPONENTES VISÍVEIS.** `full.translate.omlx` publica caption com `stage: 'stt' | 'translate' | 'tts'` (evento `caption` → `run-flow.mjs` → `Caption.stage`); a UI nomeia e colore por estágio: **STT `#14b8a6`, Translate `#8b5cf6`, TTS `#ec4899`** — as MESMAS cores de `asr.transcript`/`translate.llm`/`out.speech` em qualquer pipeline. A pílula de serviço continua por serviço (OMLX `#f59e0b`). O mini-mapa expande o nó em 3 caixas (STT→Translate→TTS) e a legenda de logs mostra as 3 cores.
  - `BoundedEdge.expiredNow()` e `push()` devem avaliar `head.ttl ?? this.opts.ttlMs` (senão `ttlMs` na aresta vira no-op). Arestas live devem usar `overflow: "drop_oldest"` + `ttlMs` curto (`1500/2500/4000 ms`).
  - `translate.llm` deve usar **`onToken` real** em `runStreamPartial` (nunca `() => {}`), emitir `out_stream` e `onCaption({ final: false })` token-a-token para a UI atualizar palavra-por-palavra, manter `computeAgreement` monotônica em `prevCommitted`, fatiar janelas `>= 28` palavras em cláusula (anti-O(N²)), reutilizar `inFlightPromise` no `final` quando `inFlightSrc === tailText`, e normalizar pontuação em `stripNgramLoop`.
  - `out.speech` (`sinks.ts`) emite `onCaption({ final: false })` imediato no `in_stream` (para legenda palavra-por-palavra), fala apenas `committed` estável, fatia sem pontuação em `>= 8` palavras (`drainCommittedClause`), rastreia `activeCtrls` (`Set`) para abortar também prefetches, usa `maxQueue=4` e alinha `final` por âncora/subsequência + dedup contra concatenação recente.
- **Runtimes & Modelos**:
  - `omlx`: Worktree sem `.env.falador` causa `401` em rajada (carregar de `$HOME/ml/falador/.env.falador`); LFM3-1.7B requer `enable_thinking: false`.
  - `omlx /v1/audio/speech`: **cada modelo seta idioma de um jeito** — LFM3-Audio/Omni só aceita 18 idiomas (`engine/lfm3_speech.py: LANGUAGES`) via ISO/nome dentro do prompt de sistema (fora da lista = **500**) e **ignora `speed`** (o 1.25x é aplicado no `play-pcm --speed`); Kokoro usa `lang_code` de UMA letra (`a/b/e/f/h/i/p/j/z`) e o prefixo da voz (`lang_code` de nome quebra o G2P); `macos-say` usa locale. `encodeTtsLanguage()` traduz isso e **omite** o campo quando o modelo não aceita (nunca 500).
  - `mlx-audio`: `asr.transcript` exige path local do snapshot (`resolveLocalAsrModelPath`); apenas `nemotron_asr` e `voxtral_realtime` implementam `StreamingSession` para `/v1/realtime`.
  - `sts-sidecar.py`: usar `wfile.flush()` entre chunks no `/tts-stream`; passar `speed` nativo para Kokoro e manter `playbackRate=1.0` no `play-pcm`.
  - `sts-sidecar.py /tts` e `/tts-stream`: **a voz é obrigatória e nunca vai vazia**. `GET /voices` publica `voices` (`get_supported_speakers()`) e `languages` (`get_supported_languages()`); `_resolve_voice()` resolve gênero/nome → timbre REAL (prefere o nativo do idioma; sem nativo, timbre nativo de inglês; respeita o gênero) e `_resolve_language()` troca idioma fora da lista por `auto` **com aviso** — omitir `voice` num CustomVoice (Qwen3-TTS) dá **500**, e idioma inválido é ignorado em silêncio pelo modelo. Warmup usa speaker válido. A UI busca as listas via `GET /api/sidecar/voices?url=...` (loopback-only) no `NodeEditor` e no Runner (drops de voz e de língua).
  - **Qwen3-TTS CustomVoice (model card HF)**: 9 timbres com idioma nativo (`ryan/aiden`=EN, `ono_anna`=JA, `sohee`=KO, `vivian/serena/uncle_fu`=ZH, `dylan`=Pequim, `eric`=Sichuan) e **10 idiomas** (sem timbre nativo em PT/ES/FR/DE/IT/RU). **Não tem timbre 'male'/'female'** — gênero só existe como preferência. `_auto_instruct()` monta o **prompt automático da língua** (`"Speak in <X> with a natural <X> accent..."`), então trocar o idioma no Runner troca o prompt sem editar nada. **Sampling padrão é greedy** (`temperature 0.0 / top_k 1`): com o default do checkpoint (`0.9/50`) o timbre mudava a cada frase; o corpo da requisição pode sobrescrever `temperature`/`top_k`.
- **Áudio & Captura (`capture-sck.swift`)**:
  - Sempre atualizar `gateNames` (`["afplay", "ffplay", "play-pcm"]`) ao mudar o player; polling do `ProcessTapCapture` em `1.0 s`.
  - E2E de fala com SCK por app usa app dedicado (QuickTime), não Chrome com outras abas abertas.
- **Motor, Segurança & UI**:
  - Node 26 type-stripping não aceita parameter properties (`constructor(public x)`).
  - `runGraph` não deve `await` no `start()` de fontes contínuas; `maybeNaturalStop` exige `allStarted` e `inFlight === 0`; `stop()` permite `emit()` durante drain.
  - `exec.command`: `sshUser` vazio usa o usuário local; `classifyArgvRisk()` protege subcomandos mutantes; `opts.approved` vale só para aquela execução.
  - Carbon UI: `TableHead` = `<thead>`, `TableHeader` = `<th>`; `TabList` precisa ocultar `.cds--tabs__nav-item--close--hidden` e `.cds--tab--overflow-nav-button`; `overflow: visible` no runner bar e logs dropdown; `flex-shrink: 0` em itens de coluna flex com `overflow: hidden`; browser aberto pode sobrescrever flow editado no disco via `POST /api/flows`.

## 6. Estado Atual (2026-12-02)

- **Novo componente `full.translate.omlx` + remoção de `asr.realtime.translate` (Orca `run_84cff6511ca7`):**
  - Nó `full.translate.omlx` (categoria `Speech Translation`, workflow `apps/tui/flows/full-translate-omlx.json`) concentra STT + Tradução + TTS 100% no `oMLX :8080`, com descoberta dinâmica sem limites (`sttModel`, `translateModel`, `ttsModel` incl. `—`, `voice` via `GET /api/omlx/voices` → `GET :8080/v1/audio/voices`) e controles editáveis no Builder e no Runner.
  - `out.speech` teve auto-detect de idioma removido (usa sempre `targetLanguage` selecionado na tela, com dropdown direto + Voz + Velocidade).
  - **Nomes e cores por componente (2026-12-02):** `asr.transcript` → **STT** (antes "Transcription"), `out.speech` → **TTS** (antes "Speech"); o nó unificado exibe **STT / Translate / TTS** (stage bar, cards da conversa, mini-mapa e legenda de logs) com `STT #14b8a6`, `Translate #8b5cf6`, `TTS #ec4899` — iguais aos nós separados. Removido o "tempo em s" (ex.: `0.04s`) dos cards da conversa.
  - **`ttsLanguage` (idioma da FALA) no nó unificado:** escolha direta no Runner (coluna TTS, antes ausente); vazio = herda `targetLanguage`. `encodeTtsLanguage()` traduz por família: LFM3 → ISO (18 idiomas), Kokoro → letra, `macos-say` → locale; sem suporte → omite o campo (nunca 500).
  - `full.translate.omlx` agora publica **card STT** (texto de origem) além do card Translate e do áudio TTS.
  - Fluxos live validados (`5/5` `validateFlow`): `full-translate-omlx.json`, `transcript.json`, `transcript-translate.json`, `transcript-translate-speech.json`, `transcript-translate-speech-fast.json`.
  - Últimas verificações locais: **`278/280`** testes Node em `packages/falador-nodes/test` (2 skipped; inclui `8/8` de `full-translate-omlx`), `apps/web` `tsc --noEmit` + `vite build`, `0` referências restantes a `asr.realtime.translate`.
- **Pendente / `NÃO VERIFICADO`:**
  - Teste E2E ao vivo do fluxo `full-translate-omlx` contra `oMLX :8080` (`./faladorctl start omlx` + `Cmd+R` na UI).
  - Commit/push das alterações atuais (remoção auto-detect no `out.speech` + `full.translate.omlx`).
  - Upgrade opcional de `mlx-audio` `0.6.6 → 0.6.9` preservando os 4 patches locais do `server.py`.

## 7. Protocolo de Atualização deste Arquivo

1. Substituir fatos e métricas superadas no lugar de apenas anexar linhas novas; manter **< 20 KB** para evitar truncamento no carregamento de contexto.
2. Novo fato medido → §4; nova decisão → ADR + §3; nova armadilha → §5; estado atual → §6; sempre marcar `NÃO VERIFICADO` o que não foi executado.
