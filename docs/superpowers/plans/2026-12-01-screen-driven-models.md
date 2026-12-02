# Screen-Driven Models and Configurations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the UI screen (Runner and Builder) the single source of truth for which models, arguments, and options are loaded and executed by local services (`asr` `:8090`, `tts` `:8091`, `omni` `:8092`, `omlx` `:8080`) and nodes, failing explicitly without silent fallback when a model is missing.

**Architecture:**
1. `App.tsx` (`handleStart` and `onTest`) extracts `{ services, models }` from the active `Flow` and sends them to `POST /api/services/start` without mutating or falling back node models/options.
2. `web-server.mjs` resolves each requested model to its local snapshot path (failing 400/500 if missing), checks whether running sidecars already serve that exact model, restarts any mismatched sidecar via `faladorctl` with `FALADOR_*_MODEL` env overrides, and leaves `./faladorctl start` (no args) starting only `:8787`.
3. `services/sts-sidecar.py` loads either `Lfm3Model` (`mlx_audio.sts`) or `mlx_audio.tts` (e.g. `Kokoro-82M-bf16`) on `/tts`, `/tts-stream`, and `/health`, while `live-utils.ts`, `LiveView.tsx`, `NodeEditor.tsx`, and `sinks.ts` preserve screen selections, expose model-appropriate options, and fail explicitly on model mismatch.

**Tech Stack:** TypeScript, React, Carbon React, Node.js (`node --test`), Python (`mlx_audio`), Bash (`faladorctl`).

**Spec:** [2026-12-01-screen-driven-models-design.md](file:///Users/otaviolemos/ml/falador/docs/superpowers/specs/2026-12-01-screen-driven-models-design.md)

## Global Constraints
- `./faladorctl start` without arguments starts ONLY `web` (`:8787`).
- No silent model fallbacks anywhere (`App.tsx`, `live-utils.ts`, `LiveView.tsx`, `web-server.mjs`, `sinks.ts`): missing local model or mismatched loaded model must produce an explicit error.
- Only implement what was requested in the spec; do not add unrelated features or download models automatically.

## Review Focus
- Sidecar already running on `:8091` with `LFM3-Audio` when user switches UI to `Kokoro-82M-bf16` and clicks Iniciar/Testar → must stop and restart `:8091` with `Kokoro`.
- Model selected in UI does not exist in `~/.cache/huggingface/hub` or `~/.lmstudio/models` → `/api/services/start` returns explicit error, run does not start with a fallback model.
- Builder `onTest` clicked after editing model/params in `NodeEditor` → must also start/restart services with Builder's selected models.
- `translate.llm` `sourceLanguage: ""` (`auto-detect`) and `targetLanguage` preserved verbatim without forced fallback.
- `out.speech` voice/language options adapt to `Kokoro` vs `LFM3-Audio` without hiding or overwriting user choices.

---

### Task 1: Support `mlx_audio.tts` (Kokoro) alongside `Lfm3Model` in `services/sts-sidecar.py`

**Files:**
- Modify: `services/sts-sidecar.py`
- Test: `.venv/bin/python -m unittest` (new unit test `services/test_sts_sidecar.py`)

**Interfaces:**
- Produces HTTP endpoints on `:8091`: `GET /health -> {"model": "<path>", "backend": "lfm3"|"tts", "ready": true}`, `POST /tts`, `POST /tts-stream`.

- [ ] **Step 1: Write failing unit test for Kokoro model loading & `/health` / `/tts` / `/tts-stream` in `services/test_sts_sidecar.py`**
  Test helper `_is_lfm3_audio_model(model_path)` and `_kokoro_lang_code(language)` and `_normalize_kokoro_voice(voice, language)`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `.venv/bin/python -m unittest services/test_sts_sidecar.py -v`
- [ ] **Step 3: Implement TTS (`mlx_audio.tts.utils.load_model`) backend in `services/sts-sidecar.py`**
  Detect `lfm3_audio` vs `mlx_audio.tts` via `config.json` (`model_type`). For `tts` (Kokoro), generate audio via `MODEL.generate(text=..., voice=..., speed=..., lang_code=...)`, convert `res.audio` to `int16` PCM 24kHz for `/tts` (WAV) and `/tts-stream` (raw PCM chunks), and return `{"model": MODEL_PATH, "backend": BACKEND, "ready": True}` in `GET /health`.
- [ ] **Step 4: Run test to verify it passes**
  Run: `.venv/bin/python -m unittest services/test_sts_sidecar.py -v`

---

### Task 2: Model-aware `faladorctl` & `POST /api/services/start` in `apps/web-server.mjs`

**Files:**
- Modify: `faladorctl`
- Modify: `apps/web-server.mjs`
- Test: `apps/web-server.routes.test.mjs`

**Interfaces:**
- Consumes `POST /api/services/start` body `{ services: string[], models?: { asr?: string, tts?: string, omni?: string } }`.
- `faladorctl` honors `FALADOR_ASR_MODEL`, `FALADOR_TTS_MODEL`, `FALADOR_OMNI_MODEL` when starting `asr`, `tts`, `omni`.

- [ ] **Step 1: Add route tests in `apps/web-server.routes.test.mjs`**
  Test that `POST /api/services/start` with `{ services: ['tts'], models: { tts: 'nonexistent-model-xyz' } }` returns HTTP 400 with `{ ok: false, error: ... }` and does NOT fall back.
- [ ] **Step 2: Run route tests to verify failure**
  Run: `node --test --test-force-exit apps/web-server.routes.test.mjs`
- [ ] **Step 3: Update `faladorctl` and `apps/web-server.mjs`**
  - In `faladorctl`: allow `FALADOR_ASR_MODEL`, `FALADOR_TTS_MODEL`, `FALADOR_OMNI_MODEL` env vars to override the default snapshot paths in `SERVICES`.
  - In `apps/web-server.mjs`: add `resolveLocalModelPath(id)` (checks exact path, `~/.lmstudio/models`, `~/.cache/huggingface/hub/models--*`); if a requested model for `asr`/`tts`/`omni` does not resolve to an existing local path, return `400` JSON `{ ok: false, error }`. Check running service's loaded model (`/health` for `tts`/`omni`, `/v1/models` for `asr`); if different from requested model, run `./faladorctl stop <svc>` before `./faladorctl start <svc>` with the resolved env override.
- [ ] **Step 4: Run route tests to verify pass**
  Run: `node --test --test-force-exit apps/web-server.routes.test.mjs`

---

### Task 3: Remove silent fallbacks and preserve screen selections in `App.tsx`, `live-utils.ts`, `LiveView.tsx`, `NodeEditor.tsx`

**Files:**
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/live-utils.ts`
- Modify: `apps/web/src/views/LiveView.tsx`
- Modify: `apps/web/src/components/NodeEditor.tsx`

- [ ] **Step 1: Update `apps/web/src/App.tsx`**
  - Extract `flowServiceModels(f)` from enabled nodes (`asr.transcript` -> `asr`, `out.speech`/`tts.sts`/`asr.realtime.translate` -> `tts`/`omni`).
  - Send `{ services, models }` in `handleStart` AND in `onTest` (wait for services to be ready with the requested models before `runner.start`; if `/api/services/start` returns `!ok`, show error toast and abort run).
  - Remove the `useEffect` (lines 175–260) that silently rewrites `n.params.model` in `liveFlow`.
  - In `applyInputMode`, do not wipe `params.input` when switching modes; on initial load, prefer the flow's own `modeFromFlow(f)` / `outputModeFromFlow(f)` over stale `localStorage`.
- [ ] **Step 2: Update `apps/web/src/live-utils.ts`**
  - In `sanitizeFlow`, remove silent model replacement (`chatModels[0]`, `translationModels[0]`, `decisionModels[0]`, `'Hy-MT2-1.8B-8bit'`). Keep `n.params.model` as selected on screen.
  - Add `voiceOptionsForModel(modelId)` returning Kokoro voices when `/kokoro/i.test(modelId)` and `['female', 'male']` for LFM3-Audio/Omni.
- [ ] **Step 3: Update `apps/web/src/views/LiveView.tsx` & `apps/web/src/components/NodeEditor.tsx`**
  - In `LiveView.tsx`: if `selectedId` is not in `items`, prepend `{ id: selectedId, label: shortModel(selectedId) }` instead of displaying `items[0]`; use `voiceOptionsForModel(s.value)` for `voice` dropdown.
  - In `NodeEditor.tsx`: expose all node parameters (`paramNames`) instead of hiding `translate.llm` / `out.speech` / `asr.transcript` parameters, and use `voiceOptionsForModel` for `voice`.
- [ ] **Step 4: Build web UI & run typecheck**
  Run: `cd apps/web && npx tsc --noEmit && npm run build`

---

### Task 4: Verify loaded model in `packages/falador-nodes/src/sinks.ts` (fail-closed, no fallback)

**Files:**
- Modify: `packages/falador-nodes/src/sinks.ts`
- Test: `packages/falador-nodes/test/sinks-and-capture.test.ts`

- [ ] **Step 1: Add test in `packages/falador-nodes/test/sinks-and-capture.test.ts`**
  Verify `out.speech` passes `model` in `/tts-stream` body and errors if `rawModel` is configured and `/health` reports a different model.
- [ ] **Step 2: Implement model verification in `sinks.ts`**
  In `start()` of `out.speech` (when enabled and not muted), if `rawModel` is set, check `GET ${ttsUrl}/health` and emit `ctx.log('error', ...)` / throw if the loaded model does not match `rawModel` (no fallback). Include `model: rawModel` in `/tts-stream` request JSON.
- [ ] **Step 3: Run node tests**
  Run: `node --test --test-force-exit packages/falador-nodes/test/sinks-and-capture.test.ts`
