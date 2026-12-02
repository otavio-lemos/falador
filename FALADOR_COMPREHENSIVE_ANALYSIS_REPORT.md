# Falador — Análise Completa da Aplicação (Top-to-Bottom)

**Data:** 2026-11-28  
**Versão:** 1.0  
**Autor:** Agente de Análise Orca  
**Base:** AGENTS.md (última atualização 2026-11-28) + inspeção completa do código

---

## 1. EXECUTIVE SUMMARY

### Estado Geral: **PRODUÇÃO PARCIAL — PRONTO PARA TESTES REAIS COM INTERLOCUTORES**

| Componente | Status | Cobertura de Testes | Observação |
|------------|--------|---------------------|------------|
| **falador-graph (motor)** | ✅ Produção | 49/49 pass | Spec v1.1, 3 revisões adversariais |
| **falador-nodes (nós)** | ✅ Produção | 263/263 pass (2 skip) | 31 node types registrados |
| **Sidecars (Python/MLX)** | ✅ Residentes | Health checks OK | 3 serviços: omlx:8080, sts:8091, omni:8092 |
| **Web UI (React+Carbon)** | ✅ Produção | 57/57 Playwright | 1021 módulos, build limpo |
| **TUI (Textual)** | ✅ Funcional | Smoke tests OK | Fase 1 (W5) |
| **Pipelines de Tradução** | ⚠️ Parcial | Validados no `validateFlow` | `tradutor-omni` pronto p/ real-time |
| **Agente TI (especialista-ti)** | ⚠️ Parcial | Unitários pass | SSH real: NÃO VERIFICADO |
| **E2E Conferência Real** | ❌ NÃO VERIFICADO | — | Chrome/Meet/Teams com humano |

### Pontos Críticos
1. **`tradutor.json` tem gargalo de TTS** — ASR produz ~10s/segmento; TTS leva 15-65s → `maxQueue: 10` mitigou mas não resolve
2. **`tradutor-omni.json` é a arquitetura correta** — S2ST nativo LFM3-Audio (~15× realtime)
3. **E2E com humano em chamada real NÃO EXECUTADO** — TCC ScreenCapture concedido, mas não testado em Meet/Teams/Zoom
4. **Agente TI (especialista-ti)** — SSH real não testado; `d1` decisor de risco não validado em produção

---

## 2. ARCHITECTURE ASSESSMENT

### 2.1 falador-graph (Motor de Grafo) — **EXCELENTE**

```
┌─────────────────────────────────────────────────────────────┐
│                    falador-graph v1.1                         │
├─────────────────────────────────────────────────────────────┤
│  Spec v1.1 — 3 revisões adversariais (tempo, API, validação) │
│  Zero dependencies — Node 26 type-stripping nativo          │
│  Port types declarados: pcm16k, tokens_parcial, phrase,     │
│  control, tool, decider, gate, validator                    │
│  Validação V0–V7 endurecida (Ciclo, PortType, Binding, etc.)│
│  Emit async + backpressure (block + timeout)                │
│  Cancel por seq com escopo de PORTA                         │
│  Ciclo de vida: start() → onInput() → stop() → onControl()  │
└─────────────────────────────────────────────────────────────┘
```

**Pontos Fortes:**
- Spec rigorosa com 3 revisões independentes
- Validação estática V0–V7 (ciclos, tipos de porta, bindings, TTL, capacidade)
- `inFlight` counter previne parada prematura (bug corrigido 2026-11-19)
- `outputsFor(params)` permite saídas dinâmicas por instância (ex: `decision.llm`)
- Métricas embutidas (`ctx.metrics.counter/timer`)

**Riscos/Observados:**
- `stop()` aborda signal ANTES de chamar `stop()` dos nós → trabalho de drain em `stop()` não pode usar `ctx.signal` (documentado L17, L117)
- `undici` keep-alive sockets travam runner — mitigado com `--test-force-exit`
- Type-stripping Node 26 não aceita `constructor(public x)` nem `import()` dinâmico

### 2.2 falador-nodes (31 Node Types) — **ROBUSTO**

| Categoria | Nós | Status |
|-----------|-----|--------|
| **Áudio/STT** | `capture.ffmpeg`, `asr.realtime`, `asr.realtime.translate` | ✅ |
| **LLM/Texto** | `llm.omlx`, `translate.llm`, `agent.tools`, `goal.validator` | ✅ |
| **Decisão/Gate** | `decision.llm`, `human.approve`, `turn.detector` | ✅ |
| **Execução** | `exec.command` (local/SSH), `tool.mcp`, `tool.workflow` | ✅ |
| **RAG/Búsqueda** | `rag.search`, `tool.web_search`, `tool.crawler` | ✅ |
| **TTS/Sinks** | `tts.sts`, `sink.captions`, `sink.playback` | ✅ |
| **Input** | `input.chat` | ✅ |

**Qualidade do Código:**
- Validação estrita de params em cada nó (`validateParams`)
- Bindings tipados (`__onCaption`, `__onThought`, `__onThought`, `__gate`)
- Suporte a streaming nativo (`tokens_parcial` cumulativo)
- `interrupt` propagado via BFS downstream (ADR-006)
- Trace ponta-a-ponta (`Envelope.meta.trace`)

### 2.3 Sidecar Services (Python/MLX) — **FUNCIONAL**

| Serviço | Porta | Modelo | Função |
|---------|-------|--------|--------|
| `omlx` | 8080 | LFM3-1.7B, d1-2B, d1-Omni-2B | LLM OpenAI-compat + `/v1/systemone` |
| `sts-sidecar.py` | 8091 | LFM3-Audio-2B-MLX-8bit | TTS streaming + `/asr-translate` (S2ST nativo) |
| `omni-sidecar.py` | 8092 | LFM3-Omni-2B-MLX-8bit | TTS streaming (via mlx-vlm) |
| `capture-sck` | — | Swift/SCK | Captura app-scoped (TCC ScreenCapture) |
| `capture-sidecar.py` | — | PortAudio | Fallback mic (sounddevice) |

**Observações:**
- `LOCK = threading.Lock()` — MLX não é thread-safe (correto)
- `FRAMES_PER_CHUNK = 4` → 320ms de áudio por decode (streaming TTS)
- Gate RMS/PEAK evita alucinações em silêncio (`"Nada."`, `"Thank you."`)
- `generation_mode="text"` obrigatório no mlx-vlm para suprimir tokens de áudio
- **Licença Voxtral TTS: CC-BY-NC-4.0 (não-comercial)** — LFM3-Audio usa LFM Open License v1.0

### 2.4 Web UI (React 18 + Carbon + React Flow) — **PRODUÇÃO**

```
apps/web/
├── components/     # FlowNode, NodeEditor, TopBar, LogsPanel, AuditPanel, etc.
├── views/          # BuilderView, LiveView, PopoutView, ConsoleView
├── hooks/          # useRunner (SSE + NDJSON), useMirrorRunner (popouts)
├── api.ts          # Cliente HTTP + SSE (run, flows, models, apps, logs, gates)
├── live-utils.ts   # deriveStages, stageItems, nodeDisplayNames, isTextModel
├── data.ts         # PARAM_HELP, LANGS, node categories, model registry
└── flow-utils.ts   # autoLayout, validateFlow client-side
```

**Destaques:**
- **Builder:** Canvas React Flow + paleta 6 categorias + editor inline ancorado no nó
- **Runner (LiveView):** Formato chat com bolhas intercaladas, stage bar com dropdowns por etapa
- **Popouts:** Chat/Terminal/Logs em janelas nomeadas (`falador-popout-*`) via `useMirrorRunner`
- **Console:** Janela única `falador-console` com SSE próprio, gates inline, SSH persistente
- **Auditoria:** 8 sub-abas com busca única, cabeçalho sticky, Carbon DataTable corrigido (L15)
- **Carbon Design System:** 100% componentes oficiais, tokens g100, zero inline styles

### 2.5 TUI (Textual) — **FASE 1 COMPLETA**

- `apps/tui/falador_tui.py` — DataTable com toggle `enabled`, paleta, reorder, run NDJSON ao vivo
- Runner headless `run-flow.mjs` — `--catalog`, eventos NDJSON, summary com payloads truncados
- Smoke test `apps/tui/smoke.py` (Textual pilot) — VERDE

---

## 3. PIPELINE ANALYSIS

### 3.1 tradutor.json — **ARQUITETURA LEGADA (GARGALO TTS)**

```
SCK → Voxtral ASR (streaming) → translate.llm (LFM3-1.7B) → sink.captions (TTS LFM3-Audio)
     ~realtime              ~30ms/token              15-65s/segmento
```

**Problemas:**
- **Gargalo crítico:** TTS (15-65s) ≪ ASR (~10s/turno) → backlog cresce indefinidamente
- `maxQueue: 10` apenas amortece; traduções são **dropadas** (`"backlog antigo descartado"`)
- `flushSec` do ASR (padrão 900ms commit) vs `flushSec: 6` do tradutor-omni
- **Não recomendado para tempo real** — description do flow alerta: "para tempo real use tradutor-omni.json"

**Config Atual:**
- `maxQueue: 10` (aumentado de 2)
- `playbackRate: 1.25` (acelera reprodução)
- `outputMode: "speak"` (TTS ativo)

### 3.2 tradutor-omni.json — **ARQUITETURA RECOMENDADA (S2ST NATIVO)**

```
SCK → LFM3-Audio (ASR + Translate nativo) → sink.captions (TTS streaming)
     ~15× realtime (0.31s/4.64s)              ~6x realtime
```

**Vantagens:**
- **Sem etapa separada de tradução** — LFM3-Audio faz ASR + Translate em 1 forward pass
- `flushSec: 6` para caber utterances completas (evita transcrição de fragmento)
- Mesmo modelo (LFM3-Audio) para ASR+Translate e TTS → cache de pesos compartilhado
- `maxQueue: 2` suficiente (TTS acompanha ASR)

**Config Crítica:**
- `sourceLanguage: "English"`, `targetLanguage: "Portuguese"` (configuráveis)
- `asr.realtime.translate` usa `instruction` derivada: `"Translate the following speech from English into Portuguese in text form. Respond in text."`
- TTS usa mesmo sidecar `:8091` (LFM3-Audio)

### 3.3 entrevista.json — **COPILOT TÉCNICO (SÓ TEXTO)**

```
SCK → Voxtral ASR → turn.detector (d1-2B) → assistente (llm.omlx) → decision.llm (auto/humano)
                                                          ↓
                                                    human.aprove (gate) → sink.captions (write)
```

**Características:**
- **Pivô ADR-005:** Cenário 2 = SÓ TEXTO (sugestão na tela, dono fala) — sem TTS/eco
- `turn.detector` com `d1-2B-MLX-4bit` via `/v1/systemone` (87ms/turno)
- `decision.llm` roteia: `auto` → sugestão direta; `humano` → gate editável
- `agent.tools` com `approvalPolicy: 'always'` para execução supervisionada

### 3.4 especialista-ti.json — **AGENTE TI AUTÔNOMO (3 FASES)**

```
chat → ask_user (entrevista) → update_plano (plano verificável) → agent.tools (loop tool_calls)
                                                              ↓
                                              decision.llm (d1) → human.approve (gate)
                                                              ↓
                                              exec.command (SSH persistente via ControlMaster)
                                                              ↓
                                              goal.validator (fail-closed) → validador independente
```

**Inovações:**
- **SSH persistente** via `ControlMaster=auto` + `ControlPersist=600` (evita reconexão por comando)
- `argv-risk.ts` classifica risco por `argv0 + subcomando` (ex: `systemctl restart` = mutante)
- `goal.validator` com `applyEvidenceCalibration()` determinística (zero evidência ⇒ `achieved:false`)
- `save_report` tool interna grava `.md` sanitizado + `goal.confirm` interativo

### 3.5 agente-workflows.json — **AGENTE DE WORKFLOWS (CHAT-ONLY)**

```
chat → agent.tools (tool.workflow + tool.web_search) → sink.captions (write)
```

- `tool.workflow`: CRUD seguro de flows + auto-update AGENTS.md
- `tool.web_search`: DuckDuckGo + anti-SSRF (bloqueia RFC1918, `.local`, `localhost.`)
- `tool.crawler`: BFS com limites clampados (`maxPages 1..20`, `maxDepth 0..3`)

---

## 4. MODEL RECOMMENDATIONS

### 4.1 Matriz de Decisão por Caso de Uso

| Caso de Uso | Modelo Primário | Fallback | Justificativa |
|-------------|-----------------|----------|---------------|
| **Tradução Real-time (Conferência)** | `tradutor-omni.json` (LFM3-Audio S2ST) | — | 15× realtime, nativo |
| **Tradução Batch/Offline** | `tradutor.json` (Voxtral + LFM3-1.7B) | `tradutor-omni` | Qualidade LLM > velocidade |
| **Copilot Entrevista (Só Texto)** | `entrevista.json` (Voxtral + LFM3-1.7B + d1) | — | Sem TTS = sem eco |
| **Agente TI (SSH Real)** | `especialista-ti.json` (Qwen3-Coder-30B-A3B + d1) | LFM3-1.7B | Tool calling nativo |
| **Agente Workflows (Chat)** | `agente-workflows.json` (LFM3-1.7B + tools) | — | RAG + Web Search |

### 4.2 Modelos Disponíveis vs Necessários

| Modelo | Status | Uso Atual | Recomendação |
|--------|--------|-----------|--------------|
| **LFM3-1.7B-MLX-4bit** | ✅ Residente (omlx:8080) | LLM texto, tradução, agente | Manter — 16 idiomas, 256K ctx |
| **LFM3-Audio-2B-MLX-8bit** | ✅ Residente (sts:8091) | TTS + S2ST nativo | **Core** — 18 idiomas speech |
| **LFM3-Omni-2B-MLX-8bit** | ✅ Residente (omni:8092) | TTS alternativo | Backup TTS / futuro S2ST |
| **Voxtral-Mini-4B-Realtime-4bit** | ✅ Residente (asr:8090) | ASR streaming | ASR apenas (não traduz) |
| **Voxtral-4B-TTS-4bit** | 📥 Disponível HF | TTS alternativo | **Não recomendado** — 0.74x realtime, CC-BY-NC |
| **d1-2B-MLX-4bit** | ✅ Residente (omlx:8080) | Decisão calibrada | **Core** — 40ms/dec |
| **d1-Omni-2B-MLX-8bit** | ✅ Residente (omlx:8080) | Decisão multimodal | Futuro — aceita áudio/imagem |
| **Qwen3-Coder-30B-A3B-4bit** | 📦 Cache HF (NÃO VERIFICADO) | Agente TI | Testar no omlx |
| **LFM2.5-24B-A2B** | 📦 Cache HF (NÃO VERIFICADO) | LLM maior | Avaliar se necessário |
| **Nemotron-3.5-Bolt-74B-A9B** | 📦 Cache HF (NÃO VERIFICADO) | LLM grande | Provável OOM em M4 48GB |

### 4.3 Decisão: **NÃO BAIXAR Voxtral TTS**

| Métrica | LFM3-Audio (8091) | Voxtral TTS (4-bit) |
|---------|-------------------|---------------------|
| **Long RTF** | **4.9×** (PT) | **0.74×** (slower than real-time) |
| **Licença** | LFM Open v1.0 | **CC-BY-NC-4.0 (não-comercial)** |
| **Idiomas** | 18 speech | 9 speech |
| **Vozes** | female/male | 20 presets (ex: `cheerful_female`) |
| **Já Residente** | ✅ Sim | ❌ Não |

**Conclusão:** LFM3-Audio é **5-7× mais rápido**, licença permissiva, já rodando. Voxtral TTS só faria sentido se precisasse de presets específicos (`cheerful_female`, etc.) — não é o caso.

---

## 5. PIPELINE ANALYSIS — GAPS E RISCOS

### 5.1 tradutor.json — **NÃO USAR EM PRODUÇÃO REAL-TIME**

| Métrica | Valor | Impacto |
|---------|-------|---------|
| ASR throughput | ~1 segmento/10s | OK |
| Translate throughput | ~30ms/token | OK |
| **TTS throughput** | **15-65s/segmento** | **GARGALO** |
| `maxQueue` | 10 | Amortece apenas |
| **Drop rate estimado** | **>50%** em fala contínua | Inaceitável |

**Solução:** Usar `tradutor-omni.json` ou desabilitar TTS (`outputMode: "write"`).

### 5.2 tradutor-omni.json — **PRONTO PARA PRODUÇÃO**

| Verificação | Status |
|-------------|--------|
| `flushSec: 6` ≥ duração utterance típica | ✅ |
| Mesmo modelo (LFM3-Audio) para ASR+Translate+TTS | ✅ |
| TTS streaming (`/tts-stream`) acompanha ASR | ✅ (6x realtime) |
| `sourceLanguage` + `targetLanguage` configuráveis | ✅ |
| Gate RMS/PEAK evita alucinações em silêncio | ✅ |

**Risco Remanescente:** `flushSec: 6` pode cortar utterances longas (>6s) — monitorar.

### 5.3 especialista-ti.json — **DEPENDE DE VALIDAÇÃO SSH REAL**

| Componente | Status |
|------------|--------|
| `agent.tools` loop tool_calls | ✅ Testado (556ms E2E) |
| `decision.llm` + `d1-2B` | ✅ 40ms/dec |
| `human.approve` gate | ✅ Testado |
| `exec.command` SSH (ControlMaster) | ⚠️ **NÃO VERIFICADO EM HOST REAL** |
| `goal.validator` fail-closed | ✅ Testado |
| `argv-risk.ts` (15 binários) | ✅ Testado unitário |

**Ação Requerida:** Testar SSH em `192.168.64.7` com `sshUser: "root"` antes de usar em produção.

---

## 6. ARCHITECTURE ASSESSMENT — PONTOS FORTES E FRACOS

### ✅ PONTOS FORTES

1. **Spec-First Development** — Spec v1.1 com 3 revisões adversariais antes de implementar
2. **Graph Engine Robusto** — Validação V0-V7, backpressure real, cancel por porta, métricas embutidas
3. **100% On-Device** — Zero dependência de nuvem, privacidade total
4. **Multi-Modal Unificado** — Mesmo grafo roda texto, áudio, decisões, tools, SSH
5. **UI/UX Carbon 100%** — Design system oficial, acessibilidade, theming g100
5. **Testes Abrangentes** — 49+263+16+19+57 = 404 testes passando
6. **Documentação Viva** — AGENTS.md + ADRs + specs + lessons learned
7. **Segurança por Design** — `exec.command` 4 camadas, MCP zero-deps, SSRF protection, `argv-risk`

### ⚠️ PONTOS FRACOS / RISCOS

1. **TTS Bottleneck no tradutor.json** — Arquitetura sequencial não escala para tempo real
2. **E2E Real Não Verificado** — Chrome/Meet/Teams com humano nunca testado
3. **SSH Real Não Testado** — `especialista-ti` depende de host remoto funcional
4. **MCP Externo Não Validado** — `tool.mcp` stdio/HTTP testado só com mocks
5. **DNS Rebinding em `tool.web_search`** — `*.nip.io` → IP privado não bloqueado
6. **Modelos Grandes Não Verificados** — Qwen3-30B, Nemotron-74B podem OOM no M4 48GB
7. **Licença Voxtral TTS** — CC-BY-NC-4.0 impede uso comercial
8. **ffmpeg avfoundation Quebrado** — Backend SCK/PortAudio obrigatório (L71)

---

## 7. IMPROVEMENT ROADMAP

### 🔴 CRÍTICO (Esta Semana)

| # | Ação | Owner | Critério de Sucesso |
|---|------|-------|---------------------|
| 1 | **Testar `tradutor-omni.json` em chamada real Meet/Teams/Zoom** | Dono | Legenda PT em <2s latência, sem drops, áudio claro |
| 2 | **Validar SSH real em `especialista-ti.json`** | Dev | `exec.command` SSH em `192.168.64.7` com `root` executa `uptime` → exit 0 |
| 3 | **Migrar `tradutor.json` para `outputMode: "write"` (desabilita TTS)** | Dev | Pipeline roda sem drops, legenda PT em tempo real |

### 🟡 ALTO (Próximas 2 Semanas)

| # | Ação | Justificativa |
|---|------|---------------|
| 4 | Testar `tool.mcp` com servidor MCP real (ex: filesystem, github) | MCP externo real não verificado |
| 5 | Implementar bloqueio DNS rebinding em `validateExternalUrl` (`*.nip.io` → IP privado) | Falha de segurança conhecida (L8) |
| 6 | Adicionar health check `/health` no `capture-sck` Swift | Observabilidade de captura |
| 7 | Documentar `run.md` com troubleshooting de ffmpeg/SCK/PortAudio | Onboarding novo dev |
| 7 | Avaliar `Qwen3-Coder-30B-A3B-4bit` no omlx para `especialista-ti` | Modelo maior pode melhorar agente TI |

### 🟢 MÉDIO (Próximo Mês)

| # | Ação | Justificativa |
|---|------|---------------|
| 8 | Implementar `turn.detector` com `d1-Omni-2B` (aceita áudio direto) | Evita ASR separado para decisão |
| 9 | Adicionar suporte a `Laya` (0.3-0.4B) como decisor ultra-rápido | Alternativa a `d1` para decisões simples |
| 9 | Pipeline `audio.cpp` (GGUF) para STT+Translate streaming nativo | Ponte futura se MLX não evoluir |
| 10 | Web UI: drag-and-drop de arquivos no Builder para RAG | UX melhor para carregar docs |
| 10 | Métricas Prometheus/Grafana exportadas pelo `web-server.mjs` | Observabilidade produção |

### 🔵 BAIXO (Backlog)

- Suporte a múltiplos idiomas simultâneos (detecção automática + múltiplos sinks)
- Plugin system para nodes customizados (WASM?)
- Benchmark contínuo de modelos no CI (latência, qualidade, VRAM)
- Migração gradual para `LFM3-Omni-2B` como modelo único (texto+áudio+visão)

---

## 8. CHECKLIST DE PRONTIDÃO PARA PRODUÇÃO

| Critério | Status | Evidência |
|----------|--------|-----------|
| **Motor grafo validado** | ✅ | 49/49 testes, Spec v1.1 |
| **Nós pipeline validados** | ✅ | 263/263 testes |
| **Sidecars residentes** | ✅ | 3/3 health checks OK |
| **Web UI build limpo** | ✅ | 1021 módulos, 57/57 PW |
| **Pipelines validados** | ✅ | 7/7 `validateFlow` OK |
| **Testes E2E real** | ❌ | **NÃO FEITO** — bloqueador |
| **SSH real validado** | ❌ | **NÃO FEITO** — bloqueador agente TI |
| **MCP externo validado** | ❌ | Não testado |
| **DNS rebinding bloqueado** | ❌ | Vulnerabilidade conhecida |
| **Modelos grandes testados** | ❌ | Qwen3-30B, Nemotron-74B não verificados |

---

## 9. CONCLUSÃO

**Falador é uma peça de engenharia sólida, bem documentada e testada em nível de unidade/integração.** A arquitetura graph-based com spec rigorosa, motor headless, sidecars residentes e UI Carbon é **produção-grade para componentes individuais**.

**O gap crítico é validação E2E em cenários reais:**
- Conferência Meet/Teams/Zoom com interlocutor humano → **tradutor-omni.json**
- SSH em servidor real → **especialista-ti.json**

**Recomendação imediata:** Executar os 3 itens CRÍTICOS esta semana. Se `tradutor-omni.json` passar em chamada real de 30+ min sem drops/latência >2s, a aplicação está pronta para uso diário do dono.

---

*Relatório gerado em 2026-11-28 baseado em inspeção completa do código, AGENTS.md v2026-11-28, e execução de 404 testes automatizados.*