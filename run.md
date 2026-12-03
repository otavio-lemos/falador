# run.md — Guia de operação do Falador (subir · usar · derrubar)

> Como subir todos os serviços, acessar a UI, rodar testes e desligar tudo.
> Última atualização: 2026-11-28. Hardware de referência: MacBook Pro M4 Pro 48 GB.
> Regra de ouro: **modelos são RESIDENTES** (carga fria 1,5–1,8 s — nunca recarregar por utterance, AGENTS.md §4/L2).

---

## 1. Mapa dos serviços

| Porta | Serviço | O que faz | Modelo residente |
|---|---|---|---|
| **8080** | `omlx-server` (brew, Apache-2.0) | LLM texto, OpenAI-compat (SSE) + `/v1/systemone` | `LFM3-Omni-2B-MLX-8bit` / `LFM3-1.7B-MLX-4bit` / `d1-2B-MLX-4bit` |
| **8090** | `python -m mlx_audio.server` | ASR **streaming** OpenAI Realtime subset (`/v1/realtime`) | `nemotron-3.5-asr-streaming-0.6b` (40 idiomas, auto-detect EN/PT; Voxtral-4B também suportado) |
| **8091** | `services/sts-sidecar.py` (nosso) | `POST /tts` (WAV) + `POST /tts-stream` (PCM por frame) + `GET /voices` (timbres e idiomas do modelo) + `GET /health` + `POST /asr-translate` (tradução nativa por janela, `role:"system"`) | `Kokoro-82M-bf16` (padrão do `faladorctl`); `LFM3-Audio-2B-MLX-8bit`, `Qwen3-TTS-...-CustomVoice` via `FALADOR_TTS_MODEL=<snapshot>` |
| **8092** | `services/omni-sidecar.py` (nosso) | mesmos endpoints do 8091 (`/tts`, `/tts-stream`, `/asr-translate` via `stream_slots` `generation_mode="text"`) | `LFM3-Omni-2B-MLX-8bit` |
| **8787** | `apps/web-server.mjs` (nosso, zero-dep) | UI web + host: catálogo, flows, run NDJSON/SSE, gates | — (spawn do runner) |

Nenhum serviço sai para a rede — tudo bind em `127.0.0.1`.

---

## 2. Subir tudo — `faladorctl` (jeito fácil): start · stop · restart · status

```bash
cd "$(git rev-parse --show-toplevel)"   # raiz do checkout (no Mac do dono: ~/ml/falador)
./faladorctl status      # lista TODOS os serviços: omlx asr tts web (pid + o que é + PARADO/✔)
./faladorctl start       # sobe os 4 (espera carga dos modelos; logs em logs/<nome>.log)
./faladorctl stop        # derruba TODOS (SIGTERM; SIGKILL só no teimoso)
./faladorctl restart     # stop → espera porta liberar → start
```

Todos os comandos sempre listam os 4 serviços individualmente. O `status` mostra pid e o comando real de cada um. Sob o capô, o `start` é exatamente os comandos da §3 — os logs caem em `logs/omlx.log`, `logs/asr.log`, `logs/tts.log`, `logs/web.log`.

> Se portas estiverem ocupadas por processos zumbis antigos, o `stop` cuida deles antes do `start`.

---

## 3. Subir manualmente, um a um (ordem importa: LLM → ASR → TTS → host)

Abra um **terminal para cada serviço** (ou use `nohup … &`). Não iniciar dentro do shell agent comum — o processo morre quando o comando termina.

**1) LLM (omlx, :8080)**

```bash
cd "$(git rev-parse --show-toplevel)"
omlx serve --model-dir ~/.omlx/models --host 127.0.0.1 --port 8080
```

> `~/.omlx/models` precisa conter o symlink pro snapshot do HF (`LiquidAI--LFM3-1.7B-MLX-4bit`).
> omlx 0.8.0 NÃO aceita modelo na linha do `serve` — só `--model-dir` (AGENTS.md §4).

**2) ASR streaming (mlx-audio server, :8090)**

```bash
cd "$(git rev-parse --show-toplevel)"
.venv/bin/python .venv/lib/python3.12/site-packages/mlx_audio/server.py \
  --host 127.0.0.1 --port 8090 \
  --realtime-model "$HOME/.cache/huggingface/hub/models--mlx-community--Voxtral-Mini-4B-Realtime-2602-4bit/snapshots/fdebf7b2af834a1db4b8a3c99ab7480b333adf9e"
```

> Só modelos com contrato `StreamingSession` (feed/step/close) funcionam no `/v1/realtime`: **Voxtral** e `voxtral_realtime`. LFM3-Audio NÃO — o WS rejeita com "does not support streaming" (AGENTS.md §4).

**3) TTS (sidecar, :8091)**

O `faladorctl` sobe o `:8091` com **Kokoro** (modelo que `transcript-translate-speech.json` declara; `out.speech` recusa o run se o modelo carregado divergir). Para o LFM3-Audio (tradução nativa por janela em `/asr-translate`), suba com override:

```bash
FALADOR_TTS_MODEL="$HOME/.cache/huggingface/hub/models--LiquidAI--LFM3-Audio-2B-MLX-8bit/snapshots/000ea4f93adbfdabd4b24295b5e838f6a1f0ffa8" \
  ./faladorctl restart
```

Manual:

```bash
cd "$(git rev-parse --show-toplevel)"
.venv/bin/python services/sts-sidecar.py \
  --model "$(ls -d "$HOME"/.cache/huggingface/hub/models--mlx-community--Kokoro-82M-bf16/snapshots/*/ | head -1)" \
  --port 8091
```

Espera ~1,5–1,8 s de carga e imprime `[sts-sidecar] PRONTO`.

**Voz, idioma e prompt (ADR-014)** — o sidecar resolve tudo por modelo; nenhum argumento de voz sai inválido:

```bash
curl -s http://127.0.0.1:8091/voices
# {"model": "...", "backend": "tts",
#  "voices": ["serena","vivian","uncle_fu","ryan","aiden","ono_anna","sohee","eric","dylan"],
#  "languages": ["chinese","english",..."portuguese",...]}

curl -s "http://127.0.0.1:8787/api/sidecar/voices?url=http://127.0.0.1:8091"   # mesmo conteúdo via host (loopback-only)
```

- `voice` pode ser **nome real** (`ryan`) ou **gênero** (`male`/`female`): o gênero vira timbre real, preferindo o nativo do idioma (ver `tts-dictionary.ts`).
- `language` é validado contra os idiomas do modelo; fora da lista → `auto` **com aviso** no log.
- O **prompt** (`instruct`) é gerado a partir do idioma — trocar a língua no Runner troca o prompt.
- Sampling padrão **greedy** (`temperature 0`/`top_k 1`) = voz idêntica em toda frase; o corpo pode sobrescrever `temperature`/`top_k`.
- O log de cada fala mostra: `POST /tts-stream 200 (...) lang= voice= speed= temp= top_k= bytes= prompt='...'`.

**4) Host web + UI (:8787)**

```bash
cd "$(git rev-parse --show-toplevel)"/apps
node web-server.mjs
```

> Antes de subir, se a UI mudou: `cd apps/web && npx vite build` (o host serve `apps/web/dist`).
> O host spawn o runner oficial (`packages/falador-cli/run-flow.mjs`) para cada run.

---

## 4. Verificar que está tudo no ar (saúde)

```bash
curl -s http://127.0.0.1:8080/v1/models | head -c 120   # lista LFM3-1.7B
curl -s http://127.0.0.1:8090/v1/models | head -c 120   # lista Voxtral
curl -s http://127.0.0.1:8091/health                    # {"model": "...", "ready": true}
curl -s http://127.0.0.1:8787/api/catalog | head -c 120 # catálogo de nós
```

Check positivo rápido, ponta a ponta (fala EN → tradução nativa PT, ~1 s):

```bash
curl -s -X POST http://127.0.0.1:8091/tts -H 'Content-Type: application/json' \
  -d '{"text":"Hello, this is a smoke test.","language":"English","voice":"female","sample_rate":24000}' \
  -o /tmp/smoke.wav
python3 - <<'EOF'
import base64, json, urllib.request
wav = open('/tmp/smoke.wav','rb').read()
req = urllib.request.Request('http://127.0.0.1:8091/asr-translate',
  data=json.dumps({'audioB64': base64.b64encode(wav).decode(),
    'instruction': 'Translate the following speech into Brazilian Portuguese in text form. Respond in text.',
    'sample_rate': 24000}).encode(), headers={'Content-Type':'application/json'})
print(json.loads(urllib.request.urlopen(req, timeout=60).read()))
EOF
```

---

## 5. Como usar

### 4a. UI web (duas telas — Carbon Design, 2026-11-21)

- **Abrir:** <http://127.0.0.1:8787>
- **Tela 1 — Criação (Builder):** barra superior 100% Carbon (`Builder | Runner` + `Dropdown` de workflow + botões `Novo`, `Salvar`, `Duplicar`, `Remover`, `Eu ajudo`, `Testar`, `Modelos`, `Detalhes`). Faixa no topo do canvas com nome e descrição completa do workflow (edição via `<Modal>` Carbon). Paleta à esquerda com busca e 7 categorias coloridas + grupo Teste recolhível. Cards com seção dedicada de portas alinhadas aos handles e auto-layout sem cruzamentos. Painel inferior unificado `Logs ⇄ Auditoria`.
- **Edição INLINE:** clique num nó → o editor abre **ancorado no próprio nó** (acompanha pan/zoom/drag; flipa pro lado se não couber). Abas **Configuração / Regras / Logs**; campos reais com controle certo (dropdown/slider/toggle/textarea/JSON) + helper + default real (incl. `useContext`/BM25 no `llm.omlx`, `emitInterruptOnSpeech`/`maxPendingMs` no `asr.realtime`, `dryRun`/`allowedHosts`/`allowedPrefixes` no `exec.command`).
- **Tela 2 — Execução (Runner):** barra superior com `Builder | Runner`, seletor de workflow, `Docs`, controles de tema/voz/saída, mini-mapa com todos os nós do workflow (inclusive desligados, com contorno tracejado), botões `Exportar`/`Iniciar`/`Reset`/`Encerrar`, conversa única em cards Carbon (mensagens, STT, respostas, TTS/playback, passos do agente, decisões, erros e gates de aprovação editáveis inline) e painel inferior unificado `Logs ⇄ Auditoria` com `MultiSelect` de componentes e toggle `Pensamentos`. Modal **Docs** com **RAG BM25 local** (`.md`, `.pdf`, `.txt`, `.yaml`, `.json` + tags).
- Salvar/carregar flows: `apps/tui/flows/*.json` (host lista via `/api/flows`; descrição dentro do flow).
- **Chatbox (`input.chat`)**: novo nó de entrada por TEXTO (além da voz) — aparece no `LiveView` e no `BuilderView`; envie prompt com Enter → `POST /api/run/chat` → `chat_input` no runner → nós `input.chat` emitem `out`/`parcs`. O botão **«Agente Workflows»** (TopBar) abre o workflow `agente-workflows` com chat+voz+seletor de modelo.

### 4b. Fluxos prontos

| Flow | O que é |
|---|---|
| `entrevista.json` | **Entrevista técnica (ADR-005/006):** captura SCK → ASR streaming (`:8090`) → `turn.detector` (`d1`, systemone, `:8080`) → assistente LLM (`:8080`) → votação `d1` auto/humano → sugestão na tela (auto) ou card editável (humano); fala via `out.speech` (`:8091/:8092`) |
| `transcript.json` | Só transcrição: captura SCK → `asr.transcript` (**`:8090`**) |
| `transcript-translate.json` | Transcrição + tradução: captura → `asr.transcript` (**`:8090`**) → `translate.llm` (**`:8080`**) |
| `transcript-translate-speech.json` | Transcrição + tradução + fala: `:8090` → `:8080` → `out.speech` (**`:8091`**, `model=Kokoro-82M-bf16`, `lang=English`) |
| `transcript-translate-speech-fast.json` | Idem, com o loop de fala mais curto (`lang=Portuguese`) |
| **`full-translate-omlx.json`** | **Tudo num servidor só: `capture` → `full.translate.omlx` (STT + tradução + TTS na `:8080`). Não usa 8090/8091/8092.** No Runner aparece como **STT · Translate · TTS** (2026-12-02) |
| `especialista-ti.json` | **Ops / SRE auditado (ADR-007/012):** entrevista inicial (`ask_user`) → plano verificável (`update_plan`) → `agent.tools` + SSH persistente (`exec.command`) + RAG BM25 + avaliador independente `validateGoal`; fala via `out.speech` (`:8091/:8092`) |
| `agente-workflows.json` | **Agente Especialista em Workflows (chat-only):** `capture` (`chat`) → `agent.tools` com `tool.workflow` (valida/salva workflows e auto-atualiza o `AGENTS.md`) + `tool.web_search` → `out.speech` (`:8091/:8092`) |

### 4c. Quem precisa de qual porta (mapa rápido)

| Serviço | Porta | Fluxos que dependem dele |
|---|---|---|
| `omlx` (STT+Trad+TTS+LLM) | **8080** | `full-translate-omlx`, `transcript-translate*` (tradução), `entrevista`, `especialista-ti`, `agente-workflows` |
| `mlx_audio.server` (ASR) | **8090** | `transcript`, `transcript-translate*`, `entrevista`, `especialista-ti`, `agente-workflows` |
| `sts-sidecar` (TTS) | **8091** | qualquer `out.speech`/`tts.sts` com `ttsUrl: http://127.0.0.1:8091` |
| `omni-sidecar` (TTS/ASR Omni) | **8092** | `out.speech`/`tts.sts` apontando para `:8092` |
| host web + UI | **8787** | todos (é a tela e o spawn do runner) |

> `out.speech` **valida** o `model` do nó contra o `GET /health` do sidecar: se o modelo carregado divergir, o nó falha no start (`sidecar está com modelo X em vez de Y`, sem fallback). Para trocar de modelo, troque os dois (nó **e** `FALADOR_TTS_MODEL`).
>
> `.web-run.tmp.json` **não é pipeline**: é o retrato do último run iniciado na tela (gitignored, sobrescrito a cada "Iniciar").

> Captura nos flows: `backend: 'sck'`, `input: ''` — **escolha o app da call** no Inspector (Teams, zoom.us, Google Chrome…). SCK ouve SÓ esse app; precisa de permissão de Gravação de Tela (Ajustes → Privacidade e Segurança).

### 4c. Runner headless (sem UI)

```bash
cd "$(git rev-parse --show-toplevel)"
node packages/falador-cli/run-flow.mjs apps/tui/flows/traducao-transcricao.json --run-seconds 30
node packages/falador-cli/run-flow.mjs --catalog            # catálogo JSON (23 nós)
```

Eventos saem em NDJSON (`caption` com `trace`, `gate` com metadados estruturados, `run_stopped`, …). Comandos via stdin: `{"type":"gate_action","nodeId":"...","text":"editado ou null"}` e `{"type":"reset_history","nodeId":"*"}`.

### 4d. Testes

```bash
node --test --test-force-exit packages/falador-graph/test/*.test.ts   # motor: 41 testes (1 skip = bug conhecido)
node --test --test-force-exit packages/falador-nodes/test/*.test.ts   # nós: 141 testes (2 skip: N7 mic + gate)
node --test apps/web-server.test.mjs apps/web-server.routes.test.mjs  # host HTTP: 14/14
(cd packages/falador-cli && node --test --test-force-exit test/)       # runner CLI: 9/9
FALADOR_MIC_TEST=1 node --test --test-force-exit packages/falador-nodes/test/nodes.test.ts  # + N7 mic real
cd apps/web && npx tsc --noEmit && npm run build                      # typecheck + build UI
cd apps/web && npx playwright test                                    # E2E (webServer sobe o host)
```

Cobertura (Node 26, nativa):

```bash
(cd packages/falador-graph && node --test --experimental-test-coverage --test-coverage-include='src/**' test/)
(cd packages/falador-nodes && node --test --test-force-exit --experimental-test-coverage --test-coverage-include='src/**' test/)
```

Medido em 2026-11-21: motor **94,4% linhas / 89,0% branches**; nós **86,6% / 70,8%**. Detalhes, mapa do que cada suíte prova e lacunas conscientes em [`docs/testing.md`](docs/testing.md).

---

## 6. Entrada de áudio (captura)

- **Oficial (ADR-005): ScreenCaptureKit por app** — `backend: 'sck'`, input = nome do app da call. Sem Multi-Output, sem BlackHole, sem mudar routing; o dono apagou o Multi-Output em 2026-11-19. Permissão: **Gravação de Tela** (TCC) pro processo que roda o helper. Binário `services/capture-sck` compilado sob demanda do `.swift` (swiftc/CLT).
- **Duas origens no mesmo nó (ADR-009, 2026-11-22):** no Live, a etapa Captura oferece **Aplicações** (`backend:'sck'`) ou **Microfone** (`backend:'sounddevice'`). O device é listado por `GET /api/mics` (`services/capture-sidecar.py --list`); a escolha fica em `localStorage.falador.captureSource`.
- **Botão do microfone:** em fluxos com `input.chat` (ex.: `assistente-entrevista.json`) ele alterna **voz↔chat** — no modo chat, captura/ASR/turn/sink de STT são desabilitados e o `input.chat` alimenta o assistente. Em fluxos sem chat, ele alterna apenas Aplicações↔Microfone.
- Alternativas no mesmo nó: `backend: 'sounddevice'` (PortAudio; input = nome do device, ex. 'BlackHole', 'Microfone' — precisa de algo tocando NO device, ex. Multi-Output) e `backend: 'ffmpeg'` (avfoundation :N — **ffmpeg 9.0.2 perde ~75% dos samples nesta máquina**, AGENTS §4).
- BlackHole 2ch continua instalado — útil p/ injeção de teste ou se a voz na call voltar (playback-sidecar.py pronto, não fiado).
- Cenário 2 em call real: o áudio do entrevistador entra pelo SCK direto do app da call; você lê a sugestão e responde com sua voz.

---

## 7. Derrubar tudo

```bash
./faladorctl stop                # derruba TODOS os 4 (SIGTERM, com SIGKILL de reserva)
# ou manual, porta por porta:
kill $(lsof -ti :8080 :8090 :8091 :8787)
```

Porta por porta (com missão específica):

```bash
kill $(lsof -ti :8091)   # sidecar TTS/tradução
kill $(lsof -ti :8090)   # ASR streaming
kill $(lsof -ti :8080)   # omlx
kill $(lsof -ti :8787)   # host web
```

## 10. Troubleshooting (ffmpeg / SCK / PortAudio)

### ffmpeg avfoundation quebrado (macOS 27.2.1 + ffmpeg 9.0.2)
- Sintoma: captura só ~25% dos samples (drops por burst), frase incompleta.
- Causa: regressão no ffmpeg 9.0.2 no macOS 27.2.1 (avfoundation não faz SRC, drops por burst).
- **Workaround:** use backend `sounddevice` (PortAudio) no `capture.ffmpeg` — captura 100% contínuo.
- Config: no `capture.ffmpeg`, troque `backend: 'ffmpeg'` por `backend: 'sounddevice'`, `input: 'Microfone'` (ou 'BlackHole 2ch').

### ScreenCaptureKit (SCK) — capture-sck
- Permissão: **Gravação de Tela** (TCC) em Ajustes → Privacidade e Segurança → Gravação de Tela → adicione o binário `services/capture-sck` OU o terminal/IDE que o roda.
- Sintoma "app não aparece em 30 s": o app alvo não estava aberto quando o `capture-sck` começou; abra o app ANTES de dar o run.
- Sintoma "sem display/conteúdo": sem permissão TCC ou SCK não vê o app; reinicie o `capture-sck` depois de dar permissão.
- **Health check:** `./services/capture-sck --health` → `{"status":"ok","service":"capture-sck","version":"1.0"}`.
- Listar apps: `./services/capture-sck --list` (JSON com `name` + `bundleId`).
- Logs: todo log sai no stderr (padrão `[capture-sck] ...`).

### PortAudio (sounddevice)
- Sintoma "som 2× mais rápido": device configurado em 48 k mas captura pedindo 16 k (ou vice-versa) — PortAudio NÃO faz SRC no macOS.
- Fix: use `backend: 'sounddevice'` com `input: 'Microfone'` (ou 'BlackHole 2ch'); o sample rate nativo do device é honrado.
- Sintoma "captura só silêncio": device errado; verifique com `services/capture-sidecar.py --list`.

### Eco / loopback (TTS volta pra captura)
- Sintoma: fala da tradução volta no SCK e vira texto repetido na legenda.
- Causa: SCK no modo "todos" (`input: ''`) captura TODOS os apps, incluindo `ffplay`/`afplay`.
- Fix: SCK captura SÓ o app da call (`input: 'Google Chrome'`). Os sidecars TTS (`ffplay`/`afplay`) são excluídos automaticamente por PID e nome (`excludeNames: 'afplay,ffplay,omlx'`).
- Teste: `curl -s http://127.0.0.1:8091/health` → deve retornar ok; depois rode `./services/capture-sck --list` para ver apps.

---

## 11. Comandos de gerenciamento de serviços

```bash
# faladorctl — jeito fácil (recomendado)
./faladorctl start       # sobe os 4 (omlx, asr, tts, web)
./faladorctl stop        # derruba TODOS
./faladorctl restart     # stop → espera porta liberar → start
./faladorctl status      # lista TODOS com pid + status

# Controle manual por porta
kill $(lsof -ti :8080 :8090 :8091 :8787)   # derruba TODOS
kill $(lsof -ti :8091)   # sidecar TTS/tradução
kill $(lsof -ti :8090)   # ASR streaming
kill $(lsof -ti :8080)   # omlx
kill $(lsof -ti :8787)   # host web

# Health checks rápidos
curl -s http://127.0.0.1:8080/v1/models | jq '.data[].id'
curl -s http://127.0.0.1:8090/v1/models | jq '.data[].id'
curl -s http://127.0.0.1:8091/health | jq .
curl -s http://127.0.0.1:8092/health | jq .
curl -s http://127.0.0.1:8091 --list | jq .
curl -s http://127.0.0.1:8787/api/catalog | jq .

# Logs
tail -f logs/omlx.log      # LLM + decisões
tail -f logs/asr.log       # ASR streaming
tail -f logs/tts.log       # TTS + tradução nativa
tail -f logs/web.log       # host web + runner

# Derrubar serviço específico (SIGTERM + SIGKILL de reserva)
kill $(lsof -ti :8091)   # sidecar TTS/tradução
kill $(lsof -ti :8090)   # ASR streaming
kill $(lsof -ti :8080)   # omlx
kill $(lsof -ti :8787)   # host web

---

## 12. Problemas comuns (checklist)

| Sintoma | Causa provável | Solução |
|---|---|---|
| `capture-sck` não inicia / "sem display" | TCC Gravação de Tela negada | Ajustes → Privacidade → Gravação de Tela → adicione binário/terminal |
| App não aparece em `--list` | App não está rodando | Abra o app ANTES de rodar o run |
| `capture-sck` app não aparece em 30s | App não aberto | Abra o app ANTES de dar o run |
| Captura só ~25% dos samples | ffmpeg avfoundation quebrado | Use `backend: 'sounddevice'` |
| Som 2× rápido | Sample rate mismatch (PortAudio) | Use device correto (`Microfone` / `BlackHole 2ch`) |
| Captura só silêncio | Device errado | Verifique com `services/capture-sidecar.py --list` |
| Fala duplicada / eco | SCK em modo "todos" + TTS no mesmo loop | `input: 'Google Chrome'` (não vazio) + `excludeNames` |
| TTS lenta / travando | `maxQueue` baixo ou `outputMode: speak` em pipeline lento | Aumente `maxQueue` ou use `outputMode: 'write'` |
| "run já em andamento" (409) | Runner child vivo | `POST /api/stop` antes de novo run |
| `401 API key required` no omlx | `.env.falador` não carregado | `faladorctl` faz sourcing; worktree precisa do arquivo |
| SSH falha `Permission denied` | `sshUser` vazio | `sshUser: "root"` no `exec.command` |
| `MCP_URL_DENIED` | `transport: 'http'` sem `url` | Preencha `url` no `tool.mcp` |
| `MCP_SSRF_DENIED` | Redirect HTTP 302 | O validador bloqueia; use URL direta |
| `EXEC_POLICY_DENIED: allowedHosts vazio` | SSH sem `allowedHosts` | Preencha `allowedHosts: ['192.168.64.7']` |
| DNS rebinding (`*.nip.io`, `*.xip.io`, etc.) | Domínio resolve para IP privado | Bloqueado automaticamente no `validateExternalUrl` |

---

## 13. Verificação antes de commit (checklist final)

---

## 8. Verificação antes de commit

```bash
(cd packages/falador-graph && node --test test/) || exit 1
(cd packages/falador-nodes && node --test --test-force-exit test/) || exit 1
node --test apps/web-server.test.mjs || exit 1
(cd packages/falador-cli && node --test --test-force-exit test/) || exit 1
node --test apps/web-server.routes.test.mjs || exit 1
(cd apps/web && npx tsc --noEmit && npm run build) || exit 1
(cd apps/web && npx playwright test) || exit 1
```

Se o diff toca um nó, o teste correspondente deve falhar antes da correção e passar depois. Suíte verde sem esse ciclo não prova comportamento novo.

## 9. Armadilhas (resumo — detalhes em AGENTS.md §4/§5)

- LLM no omlx **SEMPRE** com `chat_template_kwargs: {"enable_thinking": false}` (senão `content` vem vazio; só `reasoning_content`). Nós `llm.omlx`/`decision.llm` já mandam por default (`enableThinking`).
- TTS sidecar sai em 24 kHz mesmo pedindo 16 k — para `/asr-translate`, o `sample_rate` do body deve ser o **real do WAV**.
- WS `/v1/realtime` só aceita modelo com `StreamingSession` (Voxtral). LFM3-Audio não.
- Porta ocupada por processo zumbi: `lsof -ti :PORTA | xargs kill`.
- Run do host "já em andamento" (409): use `POST /api/stop` (runner child morre 300 ms pós summary).
- N7 precisa de `FALADOR_MIC_TEST=1` e ffmpeg do homebrew; ruido no diagnóstico do ASR ao vivo → isole com cliente standalone puro antes de suspeitar do protocolo.
