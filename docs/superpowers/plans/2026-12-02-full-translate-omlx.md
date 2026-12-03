# Plano de Implementação: `full.translate.omlx`

Design aprovado: `docs/superpowers/specs/2026-12-02-full-translate-omlx-design.md`

## Divisão em 3 Especialistas Orca Paralelos
1. **Worker 1 (`packages/falador-nodes`)**:
   - Criar `packages/falador-nodes/src/full-translate-omlx.ts` (3 estágios sobre `oMLX :8080`: `WS /v1/audio/transcriptions/realtime` + `POST /v1/chat/completions` + `POST /v1/audio/speech` WAV streaming + `play-pcm`).
   - Remover `packages/falador-nodes/src/asr-lfm3.ts` e atualizar `packages/falador-nodes/src/index.ts`.
   - Atualizar testes em `nodes.test.ts`, `translate-and-approve.test.ts`, `asr-and-llm-paths.test.ts` e criar `full-translate-omlx.test.ts`.
2. **Worker 2 (Host & Fluxo)**:
   - Adicionar `GET /api/omlx/voices` em `apps/web-server.mjs` (proxy para `GET :8080/v1/audio/voices`).
   - Atualizar `packages/falador-cli/run-flow.mjs` (bindings `__isAudioMuted`, `__registerAudioMuteListener`, `__registerReset` para `full.translate.omlx`).
   - Exportar `fetchOmlxVoices` em `apps/web/src/api.ts`.
   - Criar `apps/tui/flows/full-translate-omlx.json` (`capture1` → `full1`).
3. **Worker 3 (UI Builder & Runner)**:
   - Substituir `asr.realtime.translate` por `full.translate.omlx` em `data.ts`, `NodeEditor.tsx`, `live-utils.ts`, `LiveView.tsx` e `App.tsx`.
   - Descoberta dinâmica sem limites para `sttModel`, `translateModel`, `ttsModel` (incl. `—`) e `voice` (via `/api/omlx/voices`), mantendo **todos** os parâmetros editáveis no Builder e no Runner (com `targetLanguage` direto sem auto-detect).

## Verificação Integrada Final
- `node --test --test-force-exit` nos testes de `falador-graph` + `falador-nodes`
- `validateFlow` em `apps/tui/flows/full-translate-omlx.json` e demais fluxos
- `(cd apps/web && npx tsc --noEmit && npm run build)`
