# Design: `full.translate.omlx` — Pipeline Completo Unificado no `oMLX :8080`

Data: 2026-12-02  
Status: **Proposto (aguardando aprovação)**  
Escopo: Criar o nó `full.translate.omlx` na categoria **Speech Translation**, remover o antigo `asr.realtime.translate` e adicionar o workflow `apps/tui/flows/full-translate-omlx.json`.

---

## 1. Intenção e Motivação

Hoje o fluxo de tradução + fala em tempo real depende de 4 processos separados (`omlx :8080`, `mlx_audio :8090`, `sts-sidecar :8091` e `omni-sidecar :8092`). A auditoria direta do `oMLX.app` (`/Applications/oMLX.app/Contents/Resources/omlx/`) mostrou que o próprio `oMLX :8080` já implementa nativamente os 3 estágios sobre um único `EnginePool`:

1. **STT Realtime:** `WS /v1/audio/transcriptions/realtime`
2. **Tradução / LLM:** `POST /v1/chat/completions` (`stream: true`)
3. **TTS Streaming & Vozes:** `POST /v1/audio/speech` (`stream: true`) e `GET /v1/audio/voices?model=...`

O objetivo do **`full.translate.omlx`** é concentrar toda a inferência de STT + Tradução + TTS em **um único nó e um único servidor (`oMLX :8080`)**, mantendo **todas as opções disponíveis visíveis e alteráveis** tanto no Builder quanto no Runner, e preservando intactos os nós e fluxos atuais (`asr.transcript`, `translate.llm`, `out.speech`).

---

## 2. Objetivos, Não-Objetivos e Anti-Objetivos

### Objetivos
- **1 único servidor (`oMLX :8080`):** não exigir `:8090`, `:8091` ou `:8092` para o workflow `full-translate-omlx`.
- **Descoberta dinâmica sem limites:** **todos** os modelos expostos por `GET /v1/models` do `oMLX` aparecem automaticamente em cada função (se houver 5 ou 50 modelos, todos aparecem).
- **Tudo alterável:** todos os parâmetros de STT, Tradução, TTS, Idioma, Voz e Velocidade permanecem editáveis no Builder e nos controles do Runner.
- **Vozes dinâmicas reais:** consultar `GET /v1/audio/voices?model=...` no `oMLX` (via proxy no host `web-server.mjs`) para popular todas as vozes reais de cada modelo TTS.
- **Zero auto-detect no idioma de saída:** `targetLanguage` é seleção direta obrigatória (sem auto-detect) e comanda tanto a tradução quanto o TTS.
- **Legenda palavra-por-palavra + fala estável:** texto cresce token-a-token via `onToken` enquanto a fala sintetiza apenas cláusulas `committed` estáveis.
- **Componível:** suporta modo só-legenda (`ttsModel = '—'`) e saídas opcionais (`out_stream`, `out_txt`) para encadeamento no grafo.

### Não-Objetivos
- Não modificar os nós existentes (`asr.transcript`, `translate.llm`, `out.speech`) nem os workflows antigos.
- Não baixar novos modelos nem alterar configurações internas do `oMLX.app`.

### Anti-Objetivos
- Listas hardcoded ou truncadas de modelos/vozes.
- Detecção automática de idioma no TTS (causa erro de sotaque/idioma em cláusulas curtas).
- Ocultar parâmetros ou remover controles de alteração na UI.

---

## 3. Abordagens Consideradas

| Abordagem | Descrição | Trade-offs | Decisão |
|---|---|---|---|
| **A. Nó dedicado `full.translate.omlx` nativo para o protocolo `oMLX :8080`** | Novo nó autocontido em `packages/falador-nodes/src/full-translate-omlx.ts` falando direto com `/v1/audio/transcriptions/realtime`, `/v1/chat/completions` e `/v1/audio/speech`, reutilizando os helpers puros de `translate-llm.ts`. | Isolamento total sem risco de quebrar `asr.transcript`/`out.speech`; fácil de dividir entre especialistas Orca. | **Escolhida** |
| **B. Sub-grafo interno reaproveitando os 3 nós existentes** | Adaptar `asr.transcript` e `out.speech` para suportarem 2 protocolos WS e 2 formatos TTS diferentes. | Alto acoplamento e risco de regressão nos fluxos atuais por misturar contratos incompatíveis (`mlx-audio /v1/realtime` com `server_vad` vs `oMLX /v1/audio/transcriptions/realtime` push-binário sem VAD). | Descartada |

---

## 4. Contrato Técnico do Nó `full.translate.omlx`

### 4.1 Portas e Bindings
- **Entradas:**
  - `in_wav` (`audio_chunk`, `required: false`) — PCM16 16 kHz mono vindo de `capture`.
  - `in_txt` (`phrase`, `required: false`, `multi: true`) — texto direto (ex.: `input.chat` ou testes).
- **Saídas:**
  - `out_stream` (`tokens_parcial`, `required: false`) — `{ text, committed, draft, final }`.
  - `out_txt` (`phrase`, `required: false`) — frase traduzida final.
- **Bindings:** `__onCaption`, `__isAudioMuted`, `__registerAudioMuteListener`, `__registerReset`.

### 4.2 Parâmetros Configuráveis (100% Editáveis)
- **Conexão & Modelos:**
  - `baseUrl`: default `http://127.0.0.1:8080`
  - `sttModel`: qualquer modelo `audio_stt` do `oMLX` (default: `mlx-community--nemotron-3.5-asr-streaming-0.6b`)
  - `translateModel`: qualquer modelo `llm`/`vlm` do `oMLX` (default: `Hy-MT3-1.8B-MLX-4bit`)
  - `ttsModel`: qualquer modelo TTS/speech do `oMLX` ou `—` para só legenda (default: dinâmico, priorizando Kokoro se disponível ou `LiquidAI--LFM3-Audio-2B-MLX-8bit`)
- **Idiomas, Voz & Velocidade:**
  - `sourceLanguage`: opcional (`""` = auto-detect na origem)
  - `targetLanguage`: obrigatório (`LANGS`, default `'Portuguese'`, sem auto-detect)
  - `voice`: dinâmico via `/api/omlx/voices` (inclui `female`/`male` quando aplicável + vozes reais do modelo)
  - `ttsSpeed`: `0.75` a `2.0` (default `1.25`)
- **Streaming & Tuning:**
  - `waitK` (`3`), `minIntervalMs` (`200`), `silenceFlushMs` (`600`), `maxQueue` (`3`), `temperature` (`0.0`), `maxTokens` (`256`), `logprobThreshold` (`0.45`).

### 4.3 Arquitetura Interna (3 Estágios sobre `:8080`)
1. **Estágio 1 — STT (`WS /v1/audio/transcriptions/realtime`):**
   - Handshake JSON inicial: `{"type": "start", "model": sttModel, "api_key": FALADOR_OMLX_API_KEY, "language": isoSourceLang || undefined}`.
   - Envia chunks binários `Int16 16 kHz mono` após receber `{"type": "ready"}` (buffer pré-abertura limitado a `1200 ms`).
   - Como o `oMLX` emite `transcript.delta` contínuo sem evento `speech_stopped` de servidor, o nó fecha segmentos por: (a) pontuação final `[.!?]`, (b) inatividade de delta (`silenceFlushMs`, default `600 ms`), ou (c) corte em cláusula `>= 28` palavras (anti-O(N²)).
2. **Estágio 2 — Tradução (`POST /v1/chat/completions`):**
   - Reutiliza `buildMessages`, `resolveTranslateAdapter`, `computeAgreement`, `stripNgramLoop` e `sanitizeTranslation` de `translate-llm.ts`.
   - `onToken` real emite `out_stream` (`final: false`) e `onCaption({ final: false })` palavra-por-palavra.
   - `LocalAgreement-2` monotônico libera `committed` estável para o estágio de fala; `final` reaproveita `inFlightPromise` quando `inFlightSrc === tailText`.
3. **Estágio 3 — TTS (`POST /v1/audio/speech` + `play-pcm`):**
   - Se `ttsModel` for vazio/`—`, apenas emite legendas e portas de saída (modo só-texto).
   - Caso contrário, envia `POST /v1/audio/speech` com `{ model: ttsModel, input: clause, voice: resolvedVoice, language: targetLanguage, speed: ttsSpeed, stream: true, response_format: "wav" }` e `Authorization: Bearer ...`.
   - Lê os primeiros 44 bytes do stream para extrair o `sampleRate` real do header RIFF/WAV e envia os chunks PCM seguintes diretamente ao `play-pcm --rate <sr> --speed 1`.
   - Para modelos estilo Kokoro sem voz explícita por idioma, resolve o prefixo de voz compatível com `targetLanguage` quando `voice` for `male`/`female`.
   - Rastreia `activeCtrls` (`Set<AbortController>`), prefetch do próximo item e respeita `__isAudioMuted` / `__registerAudioMuteListener` + `maxQueue`.

---

## 5. Backend Host, UI (Builder & Runner) e Descoberta Dinâmica

1. **`apps/web-server.mjs`:**
   - Novo endpoint `GET /api/omlx/voices?model=<id>` fazendo proxy autenticado para `GET ${omlxUrl}/v1/audio/voices?model=...` (retornando `{ model, voices }`).
2. **Builder (`apps/web/src/data.ts`, `NodeEditor.tsx`):**
   - Categoria `Speech Translation` (`id: 'omni'`) passa a conter `['full.translate.omlx']` (substituindo `asr.realtime.translate`).
   - `serviceOfNode('full.translate.omlx')` retorna `'omlx'`.
   - `NodeEditor.tsx` filtra dinamicamente **todos** os modelos do `oMLX` para cada campo (`sttModel`, `translateModel`, `ttsModel`) sem limite fixo e busca as vozes via `/api/omlx/voices` quando `ttsModel` muda.
   - `PARAM_HELP['full.translate.omlx']` expõe todos os parâmetros editáveis com labels claros.
3. **Runner (`apps/web/src/live-utils.ts`, `LiveView.tsx`, `App.tsx`, `run-flow.mjs`):**
   - `deriveStages` expõe controles ao vivo editáveis no Runner para `full.translate.omlx`: `sttModel`, `translateModel`, `ttsModel` (com `—`), `sourceLanguage`, `targetLanguage` (dropdown direto sem auto-detect), `voice` (dinâmico) e `ttsSpeed`.
   - `run-flow.mjs` vincula `__onCaption`, `__isAudioMuted`, `__registerAudioMuteListener` e `__registerReset` para `full.translate.omlx`.

---

## 6. Remoção de `asr.realtime.translate` e Novo Workflow

- **Remoção:**
  - Apagar `packages/falador-nodes/src/asr-lfm3.ts` e remover seu registro de `packages/falador-nodes/src/index.ts`.
  - Atualizar/substituir referências e testes em `packages/falador-nodes/test/{nodes.test.ts, translate-and-approve.test.ts, asr-and-llm-paths.test.ts}`.
  - Substituir referências na UI (`data.ts`, `live-utils.ts`, `NodeEditor.tsx`, `App.tsx`, `LiveView.tsx`).
- **Novo Workflow:**
  - `apps/tui/flows/full-translate-omlx.json`: 2 nós (`capture1` → `full1`), aresta `capture1.out_wav -> full1.in_wav` (`capacity: 32, overflow: "drop_oldest", ttlMs: 1500`).

---

## 7. Estratégia de Implementação (Orca) e Verificação

Após aprovação deste design doc e geração do plano (`writing-plans`), a execução será orquestrada via **3 especialistas Orca paralelos**:
1. **Worker 1 (Nó & Testes):** `full-translate-omlx.ts`, remoção de `asr-lfm3.ts`, `index.ts`, export de helpers em `translate-llm.ts`, testes unitários com fake WS/HTTP.
2. **Worker 2 (Host & Fluxo):** `/api/omlx/voices` em `web-server.mjs`, `run-flow.mjs`, `apps/tui/flows/full-translate-omlx.json`, validação `validateFlow`.
3. **Worker 3 (UI Builder & Runner):** `data.ts`, `live-utils.ts`, `NodeEditor.tsx`, `LiveView.tsx`, `App.tsx`, `tsc --noEmit` + `vite build`.

**Critérios de verificação final:**
- Suíte Node completa verde (`falador-graph` + `falador-nodes` + `falador-cli`).
- `validateFlow` OK em `full-translate-omlx.json` e nos demais fluxos.
- `apps/web` `tsc --noEmit` + `vite build` verdes.
- Smoke test ao vivo contra `oMLX :8080` (`WS /v1/audio/transcriptions/realtime` + `POST /v1/audio/speech` + `GET /v1/audio/voices`).
