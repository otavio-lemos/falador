// falador-nodes — asr.realtime: STT streaming via WS /v1/realtime do server mlx-audio :8090
// ENTRADA:  in (pcm16k) PCM16 mono 16k (chunks crus de capture).
// SAÍDA:    out (tokens_parcial) CUMULATIVO por item: {text: tudo até agora, final}.
// Protocolo (mlx_audio/server.py, handler realtime_ws):
//   client → server: session.update (declara taxa de entrada; turn_detection), input_audio_buffer.append (b64),
//                    input_audio_buffer.commit (modo manual).
//   server → client: session.created/.updated, input_audio_buffer.committed,
//                    conversation.item.added, conversation.item.input_audio_transcription.delta/.completed,
//                    input_audio_buffer.speech_started/.speech_stopped, error.
// Modo 'server_vad' (default): Silero roda no server e auto-committa cada fala — ideal p/ conferência.
// Modo 'manual': cliente comita por commitEveryMs após a última chegada de áudio.
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { NodeCtx, NodeRuntime, NodeTypeDef } from '../../falador-graph/src/index.ts';
import { inheritTrace, type TraceMeta } from './trace.ts';

const DEFAULT_URL = process.env.FALADOR_ASR_URL ?? 'ws://127.0.0.1:8090/v1/realtime';
// LFM3-Audio 2B — SEM streaming STT (sem create_streaming_session): só serve p/ STS/TTS.
export const LFM3_AUDIO_SNAPSHOT =
  '/Users/otaviolemos/.cache/huggingface/hub/models--LiquidAI--LFM3-Audio-2B-MLX-8bit/snapshots/000ea4f93adbfdabd4b24295b5e838f6a1f0ffa8';
// Nemotron 3.5 ASR streaming — DEFAULT do modo Stream (melhor que o Voxtral nas nossas configs).
export const NEMOTRON_ASR_SNAPSHOT =
  'mlx-community/nemotron-3.5-asr-streaming-0.6b';
// Voxtral-Mini-4B-Realtime 4bit — streaming STT nativo (contrato StreamingSession), PT incluído.
export const VOXTRAL_SNAPSHOT =
  '/Users/otaviolemos/.cache/huggingface/hub/models--mlx-community--Voxtral-Mini-4B-Realtime-2602-4bit/snapshots/fdebf7b2af834a1db4b8a3c99ab7480b333adf9e';

/**
 * mlx_audio/server.py (:8090) exige path local do snapshot para não tentar baixar do HF
 * nem rejeitar IDs do omlx com `--` ou repo sem org (L28). Se `raw` já existe ou não há
 * match local, devolve `raw` inalterado.
 */
export function findLocalModelSnapshot(raw: string, home = homedir()): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (existsSync(trimmed)) return trimmed;
  const normalized = trimmed.replace(/^models--/, '').replace(/--/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  const lmRoot = join(home, '.lmstudio', 'models');
  const hfRoot = join(home, '.cache', 'huggingface', 'hub');

  if (parts.length >= 2) {
    const [org, repo] = [parts[parts.length - 2], parts[parts.length - 1]];
    const lmCandidate = join(lmRoot, org, repo);
    if (existsSync(lmCandidate)) return lmCandidate;
    const hfSnaps = join(hfRoot, `models--${org}--${repo}`, 'snapshots');
    if (existsSync(hfSnaps)) {
      try {
        const revs = readdirSync(hfSnaps).filter((d) => !d.startsWith('.'));
        if (revs.length > 0) return join(hfSnaps, revs[0]);
      } catch { /* ignore */ }
    }
  } else if (parts.length === 1) {
    const repo = parts[0];
    if (existsSync(lmRoot)) {
      try {
        for (const org of readdirSync(lmRoot)) {
          if (org.startsWith('.')) continue;
          const cand = join(lmRoot, org, repo);
          if (existsSync(cand)) return cand;
        }
      } catch { /* ignore */ }
    }
    if (existsSync(hfRoot)) {
      try {
        const hit = readdirSync(hfRoot).find((d) => d.startsWith('models--') && d.endsWith(`--${repo}`));
        if (hit) {
          const snaps = join(hfRoot, hit, 'snapshots');
          const revs = readdirSync(snaps).filter((d) => !d.startsWith('.'));
          if (revs.length > 0) return join(snaps, revs[0]);
        }
      } catch { /* ignore */ }
    }
  }
  return null;
}

export function resolveLocalAsrModelPath(raw: string, home = homedir()): string {
  return findLocalModelSnapshot(raw, home) ?? raw.trim();
}

const streamEngine: NodeTypeDef = {
  type: 'asr.transcript',
  paramNames: [
    'url',
    'model',
    'inputRate',
    'serverVad',
    'commitEveryMs',
    'silenceThresholdMs',
    'maxPendingMs',
    'vadSilenceMs',
    'vadPrefixPaddingMs',
    'vadThreshold',
    'emitInterruptOnSpeech',
    'bargeInDebounceMs',
    'outputRequired',
  ],
  bindingNames: ['__onCaption'],
  inputs: [{ name: 'in_wav', type: 'pcm16k' }],
  // DUAS saídas: out_stream (parciais, WS) e out_txt (frase inteira, POST /full).
  outputs: [
    { name: 'out_stream', type: 'tokens_parcial', required: false },
    { name: 'out_txt', type: 'phrase', required: false },
  ],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    for (const k of ['url', 'model']) {
      if (p[k] !== undefined && typeof p[k] !== 'string') {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser string` });
      }
    }
    for (const k of ['inputRate', 'commitEveryMs', 'silenceThresholdMs', 'maxPendingMs', 'vadSilenceMs'] as const) {
      if (p[k] !== undefined && (typeof p[k] !== 'number' || Number.isNaN(p[k]) || p[k] <= 0)) {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser número > 0` });
      }
    }
    if (p.vadPrefixPaddingMs !== undefined && (typeof p.vadPrefixPaddingMs !== 'number' || Number.isNaN(p.vadPrefixPaddingMs) || p.vadPrefixPaddingMs < 0)) {
      errs.push({ path: 'params.vadPrefixPaddingMs', code: 'INVALID_PARAM', message: 'vadPrefixPaddingMs deve ser número >= 0' });
    }
    if (p.vadThreshold !== undefined && (typeof p.vadThreshold !== 'number' || Number.isNaN(p.vadThreshold) || p.vadThreshold < 0 || p.vadThreshold > 1)) {
      errs.push({ path: 'params.vadThreshold', code: 'INVALID_PARAM', message: 'vadThreshold deve ser número entre 0 e 1' });
    }
    if (p.bargeInDebounceMs !== undefined && (typeof p.bargeInDebounceMs !== 'number' || Number.isNaN(p.bargeInDebounceMs) || p.bargeInDebounceMs < 0)) {
      errs.push({ path: 'params.bargeInDebounceMs', code: 'INVALID_PARAM', message: 'bargeInDebounceMs deve ser número >= 0' });
    }
    if (p.serverVad !== undefined && typeof p.serverVad !== 'boolean') {
      errs.push({ path: 'params.serverVad', code: 'INVALID_PARAM', message: 'serverVad deve ser boolean' });
    }
    if (p.emitInterruptOnSpeech !== undefined && typeof p.emitInterruptOnSpeech !== 'boolean') {
      errs.push({ path: 'params.emitInterruptOnSpeech', code: 'INVALID_PARAM', message: 'emitInterruptOnSpeech deve ser boolean' });
    }
    if (p.outputRequired !== undefined && typeof p.outputRequired !== 'boolean') {
      errs.push({ path: 'params.outputRequired', code: 'INVALID_PARAM', message: 'outputRequired deve ser boolean' });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    if (process.env.FALADOR_ASR_DEBUG) console.error('[asr dbg] CREATE chamado');
    const baseUrl = (ctx.params.url as string | undefined) ?? DEFAULT_URL;
    const rawModel = (ctx.params.model as string | undefined) ?? NEMOTRON_ASR_SNAPSHOT;
    const model = resolveLocalAsrModelPath(rawModel);
    const inputRate = (ctx.params.inputRate as number | undefined) ?? 16000;
    const serverVad = (ctx.params.serverVad as boolean | undefined) ?? true;
    const commitEveryMs = (ctx.params.commitEveryMs as number | undefined) ?? 900;
    const silenceThresholdMs = (ctx.params.silenceThresholdMs as number | undefined) ?? 800;
    const maxPendingMs = (ctx.params.maxPendingMs as number | undefined) ?? 1200;
    const vadSilenceMs = (ctx.params.vadSilenceMs as number | undefined) ?? 350;
    const vadPrefixPaddingMs = (ctx.params.vadPrefixPaddingMs as number | undefined) ?? 200;
    const vadThreshold = (ctx.params.vadThreshold as number | undefined) ?? 0.5;
    const emitInterruptOnSpeech = (ctx.params.emitInterruptOnSpeech as boolean | undefined) ?? false;
    const bargeInDebounceMs = (ctx.params.bargeInDebounceMs as number | undefined) ?? 300;
    const onCaption = ctx.bindings.__onCaption as
      | ((c: { text: string; final: boolean; trace?: TraceMeta }) => void)
      | undefined;

    let ws: WebSocket | null = null;
    let opened = false;
    // áudio que chegou antes da sessão abrir fica em buffer limitado por maxPendingMs
    let directSent = 0;
    const pending: Array<{ bytes: Uint8Array; ts: number }> = [];
    let accByItem = new Map<string, string>();
    const firstDeltaMsByItem = new Map<string, number>();
    let curItem: string | null = null;
    let lastAudioAt = 0;
    let lastCaptureMs = 0;
    let lastCommitAt = 0;
    let commitTimer: ReturnType<typeof setInterval> | null = null;
    let bargeInTimer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let backoff = 200;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let everOpened = false; // reconexão automática só depois da primeira abertura

    function clearBargeInTimer(): void {
      if (bargeInTimer !== null) {
        clearTimeout(bargeInTimer);
        bargeInTimer = null;
      }
    }

    function dropStalePending(now: number): number {
      let dropped = 0;
      while (pending.length > 0 && now - pending[0].ts > maxPendingMs) {
        pending.shift();
        dropped++;
      }
      if (dropped > 0) {
        ctx.metrics.counter('asr.transcript.pendingDropped', dropped);
      }
      return dropped;
    }

    function b64encode(bytes: Uint8Array): string {
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) {
        bin += String.fromCharCode(...bytes.subarray(i, i + CH));
      }
      return btoa(bin);
    }

    async function connect(): Promise<void> {
      if (stopped || ctx.signal.aborted) return;
      const url = `${baseUrl}?model=${encodeURIComponent(model)}`;
      ws = new WebSocket(url);
      ws.onopen = () => {
        opened = true;
        everOpened = true;
        backoff = 200;
        ctx.log('info', 'asr.realtime: sessão aberta');
        // Declara taxa 16k e turn detection. (server default é 24000.)
        const audioInput: Record<string, unknown> = {
          format: { type: 'audio/pcm', rate: inputRate },
          turn_detection: serverVad
            ? {
                type: 'server_vad',
                threshold: vadThreshold,
                prefix_padding_ms: vadPrefixPaddingMs,
                silence_duration_ms: vadSilenceMs,
              }
            : null,
        };
        if (process.env.FALADOR_ASR_DEBUG) console.error(`[asr dbg ${Math.round(Date.now() / 1000) % 10000}] ONOPEN inputRate=${inputRate} serverVad=${serverVad} pending=${pending.length}`);
        ws?.send(JSON.stringify({ type: 'session.update', session: { audio: { input: audioInput } } }));
        // flush do buffer pré-abertura (descartando frames mais velhos que maxPendingMs)
        const flush = () => {
          dropStalePending(Date.now());
          let n = 0;
          while (pending.length > 0) {
            const frame = pending.shift()!;
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64encode(frame.bytes) }));
              n++;
            }
          }
          if (process.env.FALADOR_ASR_DEBUG) ctx.log('info', `flush ${n} frames`);
          ctx.metrics.counter('asr.transcript.bufferedFlushed', 1);
        };
        setTimeout(flush, 0);
        if (!serverVad) {
          commitTimer = setInterval(maybeCommit, Math.min(commitEveryMs, 200));
        }
      };
      ws.onmessage = (ev: MessageEvent) => {
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          return;
        }
        void handleServerEvent(m);
      };
      ws.onerror = () => {
        ctx.log('warn', 'asr.realtime: erro no WebSocket');
      };
      ws.onclose = () => {
        if (process.env.FALADOR_ASR_DEBUG) ctx.log('info', `ws-CLOSE ${JSON.stringify({ code: (arguments as never), wasClean: true }).slice(0, 80)}`);
        opened = false;
        clearBargeInTimer();
        if (commitTimer) {
          clearInterval(commitTimer);
          commitTimer = null;
        }
        if (stopped || ctx.signal.aborted) return;
        ctx.metrics.counter('asr.transcript.reconnects', 1);
        const wait = backoff;
        backoff = Math.min(backoff * 2, 5000);
        reconnectTimer = setTimeout(() => void connect(), wait);
        void reconnectTimer;
      };
    }

    async function handleServerEvent(m: Record<string, unknown>): Promise<void> {
      const type = String(m.type ?? '');
      if (process.env.FALADOR_ASR_DEBUG) console.error(`[asr dbg ${Math.round(Date.now() / 1000) % 10000}] ws-ev ${type} ${JSON.stringify(m).slice(0, 120)}`);
      if (type === 'error') {
        ctx.log('error', `asr.realtime server: ${JSON.stringify((m as any).error ?? m)}`);
        return;
      }
      if (type === 'input_audio_buffer.speech_started') {
        if (emitInterruptOnSpeech && !stopped && !ctx.signal.aborted) {
          clearBargeInTimer();
          bargeInTimer = setTimeout(() => {
            bargeInTimer = null;
            if (stopped || ctx.signal.aborted) return;
            ctx.metrics.counter('asr.transcript.interrupts', 1);
            ctx.emitControl('out_stream', { kind: 'interrupt', scope: 'port', reason: 'speech_started' });
            ctx.emitControl('out_txt', { kind: 'interrupt', scope: 'port', reason: 'speech_started' });
          }, bargeInDebounceMs);
        }
        return;
      }
      if (type === 'input_audio_buffer.speech_stopped') {
        clearBargeInTimer();
        return;
      }
      if (type === 'conversation.item.added') {
        curItem = String((m as any).item?.id ?? '');
        if (!accByItem.has(curItem)) accByItem.set(curItem, '');
        return;
      }
      if (type === 'conversation.item.input_audio_transcription.delta') {
        const item = String((m as any).item_id ?? curItem ?? '');
        const delta = String((m as any).delta ?? '');
        const acc = (accByItem.get(item) ?? '') + delta;
        accByItem.set(item, acc);
        const now = Date.now();
        if (!firstDeltaMsByItem.has(item)) firstDeltaMsByItem.set(item, now);
        const tAsrFirstMs = firstDeltaMsByItem.get(item)!;
        const tracePatch: Partial<TraceMeta> = {
          turnId: item || undefined,
          tCaptureMs: lastCaptureMs || undefined,
          tAsrFirstMs,
        };
        const meta = { itemId: item, ...inheritTrace(undefined, tracePatch) };
        await ctx.emit('out_stream', { text: acc, final: false }, { meta });
        if (acc) {
          try { onCaption?.({ text: acc, final: false, trace: meta.trace }); } catch { /* callback do host */ }
        }
        return;
      }
      if (type === 'conversation.item.input_audio_transcription.completed') {
        const item = String((m as any).item_id ?? curItem ?? '');
        const transcript = String((m as any).transcript ?? accByItem.get(item) ?? '');
        accByItem.delete(item);
        const now = Date.now();
        const tAsrFirstMs = firstDeltaMsByItem.get(item) ?? now;
        firstDeltaMsByItem.delete(item);
        ctx.metrics.counter('asr.transcript.turns', 1);
        const tracePatch: Partial<TraceMeta> = {
          turnId: item || undefined,
          tCaptureMs: lastCaptureMs || undefined,
          tAsrFirstMs,
          tAsrFinalMs: now,
        };
        const meta = { itemId: item, ...inheritTrace(undefined, tracePatch) };
        await ctx.emit('out_stream', { text: transcript, final: true }, { meta });
        if (transcript) {
          try { onCaption?.({ text: transcript, final: true, trace: meta.trace }); } catch { /* callback do host */ }
        }
        return;
      }
      // committed / session.* : nada a emitir
    }

    function maybeCommit(): void {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      if (lastAudioAt === 0) return;
      if (curItem === null) {
        // nada em andamento: comite só se passou commitEveryMs desde a última fala (loop curto)
        if (now - lastCommitAt < commitEveryMs) return;
        ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        lastCommitAt = now;
        return;
      }
      // item aberto: só comite após silêncio >= silenceThresholdMs e commitEveryMs decorridos
      if (now - lastAudioAt >= silenceThresholdMs && now - lastCommitAt >= commitEveryMs) {
        ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
        lastCommitAt = now;
      }
    }

    return {
      async start() {
        if (process.env.FALADOR_ASR_DEBUG) console.error('[asr dbg] START chamado');
        await connect();
      },
      async onInput(_port, msg) {
        if (msg.control || stopped || ctx.signal.aborted) return;
        const bytes =
          msg.payload instanceof Uint8Array
            ? msg.payload
            : typeof (msg.payload as any)?.data === 'string' // {data: b64}
              ? new Uint8Array(Buffer.from(String((msg.payload as any).data), 'base64'))
              : null;
        if (bytes == null || bytes.length === 0) return;
        const now = Date.now();
        lastAudioAt = now;
        const incomingTrace = msg.meta?.trace as TraceMeta | undefined;
        lastCaptureMs = incomingTrace?.tCaptureMs ?? msg.ts ?? now;
        if (!opened || !ws || ws.readyState !== WebSocket.OPEN) {
          dropStalePending(now);
          pending.push({ bytes, ts: now });
          ctx.metrics.counter('asr.transcript.bufferedPushed', 1);
          return;
        }
        directSent++;
        if (process.env.FALADOR_ASR_DEBUG && directSent <= 3) ctx.log('info', `send append #${directSent} len=${bytes.length}`);
        ws.send(JSON.stringify({
          type: 'input_audio_buffer.append',
          audio: b64encode(bytes),
        }));
        if (!serverVad) maybeCommit();
      },
      async stop(_reason: string) {
        stopped = true;
        clearBargeInTimer();
        if (commitTimer) clearInterval(commitTimer);
        commitTimer = null;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = null;
        try {
          if (!serverVad && ws && ws.readyState === WebSocket.OPEN && curItem !== null) {
            ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
          }
          ws?.close();
        } catch { /* already closed */ }
        ws = null;
        opened = false;
      },
    };
  },
};

// ─── modo FULL: POST /v1/audio/transcriptions (aceita QUALQUER modelo do :8090) ───
// Acumula PCM e transcreve a utterance inteira a cada flushSec (ou no stop).
const FULL_URL = process.env.FALADOR_ASR_HTTP ?? 'http://127.0.0.1:8090';

function toWav(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const header = new ArrayBuffer(44);
  const v = new DataView(header);
  const str = (off: number, x: string) => { for (let i = 0; i < x.length; i++) v.setUint8(off + i, x.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + pcm.byteLength, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, pcm.byteLength, true);
  const out = new Uint8Array(44 + pcm.byteLength);
  out.set(new Uint8Array(header), 0);
  out.set(pcm, 44);
  return out;
}

function createFull(ctx: NodeCtx): NodeRuntime {
  const model = String(ctx.params.model ?? '');
  const flushSec = Number(ctx.params.flushSec ?? 30); // teto de segurança (fala contínua)
  const SAMPLE_RATE = 16000;
  // VAD por energia (RMS) em frames de 30 ms — melhor prática de mercado (WhisperX/faster-whisper):
  // corta a utterance no silêncio em vez de no relógio; flushSec só impede buffer preso.
  const SILENCE_MS = Number(ctx.params.minSilenceMs ?? 500);
  const RMS_GATE = Number(ctx.params.rmsGate ?? 1.5e-4);
  const MIN_SPEECH_MS = Number(ctx.params.minSpeechMs ?? 300); // janela sem fala NÃO vai ao modelo
  const FRAME = 960; // 30 ms @16k (s16le)

  // Alucinações clássicas do Whisper em áudio SEM fala — só descartadas quando a janela
  // teve pouquíssima fala (speechRatio baixo), então não afeta fala real.
  const HALLUCINATION = /^(thank you\.?|thanks for watching!?|thank you for watching!?|obrigad[oa]\.?|legendas pela comunidade.*|subtitles by.*|amara\.org.*|you\.?|\.+|♪+)$/i;

  let pending = new Uint8Array(0);
  let scanOff = 0;     // bytes já varridos (só frames completos) — evita recontar
  let speechMs = 0;    // frames de fala na utterance atual
  let silenceMs = 0;   // silêncio consecutivo (ms)
  let inFlight = false;
  let stopped = false;
  let silenceLogged = false; // loga o descarte de silêncio 1× por trecho, não a cada janela
  const MAX_CARRY = Math.floor(flushSec * SAMPLE_RATE * 2); // teto do áudio carregado p/ a próxima janela

  // retorna o RMS de um frame s16le (0..1)
  function frameRms(buf: Uint8Array, off: number, len: number): number {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let sum = 0;
    const n = len >> 1;
    for (let i = 0; i < n; i++) {
      const v = (dv.getInt16(off + i * 2, true) / 32768);
      sum += v * v;
    }
    return n ? Math.sqrt(sum / n) : 0;
  }

  function resetUtterance(): void {
    pending = new Uint8Array(0);
    scanOff = 0;
    speechMs = 0;
    silenceMs = 0;
  }

  // NÃO há retentativa possível (é conversa ao vivo): se o modelo não devolveu texto,
  // o áudio da janela volta para o início do buffer e entra na próxima transcrição.
  function carryForward(pcm: Uint8Array): void {
    const tail = pcm.byteLength > MAX_CARRY ? pcm.subarray(pcm.byteLength - MAX_CARRY) : pcm;
    const merged = new Uint8Array(tail.byteLength + pending.byteLength);
    merged.set(tail, 0);
    merged.set(pending, tail.byteLength);
    pending = merged;
    scanOff = 0;     // re-varre o buffer combinado (contagem recomeça, sem duplicar fala)
    speechMs = 0;
    silenceMs = 0;
  }

  async function flush(final = false): Promise<void> {
    if (stopped || inFlight || pending.byteLength === 0) return;
    const pcm = pending;
    const totalMs = (pcm.byteLength / 2 / SAMPLE_RATE) * 1000;
    const speechMsSnap = speechMs; // capturar ANTES do reset
    const speechRatio = totalMs > 0 ? speechMsSnap / totalMs : 0;
    resetUtterance();
    // Janela sem fala suficiente (só silêncio/ruído): NÃO manda ao modelo — evita "Thank you".
    if (speechMsSnap < MIN_SPEECH_MS) {
      if (!silenceLogged) {
        ctx.log('info', `silêncio (${(totalMs / 1000).toFixed(1)}s) — sem áudio de fala, janelas descartadas`);
        silenceLogged = true;
      }
      ctx.metrics.counter('asr.transcript.skipped', 1);
      return;
    }
    silenceLogged = false;
    inFlight = true;
    let failed = false;
    const seconds = pcm.byteLength / 2 / SAMPLE_RATE;
    const t0 = Date.now();
    try {
      const form = new FormData();
      form.append('file', new Blob([toWav(pcm, SAMPLE_RATE)], { type: 'audio/wav' }), 'audio.wav');
      form.append('model', model);
      form.append('response_format', 'json');
      // no stop() o signal do run já está abortado: usa só o timeout próprio.
      const res = await fetch(`${FULL_URL}/v1/audio/transcriptions`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const raw = (await res.json()) as { text?: string };
      const text = String(raw.text ?? '').trim();
      ctx.metrics.timer('asr.transcript.ms', Date.now() - t0);
      if (!text) {
        ctx.log('info', `transcrição vazia (${seconds.toFixed(1)}s) — áudio segue p/ a próxima janela`);
        failed = true;
        return;
      }
      // Alucinação de silêncio em janela com pouca fala → descarta.
      if (HALLUCINATION.test(text) && speechRatio < 0.25) {
        ctx.log('info', `descarta alucinação "${text}" (fala ${(speechRatio * 100).toFixed(0)}%)`);
        ctx.metrics.counter('asr.transcript.hallucinations', 1);
        return;
      }
      ctx.log('info', `transcrição (${seconds.toFixed(1)}s): "${text.slice(0, 80)}"`);
      await ctx.emit('out_txt', text, { meta: { seconds } });
      const onCaption = ctx.bindings.__onCaption as ((c: { text: string; final: boolean }) => void) | undefined;
      try { onCaption?.({ text, final: true }); } catch { /* callback do host */ }
    } catch (e: unknown) {
      if (!stopped) {
        ctx.log('error', `asr.transcript (full) falhou: ${(e as Error)?.message ?? String(e)}`);
        ctx.metrics.counter('asr.transcript.errors', 1);
        failed = true;
      }
    } finally {
      inFlight = false;
      if (failed && !final && !stopped) carryForward(pcm);
    }
  }

  return {
    async start() {},
    async onInput(_port, msg) {
      if (stopped || ctx.signal.aborted || msg.control) return;
      const pcm = msg.payload instanceof Uint8Array ? msg.payload : null;
      if (!pcm || pcm.byteLength === 0) return;
      const merged = new Uint8Array(pending.byteLength + pcm.byteLength);
      merged.set(pending, 0);
      merged.set(pcm, pending.byteLength);
      pending = merged;
      // VAD: varre SÓ os frames novos (scanOff avança) — sem recontar o buffer inteiro.
      while (scanOff + FRAME <= pending.byteLength) {
        if (frameRms(pending, scanOff, FRAME) < RMS_GATE) silenceMs += 30;
        else { speechMs += 30; silenceMs = 0; }
        scanOff += FRAME;
      }
      const secs = pending.byteLength / 2 / SAMPLE_RATE;
      // fim de utterance por silêncio OU teto de duração
      if ((silenceMs >= SILENCE_MS && scanOff >= FRAME) || secs >= flushSec) await flush();
    },
    async stop() {
      while (inFlight) await new Promise((r) => setTimeout(r, 20));
      await flush(true); // no fim do run não há próxima janela: não carrega adiante
      stopped = true;
    },
  };
}

// UM componente na tela, DOIS motores: 'stream' (WS /v1/realtime) e 'full' (POST transcrições).
export const asrTranscript: NodeTypeDef = {
  ...streamEngine,
  paramNames: ['mode', 'flushSec', 'minSilenceMs', 'rmsGate', 'minSpeechMs', ...streamEngine.paramNames],
  validateParams: (p) => {
    const errs = streamEngine.validateParams?.(p) ?? [];
    if (p.mode !== undefined && p.mode !== 'stream' && p.mode !== 'full') {
      errs.push({ path: 'params.mode', code: 'INVALID_PARAM', message: "mode deve ser 'stream' | 'full'" });
    }
    if (p.flushSec !== undefined && (typeof p.flushSec !== 'number' || Number.isNaN(p.flushSec) || p.flushSec <= 0)) {
      errs.push({ path: 'params.flushSec', code: 'INVALID_PARAM', message: 'flushSec deve ser número > 0' });
    }
    if (p.minSilenceMs !== undefined && (typeof p.minSilenceMs !== 'number' || Number.isNaN(p.minSilenceMs) || p.minSilenceMs <= 0)) {
      errs.push({ path: 'params.minSilenceMs', code: 'INVALID_PARAM', message: 'minSilenceMs deve ser número > 0' });
    }
    if (p.rmsGate !== undefined && (typeof p.rmsGate !== 'number' || Number.isNaN(p.rmsGate) || p.rmsGate < 0)) {
      errs.push({ path: 'params.rmsGate', code: 'INVALID_PARAM', message: 'rmsGate deve ser número >= 0' });
    }
    if (p.minSpeechMs !== undefined && (typeof p.minSpeechMs !== 'number' || Number.isNaN(p.minSpeechMs) || p.minSpeechMs < 0)) {
      errs.push({ path: 'params.minSpeechMs', code: 'INVALID_PARAM', message: 'minSpeechMs deve ser número >= 0' });
    }
    return errs;
  },
  create: (ctx) => (String(ctx.params.mode ?? 'stream') === 'full' ? createFull(ctx) : streamEngine.create(ctx)),
};
