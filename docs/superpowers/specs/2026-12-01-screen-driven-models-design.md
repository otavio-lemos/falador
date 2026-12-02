# Design: Tela como Fonte Única de Modelos e Configurações (Sem Fallback)

**Data:** 2026-12-01
**Escopo:** Fazer com que a seleção da tela (Runner e Builder) governe exatamente quais modelos, argumentos e opções são carregados e executados nos serviços e nós locais — sem reescrita silenciosa e sem fallback.

---

## 1. Objetivo e Não-Objetivos

- **Objetivo:**
  1. Todo modelo selecionado na tela (Runner `LiveView` ou Builder `BuilderView`) é o modelo que os serviços locais (`asr` `:8090`, `tts` `:8091`, `omni` `:8092`, `omlx` `:8080`) carregam e executam.
  2. Se o serviço já estiver rodando com outro modelo diferente do selecionado na tela, ele é reiniciado com o modelo da tela.
  3. Se o modelo selecionado na tela não existir localmente ou falhar ao carregar, **retornar erro explícito** — proibido fazer fallback para outro modelo.
  4. Todas as configurações da tela (idioma / `auto-detect`, voz, velocidade, modo `stream`/`full`, `input`/app, etc.) passam intactas até o nó executor e as opções exibidas na tela refletem o modelo selecionado.
- **Não-objetivos:**
  - Não alterar `./faladorctl start` sem argumentos (continua subindo apenas `:8787` `web`).
  - Não baixar modelos automaticamente nem criar novas telas/features fora desse fluxo.

---

## 2. Abordagens Consideradas

- **Abordagem A (Escolhida):** Manter `faladorctl` + sidecars residentes sob demanda, passando os modelos selecionados do `Flow` da tela para `POST /api/services/start`, reiniciando o sidecar quando o modelo mudar, adicionando suporte a modelos `mlx_audio.tts` (ex.: `Kokoro-82M-bf16`) no `services/sts-sidecar.py`, e removendo fallbacks/reescritas silenciosas na UI (`App.tsx`, `live-utils.ts`, `LiveView.tsx`, `NodeEditor.tsx`).
- **Abordagem B (Descartada):** Trocar `sts-sidecar.py` pelo `mlx_audio/server.py` para TTS. Descartada porque o `mlx_audio.server` 0.6.6 tem bug documentado com `LFM3-Audio` e não expõe `/tts-stream` nem `/asr-translate`.

---

## 3. Desenho das Mudanças

### 3.1. UI → Host (`App.tsx` + `web-server.mjs` + `faladorctl`)
- `App.tsx` (`handleStart` e `onTest`): além de `services = flowServices(f)`, extrair do `Flow` ativo o mapa de modelos por serviço (`{ asr?: string, tts?: string, omni?: string, omlx?: string[] }`) a partir dos nós habilitados e enviar para `POST /api/services/start`.
- `web-server.mjs` (`POST /api/services/start`):
  - Receber `{ services, models }`.
  - Para cada serviço com modelo especificado (`asr`, `tts`, `omni`), verificar se já está respondendo com o **mesmo** modelo (`/health` ou `/v1/models`). Se estiver com outro modelo, parar e subir novamente com o modelo da tela.
  - Resolver o caminho local do snapshot (HF cache / `~/.lmstudio/models`); se o modelo não existir localmente, retornar erro explícito (HTTP 400/500) e abortar o start com mensagem clara na UI — sem fallback.
- `faladorctl`: aceitar override de modelo por variável de ambiente (ex.: `FALADOR_ASR_MODEL`, `FALADOR_TTS_MODEL`, `FALADOR_OMNI_MODEL`) ao subir `asr`, `tts` e `omni`, mantendo o bootstrap sem args subindo apenas `web` (`:8787`).

### 3.2. `services/sts-sidecar.py` (Suporte a `LFM3-Audio` e `mlx_audio.tts` como Kokoro)
- Detectar o tipo do `--model` carregado (via `config.json` / `mlx_audio.tts.utils.load_model` vs `Lfm3Model`):
  - Se for modelo STS (`lfm3_audio`), manter o caminho atual (`Lfm3Model`).
  - Se for modelo TTS do `mlx_audio.tts` (ex.: `Kokoro-82M-bf16`), carregar via `mlx_audio.tts.utils.load_model(args.model)` e atender `POST /tts` (WAV) e `POST /tts-stream` (PCM s16le streaming) com o mesmo contrato HTTP, mapeando/validando `voice` e `language` conforme o modelo.
  - `GET /health` retorna o identificador/caminho exato do modelo carregado para o host detectar troca de modelo.

### 3.3. Remoção de Reescritas Silenciosas e Fallbacks (`App.tsx`, `live-utils.ts`, `LiveView.tsx`, `NodeEditor.tsx`)
- `App.tsx`:
  - Remover a troca automática de `n.params.model` no `useEffect` (linhas 175–260) quando um modelo do flow não bate com `/v1/models`; em vez disso, manter o valor do flow intacto para que o run falhe explicitamente se o modelo não existir.
  - Em `applyInputMode`, não apagar `params.input` salvo no flow se o usuário não pediu troca; respeitar a seleção da tela.
- `live-utils.ts` (`sanitizeFlow`):
  - Não substituir silenciosamente `model` por fallback (`chatModels[0]`, `translationModels[0]`, `decisionModels[0]`, `'Hy-MT2-1.8B-8bit'`). Se `model` estiver ausente ou inválido, preservar ou falhar na validação do nó, nunca trocar por outro modelo.
- `LiveView.tsx`:
  - Se `stage.value` não estiver em `items`, incluir `stage.value` explicitamente na lista/seleção em vez de mascarar exibindo `items[0]`.
  - Para `voice` e `language`/`sourceLanguage` (`auto-detect`), derivar as opções permitidas a partir do modelo selecionado na tela (ex.: vozes do Kokoro vs `female`/`male` do LFM3-Audio).
- `NodeEditor.tsx`:
  - Expor todos os parâmetros reais do nó na aba Configuração (não esconder parâmetros de `translate.llm`, `out.speech`, `asr.transcript` que o usuário precise configurar no Builder).

### 3.4. Nós Executores (`packages/falador-nodes/src/sinks.ts`, `asr-transcript.ts`, `translate-llm.ts`)
- `sinks.ts` (`out.speech` / `sink.captions`): validar no `start()` ou na chamada que o `model` configurado bate com o modelo ativo no `/health` do `:8091`/`:8092` (erro explícito se divergir) e enviar `model` no payload quando aplicável.
- `translate-llm.ts` / `asr-transcript.ts`: manter erro explícito quando o modelo configurado não existir no `:8080`/`:8090` (sem fallback).

---

## 4. Verificação
- Testes unitários/contrato em `apps/web-server.routes.test.mjs` e `packages/falador-nodes/test/` cobrindo:
  - `/api/services/start` com modelo selecionado e erro explícito quando modelo não existe;
  - `sanitizeFlow` preservando modelo e falhando sem fallback;
  - `sts-sidecar.py` carregando Kokoro e respondendo `/health`, `/tts`, `/tts-stream`.
- Teste E2E/Playwright da UI garantindo que Runner e Builder mantêm todas as seleções (Kokoro, Hy-MT2, auto-detect, etc.) intactas.
