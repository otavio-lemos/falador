// falador-nodes — full.translate.omlx: pipeline unificado STT + Tradução + TTS sobre oMLX :8080
// Entradas: in_wav (pcm16k) | in_txt (phrase)
// Saídas:   out_stream (tokens_parcial) | out_txt (phrase)
import type { ChildProcess } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ControlMsg, NodeCtx, NodeRuntime, NodeTypeDef } from '../../falador-graph/src/index.ts';
import { omlxAuthHeaders, payloadText, postSse } from './sse.ts';
import { inheritTrace } from './trace.ts';
import {
  computeAgreement,
  detectSourceLanguage,
  dynamicMaxTokens,
  resolveTranslateAdapter,
  sanitizeTranslation,
  stripNgramLoop,
  toIsoLangCode,
  type TokenProb,
} from './translate-llm.ts';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8080';
const DEFAULT_STT_MODEL = 'mlx-community--nemotron-3.5-asr-streaming-0.6b';
const DEFAULT_TRANSLATE_MODEL = 'Hy-MT3-1.8B-MLX-4bit';
const DEFAULT_TTS_MODEL = 'LiquidAI--LFM3-Audio-2B-MLX-8bit';
const DEFAULT_TARGET_LANGUAGE = 'Portuguese';
const DEFAULT_VOICE = 'female';
const DEFAULT_TTS_SPEED = 1.25;
const DEFAULT_SILENCE_FLUSH_MS = 600;
const DEFAULT_MAX_QUEUE = 4;
const DEFAULT_SAMPLE_RATE = 24000;
const PRE_READY_MAX_MS = 1200;
const PRE_READY_MAX_BYTES = 38400; // 1200 ms * 16000 Hz * 2 bytes

const KOKORO_VOICES: Record<string, { male: string; female: string }> = {
  pt: { male: 'pm_alex', female: 'pf_dora' },
  en: { male: 'am_adam', female: 'af_heart' },
  es: { male: 'em_alex', female: 'ef_dora' },
  fr: { male: 'ff_siwis', female: 'ff_siwis' },
  it: { male: 'im_nicola', female: 'if_sara' },
  ja: { male: 'jm_kumo', female: 'jf_alpha' },
  zh: { male: 'zm_yunjian', female: 'zf_xiaobei' },
  hi: { male: 'hm_omega', female: 'hf_alpha' },
};

// Idiomas de fala do LFM3-Audio/LFM3-Omni no oMLX (`engine/lfm3_speech.py: LANGUAGES`).
// Fora desta lista o servidor responde 500 (ValueError), então o campo é omitido.
export const LFM3_SPEECH_LANGS: Record<string, string> = {
  ar: 'Arabic', da: 'Danish', de: 'German', el: 'Greek', en: 'English', es: 'Spanish',
  fi: 'Finnish', fr: 'French', he: 'Hebrew', it: 'Italian', ja: 'Japanese', ko: 'Korean',
  nl: 'Dutch', pl: 'Polish', pt: 'Portuguese', sv: 'Swedish', tr: 'Turkish', zh: 'Chinese',
};

// Kokoro recebe `lang_code` de UMA letra (mlx-audio `kokoro/pipeline.py: ALIASES/LANG_CODES`).
const KOKORO_LANG_CODES: Record<string, string> = {
  en: 'a', es: 'e', fr: 'f', hi: 'h', it: 'i', pt: 'p', ja: 'j', zh: 'z',
};

// `macos-say` resolve a voz por locale BCP-47 (utils/macos_say.py: voiceWithLanguage:).
const MACOS_SAY_LOCALES: Record<string, string> = {
  ar: 'ar-SA', da: 'da-DK', de: 'de-DE', el: 'el-GR', en: 'en-US', es: 'es-ES',
  fi: 'fi-FI', fr: 'fr-FR', he: 'he-IL', it: 'it-IT', ja: 'ja-JP', ko: 'ko-KR',
  nl: 'nl-NL', pl: 'pl-PL', pt: 'pt-BR', sv: 'sv-SE', tr: 'tr-TR', zh: 'zh-CN',
};

/**
 * Codifica o idioma da fala no formato que cada família de modelo TTS espera.
 * Cada modelo seta idioma de um jeito: LFM3 por ISO/nome no prompt de sistema,
 * Kokoro por `lang_code` de uma letra, macOS `say` por locale. Devolve `''`
 * quando o modelo não aceita o idioma — o campo é omitido e o servidor usa o
 * próprio default, nunca um valor que o faça responder 500.
 */
export function encodeTtsLanguage(ttsModel: string, language: string): string {
  const raw = language.trim();
  if (!raw) return '';
  const iso = toIsoLangCode(raw).toLowerCase().split(/[-_]/)[0];
  if (/kokoro/i.test(ttsModel)) return KOKORO_LANG_CODES[iso] ?? '';
  if (/lfm3|lfm.*(?:audio|omni)/i.test(ttsModel)) return LFM3_SPEECH_LANGS[iso] ? iso : '';
  if (/macos-?say/i.test(ttsModel)) return MACOS_SAY_LOCALES[iso] ?? '';
  return '';
}

export function toWsRealtimeUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  const wsBase = clean.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}/v1/audio/transcriptions/realtime`;
}

export function resolveKokoroVoice(ttsModel: string, voice: string, targetLanguage: string): string {
  const cleanVoice = voice.trim();
  if (!/kokoro/i.test(ttsModel)) return cleanVoice || DEFAULT_VOICE;
  const low = cleanVoice.toLowerCase();
  if (low !== 'male' && low !== 'female') return cleanVoice;
  const iso = toIsoLangCode(targetLanguage).toLowerCase().split(/[-_]/)[0];
  const table = KOKORO_VOICES[iso] ?? KOKORO_VOICES.en;
  return table[low];
}

export function parseWavHeaderSampleRate(header: Uint8Array, fallback = DEFAULT_SAMPLE_RATE): number {
  if (header.byteLength < 44) return fallback;
  const riff = String.fromCharCode(header[0], header[1], header[2], header[3]);
  const wave = String.fromCharCode(header[8], header[9], header[10], header[11]);
  if (riff !== 'RIFF' || wave !== 'WAVE') return fallback;
  const dv = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const sr = dv.getUint32(24, true);
  return sr > 0 && sr <= 192000 ? sr : fallback;
}

function countWords(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

function extractPcm16(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) return payload;
  if (payload !== null && typeof payload === 'object') {
    const pl = payload as { format?: string; data?: Uint8Array };
    if (pl.format === 'wav' && pl.data instanceof Uint8Array) {
      return pl.data.byteLength > 44 ? pl.data.subarray(44) : null;
    }
  }
  return null;
}

export const fullTranslateOmlx: NodeTypeDef = {
  type: 'full.translate.omlx',
  paramNames: [
    'baseUrl',
    'sttModel',
    'translateModel',
    'ttsModel',
    'sourceLanguage',
    'targetLanguage',
    'ttsLanguage',
    'voice',
    'ttsSpeed',
    'waitK',
    'minIntervalMs',
    'silenceFlushMs',
    'maxQueue',
    'temperature',
    'maxTokens',
    'logprobThreshold',
    'player',
  ],
  bindingNames: ['__onCaption', '__isAudioMuted', '__registerAudioMuteListener', '__registerReset'],
  inputs: [
    { name: 'in_wav', type: 'pcm16k', required: false },
    { name: 'in_txt', type: 'phrase', required: false, multi: true },
  ],
  outputs: [
    { name: 'out_stream', type: 'tokens_parcial', required: false },
    { name: 'out_txt', type: 'phrase', required: false },
  ],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    for (const k of ['baseUrl', 'sttModel', 'translateModel', 'ttsModel', 'sourceLanguage', 'targetLanguage', 'ttsLanguage', 'voice', 'player'] as const) {
      if (p[k] !== undefined && typeof p[k] !== 'string') {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser string` });
      }
    }
    for (const k of ['ttsSpeed', 'silenceFlushMs', 'maxTokens'] as const) {
      if (p[k] !== undefined && (typeof p[k] !== 'number' || Number.isNaN(p[k]) || p[k] <= 0)) {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser número > 0` });
      }
    }
    for (const k of ['waitK', 'minIntervalMs', 'temperature'] as const) {
      if (p[k] !== undefined && (typeof p[k] !== 'number' || Number.isNaN(p[k]) || p[k] < 0)) {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser número >= 0` });
      }
    }
    if (p.maxQueue !== undefined && (typeof p.maxQueue !== 'number' || Number.isNaN(p.maxQueue) || p.maxQueue < 1)) {
      errs.push({ path: 'params.maxQueue', code: 'INVALID_PARAM', message: 'maxQueue deve ser número >= 1' });
    }
    if (p.logprobThreshold !== undefined && (typeof p.logprobThreshold !== 'number' || Number.isNaN(p.logprobThreshold) || p.logprobThreshold < 0 || p.logprobThreshold > 1)) {
      errs.push({ path: 'params.logprobThreshold', code: 'INVALID_PARAM', message: 'logprobThreshold deve estar entre 0 e 1' });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    const baseUrl = ((ctx.params.baseUrl as string | undefined) ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    const sttModel = ((ctx.params.sttModel as string | undefined) ?? DEFAULT_STT_MODEL).trim();
    const translateModel = ((ctx.params.translateModel as string | undefined) ?? DEFAULT_TRANSLATE_MODEL).trim();
    const rawTtsModel = ctx.params.ttsModel === undefined ? DEFAULT_TTS_MODEL : String(ctx.params.ttsModel).trim();
    const ttsEnabled = Boolean(rawTtsModel && rawTtsModel !== '-' && rawTtsModel !== '—');
    const rawSourceLang = String(ctx.params.sourceLanguage ?? '').trim();
    const targetLanguage = String(ctx.params.targetLanguage ?? '').trim() || DEFAULT_TARGET_LANGUAGE;
    // Idioma da FALA: escolhido na hora pelo usuário. Vazio = segue targetLanguage.
    const ttsLanguage = String(ctx.params.ttsLanguage ?? '').trim() || targetLanguage;
    // Cada modelo tem o seu formato de idioma; `''` = omite (default do servidor).
    const encodedTtsLanguage = encodeTtsLanguage(rawTtsModel, ttsLanguage);
    const rawVoice = String(ctx.params.voice ?? DEFAULT_VOICE).trim() || DEFAULT_VOICE;
    const resolvedVoice = resolveKokoroVoice(rawTtsModel, rawVoice, ttsLanguage);
    const ttsSpeed = (ctx.params.ttsSpeed as number | undefined) ?? DEFAULT_TTS_SPEED;
    const isKokoro = /kokoro/i.test(rawTtsModel);
    const playbackRate = isKokoro ? 1 : ttsSpeed;
    const waitK = (ctx.params.waitK as number | undefined) ?? 3;
    const minIntervalMs = (ctx.params.minIntervalMs as number | undefined) ?? 200;
    const silenceFlushMs = (ctx.params.silenceFlushMs as number | undefined) ?? DEFAULT_SILENCE_FLUSH_MS;
    const maxQueue = (ctx.params.maxQueue as number | undefined) ?? DEFAULT_MAX_QUEUE;
    const temperature = (ctx.params.temperature as number | undefined) ?? 0.0;
    const maxTokensCap = (ctx.params.maxTokens as number | undefined) ?? 256;
    const logprobThreshold = (ctx.params.logprobThreshold as number | undefined) ?? 0.45;
    const defaultPlayer = fileURLToPath(new URL('../../../services/play-pcm', import.meta.url));
    const player = (ctx.params.player as string | undefined) ?? defaultPlayer;

    const onCaption = ctx.bindings.__onCaption as
      | ((ev: { text: string; final: boolean; stage?: 'stt' | 'translate'; trace?: unknown }) => void)
      | undefined;
    const isAudioMuted = ctx.bindings.__isAudioMuted as (() => boolean) | undefined;
    const registerMute = ctx.bindings.__registerAudioMuteListener as
      | ((fn: (muted: boolean) => void) => (() => void) | void)
      | undefined;
    const registerReset = ctx.bindings.__registerReset as ((fn: () => void) => void) | undefined;

    let stopped = false;

    // =========================================================================
    // Estágio 3 — TTS Streaming (POST /v1/audio/speech + play-pcm)
    // =========================================================================
    let generation = 0;
    let clearGen = -1;
    let pendingTts = 0;
    let droppedTts = 0;
    const activeTtsCtrls = new Set<AbortController>();
    let activeTtsReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let activeChild: ChildProcess | null = null;
    let activeChildSr = 0;
    let activeChildExit: Promise<void> = Promise.resolve();
    let spokenWords: string[] = [];
    const recentClauses: Array<{ norm: string; words: string[]; ts: number }> = [];

    type QueueItem = { text: string; gen: number; trace?: unknown; prefetched?: Promise<Response | null> };
    const speakQueue: QueueItem[] = [];
    let speakPump: Promise<void> = Promise.resolve();

    function abortAllTtsFetches(): void {
      for (const c of activeTtsCtrls) c.abort();
      activeTtsCtrls.clear();
      if (activeTtsReader) {
        const r = activeTtsReader;
        activeTtsReader = null;
        void r.cancel().catch(() => {});
      }
    }

    function clearSpeechPipeline(): void {
      clearGen = generation;
      generation += 1;
      spokenWords = [];
      recentClauses.length = 0;
      abortAllTtsFetches();
      if (activeChild) {
        try { activeChild.kill('SIGKILL'); } catch { /* ignore */ }
        activeChild = null;
        activeChildSr = 0;
      }
      speakQueue.length = 0;
      pendingTts = 0;
    }

    const unsubMute = registerMute?.((muted: boolean) => {
      if (muted) clearSpeechPipeline();
    });

    function startTtsFetch(text: string, myGen: number): Promise<Response | null> {
      const clean = text.replace(/\s+/g, ' ').trim();
      const ctrl = new AbortController();
      activeTtsCtrls.add(ctrl);
      const onAbort = () => ctrl.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      return fetch(`${baseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...omlxAuthHeaders() },
        body: JSON.stringify({
          model: rawTtsModel,
          input: clean,
          voice: resolvedVoice,
          ...(encodedTtsLanguage ? { language: encodedTtsLanguage } : {}),
          speed: ttsSpeed,
          stream: true,
          response_format: 'wav',
        }),
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(60_000)]),
      })
        .then((res) => {
          if (!res.ok || !res.body) {
            ctx.log('error', `full.translate.omlx: /v1/audio/speech respondeu HTTP ${res.status}`);
            ctx.metrics.counter('full.translate.omlx.tts_errors', 1);
            return null;
          }
          return res;
        })
        .catch((e: unknown) => {
          const err = e as Error;
          if (err?.name !== 'AbortError' && !ctx.signal.aborted && myGen === generation) {
            ctx.log('error', `full.translate.omlx TTS falhou: ${err?.message ?? String(e)}`);
            ctx.metrics.counter('full.translate.omlx.tts_errors', 1);
          }
          return null;
        })
        .finally(() => {
          ctx.signal.removeEventListener('abort', onAbort);
          activeTtsCtrls.delete(ctrl);
        });
    }

    async function ensurePlayerProcess(sr: number): Promise<ChildProcess> {
      if (activeChild && (activeChildSr !== sr || !activeChild.stdin || activeChild.stdin.destroyed || activeChild.stdin.writableEnded || activeChild.exitCode !== null)) {
        const old = activeChild;
        const oldExit = activeChildExit;
        activeChild = null;
        activeChildSr = 0;
        try { old.stdin?.end(); } catch { /* ignore */ }
        await Promise.race([oldExit, new Promise<void>((r) => setTimeout(r, 1000))]);
      }
      if (!activeChild) {
        const p = spawn(player, ['--rate', String(sr), '--speed', String(playbackRate)], { stdio: ['pipe', 'ignore', 'ignore'] });
        activeChild = p;
        activeChildSr = sr;
        p.stdin?.on('error', () => { /* processo morto no barge-in */ });
        activeChildExit = new Promise<void>((resolve) => {
          p.on('error', () => {
            if (activeChild === p) { activeChild = null; activeChildSr = 0; }
            resolve();
          });
          p.on('close', () => {
            if (activeChild === p) { activeChild = null; activeChildSr = 0; }
            resolve();
          });
        });
      }
      return activeChild;
    }

    async function writePcmChunk(p: ChildProcess, pcm: Uint8Array): Promise<void> {
      if (pcm.byteLength === 0 || !p.stdin || p.stdin.destroyed) return;
      if (!p.stdin.write(pcm)) {
        await new Promise<void>((r) => p.stdin!.once('drain', r));
      }
    }

    async function playTtsResponse(item: QueueItem): Promise<void> {
      if (ctx.signal.aborted || item.gen !== generation || isAudioMuted?.() === true) return;
      const tTts = Date.now();
      const res = await (item.prefetched ?? startTtsFetch(item.text, item.gen));
      if (!res || !res.body) return;
      if (ctx.signal.aborted || item.gen !== generation || isAudioMuted?.() === true) return;

      ctx.log('info', `fala: "${item.text.slice(0, 120)}"`);
      const tPlay = Date.now();
      let pcmBytes = 0;
      let sr = DEFAULT_SAMPLE_RATE;
      let headerBuf = new Uint8Array(0);
      let headerParsed = false;
      let playerProc: ChildProcess | null = null;

      const reader = res.body.getReader();
      activeTtsReader = reader;
      try {
        while (true) {
          if (item.gen !== generation || ctx.signal.aborted || isAudioMuted?.() === true) {
            await reader.cancel().catch(() => {});
            if (playerProc && activeChild === playerProc) {
              activeChild = null;
              activeChildSr = 0;
              try { playerProc.kill('SIGKILL'); } catch { /* ignore */ }
            }
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          if (!headerParsed) {
            const combined = new Uint8Array(headerBuf.byteLength + value.byteLength);
            combined.set(headerBuf, 0);
            combined.set(value, headerBuf.byteLength);
            headerBuf = combined;
            if (headerBuf.byteLength < 44) continue;

            sr = parseWavHeaderSampleRate(headerBuf.subarray(0, 44), DEFAULT_SAMPLE_RATE);
            headerParsed = true;
            playerProc = await ensurePlayerProcess(sr);
            const rest = headerBuf.subarray(44);
            headerBuf = new Uint8Array(0);
            if (rest.byteLength > 0) {
              pcmBytes += rest.byteLength;
              await writePcmChunk(playerProc, rest);
            }
          } else if (playerProc) {
            pcmBytes += value.byteLength;
            await writePcmChunk(playerProc, value);
          }
        }
      } catch {
        /* stream abortado */
      } finally {
        if (activeTtsReader === reader) activeTtsReader = null;
      }

      if (item.gen === generation && pcmBytes > 0) {
        const audioMs = Math.round(((pcmBytes / (2 * sr)) * 1000) / Math.max(0.25, playbackRate));
        const elapsedMs = Date.now() - tPlay;
        const remainMs = Math.max(0, audioMs - elapsedMs - 120);
        if (remainMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, remainMs);
            const check = setInterval(() => {
              if (stopped || ctx.signal.aborted || item.gen !== generation || isAudioMuted?.() === true) {
                clearTimeout(t);
                clearInterval(check);
                resolve();
              }
            }, 50);
            setTimeout(() => clearInterval(check), remainMs + 10);
          });
        }
        ctx.metrics.timer('full.translate.omlx.tts_ttft_ms', tPlay - tTts);
        ctx.metrics.timer('full.translate.omlx.playback_ms', Date.now() - tPlay);
      }
    }

    function pumpSpeak(): void {
      speakPump = speakPump.then(async () => {
        while (!stopped) {
          const next = speakQueue.shift();
          if (!next) break;
          if (!next.prefetched && next.gen === generation && !ctx.signal.aborted && isAudioMuted?.() !== true) {
            next.prefetched = startTtsFetch(next.text, next.gen);
          }
          const ahead = speakQueue[0];
          if (isKokoro && ahead && !ahead.prefetched && ahead.gen === generation && !ctx.signal.aborted && isAudioMuted?.() !== true) {
            ahead.prefetched = startTtsFetch(ahead.text, ahead.gen);
          }
          try {
            await playTtsResponse(next);
          } catch (e: unknown) {
            ctx.log('error', `full.translate.omlx playback: ${String(e)}`);
          } finally {
            if (next.gen > clearGen) pendingTts = Math.max(0, pendingTts - 1);
          }
        }
      }).catch(() => { /* mantém cadeia viva */ });
    }

    function enqueueSpeak(text: string, trace?: unknown): void {
      if (!ttsEnabled || stopped || ctx.signal.aborted || isAudioMuted?.() === true) return;
      const clean = text.replace(/\s+/g, ' ').trim();
      if (!clean) return;
      while (pendingTts >= maxQueue && speakQueue.length > 0) {
        speakQueue.shift();
        pendingTts -= 1;
        droppedTts += 1;
        ctx.metrics.counter('full.translate.omlx.tts_dropped', 1);
        ctx.log('warn', `tts_dropped (${droppedTts}): fila cheia (maxQueue=${maxQueue})`);
      }
      if (pendingTts >= maxQueue) {
        droppedTts += 1;
        ctx.metrics.counter('full.translate.omlx.tts_dropped', 1);
        ctx.log('warn', `tts_dropped (${droppedTts}): fila cheia (maxQueue=${maxQueue})`);
        return;
      }
      speakQueue.push({ text: clean, gen: generation, trace });
      pendingTts += 1;
      pumpSpeak();
    }

    const normWord = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

    function isDuplicateRecentClause(text: string): boolean {
      const now = Date.now();
      while (recentClauses.length > 0 && (now - recentClauses[0].ts > 60_000 || recentClauses.length > 40)) {
        recentClauses.shift();
      }
      const words = text.trim().split(/\s+/).map(normWord).filter(Boolean);
      if (words.length === 0) return true;
      const norm = words.join(' ');
      for (const prev of recentClauses) {
        if (prev.norm === norm) return true;
        if (words.length >= 3 && prev.words.length >= 3) {
          if (prev.norm.includes(norm) || norm.includes(prev.norm)) {
            const minLen = Math.min(words.length, prev.words.length);
            const maxLen = Math.max(words.length, prev.words.length);
            if (minLen / maxLen >= 0.5) return true;
          }
          let j = 0;
          let matched = 0;
          for (const w of words) {
            const idx = prev.words.indexOf(w, j);
            if (idx >= 0) {
              matched += 1;
              j = idx + 1;
            }
          }
          if (matched / Math.max(words.length, prev.words.length) >= 0.5) return true;
        }
      }
      return false;
    }

    function recordAndSpeak(text: string, trace?: unknown): void {
      if (!ttsEnabled) return;
      const clean = text.trim();
      if (!clean) return;
      const sentences = clean.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [clean];
      for (const rawSent of sentences) {
        const sent = rawSent.trim();
        if (!sent || isDuplicateRecentClause(sent)) continue;
        const words = sent.split(/\s+/).map(normWord).filter(Boolean);
        recentClauses.push({ norm: words.join(' '), words, ts: Date.now() });
        enqueueSpeak(sent, trace);
      }
    }

    function alignNewWords(incomingText: string, isFinal = false): string[] {
      const words = incomingText.trim() ? incomingText.trim().split(/\s+/) : [];
      if (words.length === 0) return [];
      if (spokenWords.length === 0) return words;

      let lcp = 0;
      const limit = Math.min(spokenWords.length, words.length);
      while (lcp < limit && normWord(spokenWords[lcp]) === normWord(words[lcp])) {
        lcp += 1;
      }
      if (lcp > 0) return words.slice(lcp);

      const tailLen = Math.min(3, spokenWords.length);
      const tail = spokenWords.slice(-tailLen).map(normWord);
      for (let i = words.length - tailLen; i >= 0; i -= 1) {
        let match = true;
        for (let j = 0; j < tailLen; j += 1) {
          if (normWord(words[i + j]) !== tail[j]) { match = false; break; }
        }
        if (match) return words.slice(i + tailLen);
      }

      if (isFinal) {
        if (spokenWords.length >= 3) {
          const tail2 = spokenWords.slice(-2).map(normWord);
          for (let i = words.length - 2; i >= 0; i -= 1) {
            if (normWord(words[i]) === tail2[0] && normWord(words[i + 1]) === tail2[1]) {
              return words.slice(i + 2);
            }
          }
        }
        return words.slice(spokenWords.length);
      }

      spokenWords = [];
      return words;
    }

    function drainCommittedClause(unspokenWords: string[]): string[] | null {
      const joined = unspokenWords.join(' ');
      const re = /[,;:.!?]+(?:\s+|$)/g;
      let cut = -1;
      let match: RegExpExecArray | null;
      while ((match = re.exec(joined)) !== null) {
        const prefix = joined.slice(0, match.index + match[0].length).trim();
        if (prefix.split(/\s+/).filter(Boolean).length >= 3) cut = match.index + match[0].length;
      }
      if (cut > 0) return joined.slice(0, cut).trim().split(/\s+/).filter(Boolean);
      if (unspokenWords.length >= 8) return unspokenWords;
      return null;
    }

    function feedSpeechCommitted(committed: string, trace?: unknown): void {
      if (!ttsEnabled || !committed) return;
      const newWords = alignNewWords(committed, false);
      const clauseWords = drainCommittedClause(newWords);
      if (clauseWords && clauseWords.length > 0) {
        spokenWords = [...spokenWords, ...clauseWords];
        recordAndSpeak(clauseWords.join(' '), trace);
      }
    }

    function feedSpeechFinal(finalText: string, trace?: unknown): void {
      if (!ttsEnabled || !finalText) {
        spokenWords = [];
        return;
      }
      const tailWords = alignNewWords(finalText, true);
      if (tailWords.length > 0) {
        recordAndSpeak(tailWords.join(' '), trace);
      }
      spokenWords = [];
    }

    // =========================================================================
    // Estágio 2 — Tradução (POST /v1/chat/completions stream: true)
    // =========================================================================
    const adapter = resolveTranslateAdapter(translateModel);
    const history: Array<{ src: string; tgt: string }> = [];
    const staticSystem =
      `You are a real-time translator. Translate the user's text into ${targetLanguage}. ` +
      'Output ONLY the translation in plain text. Preserve names, numbers, and technical terms. Never add explanations, quotes, or prefixes.';

    function pushHistory(src: string, tgt: string): void {
      if (!src || !tgt) return;
      history.push({ src, tgt });
      while (history.length > 5) history.shift();
    }

    function effectiveSourceLang(text: string): string {
      return rawSourceLang || detectSourceLanguage(text);
    }

    function buildUserPrompt(text: string, srcLang: string): string {
      if (adapter === 'hymt') {
        if (srcLang.toLowerCase() === 'chinese' || targetLanguage.toLowerCase() === 'chinese') {
          return `将以下文本翻译为${targetLanguage}，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`;
        }
        return `Translate the following text into ${targetLanguage}. Note that you should only output the translated result without any additional explanation:\n\n${text}`;
      }
      return `Translate from ${srcLang} to ${targetLanguage}:\n${text}`;
    }

    function buildMessages(userText: string): Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }> {
      const srcLang = effectiveSourceLang(userText);
      if (adapter === 'translategemma') {
        const tgtCode = toIsoLangCode(targetLanguage);
        const msgs: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
        for (const h of history) {
          msgs.push({
            role: 'user',
            content: [{ type: 'text', source_lang_code: toIsoLangCode(effectiveSourceLang(h.src)), target_lang_code: tgtCode, text: h.src }],
          });
          msgs.push({ role: 'assistant', content: h.tgt });
        }
        msgs.push({
          role: 'user',
          content: [{ type: 'text', source_lang_code: toIsoLangCode(srcLang), target_lang_code: tgtCode, text: userText }],
        });
        return msgs;
      }
      if (adapter === 'hymt') {
        return [{ role: 'user', content: buildUserPrompt(userText, srcLang) }];
      }
      const msgs: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
        { role: 'system', content: staticSystem },
      ];
      for (const h of history) {
        msgs.push({ role: 'user', content: buildUserPrompt(h.src, effectiveSourceLang(h.src)) });
        msgs.push({ role: 'assistant', content: h.tgt });
      }
      msgs.push({ role: 'user', content: buildUserPrompt(userText, srcLang) });
      return msgs;
    }

    let prevTranslation = '';
    let prevCommitted = '';
    let lastCompletedSrc = '';
    let lastCompletedTgt = '';
    let committedSourceOffset = 0;
    let inFlightCtrl: AbortController | null = null;
    let inFlightSrc = '';
    let inFlightPromise: Promise<void> | null = null;
    let inFlightInterrupted = false;
    let pendingPartial: { text: string; meta?: Record<string, unknown> } | null = null;
    let streamPumpRunning = false;
    let lastPartialCallAt = 0;

    function resetTurnState(resetOffset = true): void {
      prevTranslation = '';
      prevCommitted = '';
      lastCompletedSrc = '';
      lastCompletedTgt = '';
      pendingPartial = null;
      if (resetOffset) committedSourceOffset = 0;
    }

    function sleepAbortable(ms: number): Promise<void> {
      return new Promise((resolve) => {
        if (ctx.signal.aborted) { resolve(); return; }
        const done = () => { clearTimeout(t); ctx.signal.removeEventListener('abort', done); resolve(); };
        const t = setTimeout(done, ms);
        ctx.signal.addEventListener('abort', done, { once: true });
      });
    }

    function extractLongClause(slice: string): { done: string; rest: string; consumed: number } | null {
      const wordMatches = [...slice.matchAll(/\S+/g)];
      if (wordMatches.length < 28) return null;
      let best: { done: string; rest: string; consumed: number } | null = null;
      for (const m of slice.matchAll(/[,;:]\s+/g)) {
        const idx = m.index ?? 0;
        const done = slice.slice(0, idx + 1).trim();
        const consumed = idx + m[0].length;
        const rest = slice.slice(consumed).trimStart();
        if (countWords(done) >= 10 && rest.length > 0) best = { done, rest, consumed };
      }
      if (best) return best;
      const w19 = wordMatches[19];
      const w20 = wordMatches[20];
      const done = slice.slice(0, (w19.index ?? 0) + w19[0].length).trim();
      const consumed = w20.index ?? done.length;
      const rest = slice.slice(consumed);
      if (!done || !rest) return null;
      return { done, rest, consumed };
    }

    function extractCompletedSentence(slice: string): { done: string; rest: string; consumed: number } | null {
      const m = slice.match(/^(.+?[.!?]+)\s+(.+)$/s);
      if (!m) return null;
      const done = m[1].trim();
      const rest = m[2].trimStart();
      if (!done || !rest) return null;
      const consumed = slice.length - m[2].length;
      return { done, rest, consumed };
    }

    async function callOmlxTranslateStream(
      userText: string,
      withLogprobs: boolean,
      onToken: (acc: string, t0: number, tLlmTtftMs: number | undefined) => void,
      signal: AbortSignal,
      maxTokensOverride?: number,
    ): Promise<{ text: string; tokenProbs: TokenProb[]; t0: number; tLlmTtftMs?: number; aborted: boolean }> {
      const body: Record<string, unknown> = {
        model: translateModel,
        messages: buildMessages(userText),
        temperature,
        max_tokens: maxTokensOverride ?? dynamicMaxTokens(userText, maxTokensCap),
        ...(userText.includes('\n\n') ? {} : { stop: ['\n\n'] }),
        stream: true,
        ...(adapter === 'default' ? { no_repeat_ngram_size: 3 } : {}),
        chat_template_kwargs: { enable_thinking: false },
      };
      if (adapter === 'hymt') {
        if (temperature !== 0) {
          body.top_p = 0.6;
          body.top_k = 20;
        }
        body.repetition_penalty = 1.05;
      }
      if (withLogprobs) {
        body.logprobs = true;
        body.top_logprobs = 1;
      }

      const timeoutCtrl = new AbortController();
      const onParentAbort = () => timeoutCtrl.abort();
      signal.addEventListener('abort', onParentAbort, { once: true });
      const timer = setTimeout(() => timeoutCtrl.abort(), 60_000);

      let acc = '';
      const tokenProbs: TokenProb[] = [];
      const tStart = Date.now();
      let t0 = 0;
      let tLlmTtftMs: number | undefined;
      let ttftLogged = false;
      let aborted = false;

      try {
        await postSse(`${baseUrl}/v1/chat/completions`, body, {
          onData(json) {
            if (timeoutCtrl.signal.aborted) return;
            const choice = (json as {
              choices?: Array<{
                delta?: { content?: unknown };
                logprobs?: { content?: Array<{ token?: string; logprob?: number }> };
              }>;
            })?.choices?.[0];
            const lpList = choice?.logprobs?.content;
            if (Array.isArray(lpList)) {
              for (const item of lpList) {
                if (typeof item?.token === 'string' && typeof item?.logprob === 'number') {
                  tokenProbs.push({ token: item.token, prob: Math.exp(item.logprob) });
                }
              }
            }
            const content = choice?.delta?.content;
            if (typeof content !== 'string' || content.length === 0) return;
            if (!ttftLogged) {
              const now = Date.now();
              tLlmTtftMs = now;
              t0 = now - tStart;
              ctx.metrics.timer('full.translate.omlx.llm_ttft_ms', t0);
              ttftLogged = true;
            }
            acc += content;
            const sanitized = sanitizeTranslation(acc);
            if (sanitized) onToken(sanitized, t0, tLlmTtftMs);
          },
          onDone() {
            ctx.metrics.timer('full.translate.omlx.llm_total_ms', Date.now() - tStart);
          },
        }, timeoutCtrl.signal);
      } catch (e: unknown) {
        const err = e as Error;
        if (inFlightInterrupted || err?.name === 'AbortError' || signal.aborted) {
          aborted = true;
        } else {
          ctx.log('error', `full.translate.omlx tradução falhou: ${err?.message ?? String(e)}`);
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onParentAbort);
      }

      const cleaned = stripNgramLoop(sanitizeTranslation(acc));
      return { text: cleaned, tokenProbs, t0, tLlmTtftMs, aborted };
    }

    async function emitFinalTranslation(
      srcText: string,
      translated: string,
      meta: Record<string, unknown> | undefined,
      t0: number,
      tLlmTtftMs?: number,
    ): Promise<void> {
      const tLlmFinalMs = Date.now();
      const outMeta = {
        ...meta,
        ...inheritTrace({ meta }, { tLlmTtftMs: tLlmTtftMs ?? tLlmFinalMs, tLlmFinalMs }),
        ttftMs: t0,
        targetLanguage,
      };
      await ctx.emit('out_stream', { text: translated, committed: translated, draft: '', final: true }, { meta: outMeta });
      await ctx.emit('out_txt', translated, { meta: outMeta });
      if (translated) {
        try { onCaption?.({ text: translated, final: true, stage: 'translate', trace: outMeta.trace }); } catch { /* noop */ }
        feedSpeechFinal(translated, outMeta.trace);
      }
      pushHistory(srcText, translated);
    }

    async function runStreamPartial(userText: string, meta?: Record<string, unknown>): Promise<void> {
      const ctrl = new AbortController();
      inFlightCtrl = ctrl;
      inFlightSrc = userText;
      inFlightInterrupted = false;
      const onRunAbort = () => ctrl.abort();
      ctx.signal.addEventListener('abort', onRunAbort, { once: true });

      let lastEmittedTokenText = '';
      try {
        const res = await callOmlxTranslateStream(
          userText,
          true,
          (acc, t0, tLlmTtftMs) => {
            if (ctrl.signal.aborted || inFlightInterrupted) return;
            const clean = sanitizeTranslation(acc);
            if (!clean || clean === lastEmittedTokenText) return;
            lastEmittedTokenText = clean;
            const tokenDraft = prevCommitted.length > 0 && clean.toLowerCase().startsWith(prevCommitted.toLowerCase())
              ? clean.slice(prevCommitted.length).trimStart()
              : (prevCommitted ? '' : clean);
            const tokenMeta = {
              ...meta,
              ...inheritTrace({ meta }, { tLlmTtftMs }),
              ttftMs: t0,
              targetLanguage,
            };
            void ctx.emit(
              'out_stream',
              { text: clean, committed: prevCommitted, draft: tokenDraft, final: false },
              { meta: tokenMeta },
            );
            try { onCaption?.({ text: clean, final: false, stage: 'translate', trace: tokenMeta.trace }); } catch { /* noop */ }
          },
          ctrl.signal,
          Math.min(160, dynamicMaxTokens(userText, maxTokensCap)),
        );
        if (res.aborted || inFlightInterrupted || !res.text) return;

        const { committed, draft } = computeAgreement(
          prevTranslation,
          res.text,
          prevCommitted,
          res.tokenProbs,
          logprobThreshold,
        );
        prevTranslation = res.text;
        prevCommitted = committed;
        lastCompletedSrc = userText;
        lastCompletedTgt = res.text;

        const display = committed && draft ? `${committed} ${draft}` : (committed || draft);
        if (!display) return;
        const outMeta = {
          ...meta,
          ...inheritTrace({ meta }, { tLlmTtftMs: res.tLlmTtftMs }),
          ttftMs: res.t0,
          targetLanguage,
        };
        await ctx.emit('out_stream', { text: display, committed, draft, final: false }, { meta: outMeta });
        try { onCaption?.({ text: display, final: false, stage: 'translate', trace: outMeta.trace }); } catch { /* noop */ }
        if (committed) feedSpeechCommitted(committed, outMeta.trace);
      } finally {
        ctx.signal.removeEventListener('abort', onRunAbort);
        if (inFlightCtrl === ctrl) {
          inFlightCtrl = null;
          inFlightSrc = '';
        }
      }
    }

    async function flushFinalSegment(segment: string, meta?: Record<string, unknown>): Promise<void> {
      if (!segment) return;
      if (lastCompletedSrc === segment && lastCompletedTgt) {
        const reused = lastCompletedTgt;
        resetTurnState(false);
        await emitFinalTranslation(segment, reused, meta, 0);
        return;
      }
      resetTurnState(false);
      const ctrl = new AbortController();
      inFlightCtrl = ctrl;
      inFlightInterrupted = false;
      const onRunAbort = () => ctrl.abort();
      ctx.signal.addEventListener('abort', onRunAbort, { once: true });
      let lastTokenText = '';
      try {
        const res = await callOmlxTranslateStream(
          segment,
          false,
          (acc, t0, tLlmTtftMs) => {
            if (ctrl.signal.aborted || inFlightInterrupted) return;
            const clean = sanitizeTranslation(acc);
            if (!clean || clean === lastTokenText) return;
            lastTokenText = clean;
            const tokenMeta = {
              ...meta,
              ...inheritTrace({ meta }, { tLlmTtftMs }),
              ttftMs: t0,
              targetLanguage,
            };
            void ctx.emit('out_stream', { text: clean, committed: '', draft: clean, final: false }, { meta: tokenMeta });
            try { onCaption?.({ text: clean, final: false, stage: 'translate', trace: tokenMeta.trace }); } catch { /* noop */ }
          },
          ctrl.signal,
        );
        if (!res.aborted && !inFlightInterrupted && res.text) {
          await emitFinalTranslation(segment, res.text, meta, res.t0, res.tLlmTtftMs);
        }
      } finally {
        ctx.signal.removeEventListener('abort', onRunAbort);
        if (inFlightCtrl === ctrl) inFlightCtrl = null;
      }
    }

    async function pumpStream(): Promise<void> {
      if (streamPumpRunning) return;
      streamPumpRunning = true;
      try {
        while (pendingPartial && !ctx.signal.aborted && !stopped) {
          if (minIntervalMs > 0 && lastPartialCallAt !== 0) {
            const wait = minIntervalMs - (Date.now() - lastPartialCallAt);
            if (wait > 0) {
              await sleepAbortable(wait);
              if (!pendingPartial || ctx.signal.aborted || stopped) break;
            }
          }
          const next = pendingPartial;
          pendingPartial = null;
          if (committedSourceOffset > next.text.length) committedSourceOffset = 0;
          let activeSlice = next.text.slice(committedSourceOffset).trimStart();
          while (true) {
            const split = extractCompletedSentence(activeSlice) ?? extractLongClause(activeSlice);
            if (!split) break;
            committedSourceOffset += (next.text.slice(committedSourceOffset).length - activeSlice.length) + split.consumed;
            await flushFinalSegment(split.done, next.meta);
            activeSlice = next.text.slice(committedSourceOffset).trimStart();
          }
          if (activeSlice && (countWords(activeSlice) >= waitK || /[.!?,;:]$/.test(activeSlice))) {
            lastPartialCallAt = Date.now();
            const p = runStreamPartial(activeSlice, next.meta);
            inFlightPromise = p;
            try {
              await p;
            } finally {
              if (inFlightPromise === p) inFlightPromise = null;
            }
          }
        }
      } finally {
        streamPumpRunning = false;
      }
    }

    async function finalizeSttSegment(fullText: string, meta?: Record<string, unknown>): Promise<void> {
      const clean = fullText.trim();
      pendingPartial = null;
      // Estágio 1 (STT) tem saída de TEXTO própria: publica a transcrição de origem
      // como card 'STT', separado do card 'Translate' e do card de áudio 'TTS'.
      if (clean) {
        try { onCaption?.({ text: clean, final: true, stage: 'stt', trace: (meta as { trace?: unknown } | undefined)?.trace }); } catch { /* noop */ }
      }
      if (committedSourceOffset > clean.length) committedSourceOffset = 0;
      const tailText = clean.slice(committedSourceOffset).trimStart();

      if (inFlightCtrl && inFlightSrc === tailText && inFlightPromise) {
        try { await inFlightPromise; } catch { /* noop */ }
      } else if (inFlightCtrl) {
        inFlightInterrupted = false;
        inFlightCtrl.abort();
        inFlightCtrl = null;
        inFlightSrc = '';
        inFlightPromise = null;
      }

      if (tailText) {
        if (lastCompletedSrc === tailText && lastCompletedTgt) {
          const reused = lastCompletedTgt;
          resetTurnState(false);
          await emitFinalTranslation(tailText, reused, meta, 0);
        } else {
          await flushFinalSegment(tailText, meta);
        }
      }
      resetTurnState(true);
    }

    // =========================================================================
    // Estágio 1 — STT Realtime (WS /v1/audio/transcriptions/realtime)
    // =========================================================================
    let ws: WebSocket | null = null;
    let wsReady = false;
    let wsConnecting = false;
    let sttAcc = '';
    let silenceTimer: ReturnType<typeof setTimeout> | null = null;
    const preReadyQueue: Array<{ pcm: Uint8Array; ts: number }> = [];
    let preReadyBytes = 0;
    let sttFinalChain: Promise<void> = Promise.resolve();

    function clearSilenceTimer(): void {
      if (silenceTimer) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }
    }

    function prunePreReadyQueue(): void {
      const now = Date.now();
      while (preReadyQueue.length > 0 && (now - preReadyQueue[0].ts > PRE_READY_MAX_MS || preReadyBytes > PRE_READY_MAX_BYTES)) {
        const dropped = preReadyQueue.shift()!;
        preReadyBytes -= dropped.pcm.byteLength;
      }
    }

    function closeCurrentSttSegment(overrideText?: string): void {
      clearSilenceTimer();
      const seg = (overrideText ?? sttAcc).trim();
      sttAcc = '';
      if (!seg) return;
      sttFinalChain = sttFinalChain.then(() => finalizeSttSegment(seg)).catch(() => {});
    }

    function scheduleSilenceFlush(): void {
      clearSilenceTimer();
      silenceTimer = setTimeout(() => {
        silenceTimer = null;
        if (!stopped && !ctx.signal.aborted && sttAcc.trim()) {
          closeCurrentSttSegment();
        }
      }, silenceFlushMs);
    }

    function feedSttDelta(delta: string): void {
      if (!delta) return;
      sttAcc += delta;
      scheduleSilenceFlush();
      const trimmed = sttAcc.trim();
      if (!trimmed) return;
      if (committedSourceOffset > trimmed.length) committedSourceOffset = 0;
      const activeSlice = trimmed.slice(committedSourceOffset).trimStart();
      if (countWords(activeSlice) < waitK && !/[.!?,;:]$/.test(activeSlice)) return;
      pendingPartial = { text: trimmed };
      if (inFlightCtrl && inFlightSrc && !activeSlice.toLowerCase().startsWith(inFlightSrc.toLowerCase())) {
        prevTranslation = '';
        prevCommitted = '';
        inFlightCtrl.abort();
      }
      void pumpStream();
    }

    function ensureWsConnected(): void {
      if (ws || wsConnecting || stopped || ctx.signal.aborted) return;
      wsConnecting = true;
      const wsUrl = toWsRealtimeUrl(baseUrl);
      const sock = new WebSocket(wsUrl);
      sock.binaryType = 'arraybuffer';
      ws = sock;

      sock.addEventListener('open', () => {
        wsConnecting = false;
        const apiKey = process.env.FALADOR_OMLX_API_KEY?.trim() || '';
        const startMsg: Record<string, unknown> = {
          type: 'start',
          model: sttModel,
          api_key: apiKey,
        };
        if (rawSourceLang) startMsg.language = toIsoLangCode(rawSourceLang);
        sock.send(JSON.stringify(startMsg));
      });

      sock.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          wsReady = true;
          prunePreReadyQueue();
          while (preReadyQueue.length > 0 && sock.readyState === WebSocket.OPEN) {
            const item = preReadyQueue.shift()!;
            preReadyBytes -= item.pcm.byteLength;
            sock.send(item.pcm);
          }
          return;
        }
        if (msg.type === 'transcript.delta') {
          const delta = typeof msg.delta === 'string' ? msg.delta : '';
          feedSttDelta(delta);
          return;
        }
        if (msg.type === 'transcript.done') {
          const doneText = typeof msg.text === 'string' && msg.text.trim() ? msg.text : sttAcc;
          closeCurrentSttSegment(doneText);
          return;
        }
        if (msg.type === 'error') {
          const errMsg = typeof msg.message === 'string' ? msg.message : JSON.stringify(msg);
          ctx.log('error', `full.translate.omlx STT erro: ${errMsg}`);
          ctx.metrics.counter('full.translate.omlx.stt_errors', 1);
        }
      });

      sock.addEventListener('error', () => {
        wsConnecting = false;
        wsReady = false;
        ctx.log('error', 'full.translate.omlx: erro na conexão WebSocket STT');
      });

      sock.addEventListener('close', () => {
        wsConnecting = false;
        wsReady = false;
        if (ws === sock) ws = null;
      });
    }

    registerReset?.(() => {
      history.length = 0;
      sttAcc = '';
      clearSilenceTimer();
      resetTurnState();
      clearSpeechPipeline();
    });

    return {
      async start() {
        if (ttsEnabled && !encodedTtsLanguage) {
          ctx.log(
            'warn',
            `full.translate.omlx: ${rawTtsModel} não aceita o idioma de fala "${ttsLanguage}"; ` +
              'o campo language foi omitido (servidor usa o default do modelo)',
          );
          ctx.metrics.counter('full.translate.omlx.tts_language_unsupported', 1);
        }
        if (ttsEnabled && player === defaultPlayer) {
          const swiftPath = `${defaultPlayer}.swift`;
          if (!existsSync(defaultPlayer) || (existsSync(swiftPath) && statSync(swiftPath).mtimeMs > statSync(defaultPlayer).mtimeMs)) {
            ctx.log('info', 'compilando play-pcm.swift…');
            await promisify(execFile)('swiftc', ['-O', swiftPath, '-o', defaultPlayer]);
          }
        }
      },
      async onInput(port, msg) {
        if (stopped || ctx.signal.aborted || msg.control) return;

        if (port === 'in_txt') {
          const pl = payloadText(msg.payload);
          if (!pl) return;
          const userText = pl.text.trim();
          if (!userText) return;
          await flushFinalSegment(userText, msg.meta);
          resetTurnState(true);
          return;
        }

        if (port === 'in_wav') {
          const pcm = extractPcm16(msg.payload);
          if (!pcm || pcm.byteLength === 0) return;
          ensureWsConnected();
          if (ws && wsReady && ws.readyState === WebSocket.OPEN) {
            ws.send(pcm);
          } else {
            preReadyQueue.push({ pcm, ts: Date.now() });
            preReadyBytes += pcm.byteLength;
            prunePreReadyQueue();
          }
        }
      },
      async stop() {
        stopped = true;
        clearSilenceTimer();
        if (sttAcc.trim()) {
          closeCurrentSttSegment();
        }
        await sttFinalChain.catch(() => {});

        if (ws) {
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'stop' }));
            }
            ws.close();
          } catch { /* ignore */ }
          ws = null;
          wsReady = false;
        }

        pendingPartial = null;
        inFlightCtrl?.abort();
        inFlightCtrl = null;
        inFlightSrc = '';
        inFlightPromise = null;
        resetTurnState();

        if (typeof unsubMute === 'function') {
          try { unsubMute(); } catch { /* ignore */ }
        }
        speakQueue.length = 0;
        pendingTts = 0;
        await speakPump.catch(() => {});
        abortAllTtsFetches();
        if (activeChild) {
          const p = activeChild;
          const exitP = activeChildExit;
          activeChild = null;
          activeChildSr = 0;
          try { p.stdin?.end(); } catch { /* ignore */ }
          await Promise.race([
            exitP,
            new Promise<void>((r) => setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 2000)),
          ]);
        }
      },
      onControl(c: ControlMsg) {
        if (c.kind === 'interrupt' || c.kind === 'cancel') {
          clearSilenceTimer();
          sttAcc = '';
          pendingPartial = null;
          if (inFlightCtrl) {
            inFlightInterrupted = true;
            inFlightCtrl.abort();
            inFlightCtrl = null;
          }
          inFlightSrc = '';
          inFlightPromise = null;
          resetTurnState();
          clearSpeechPipeline();
          ctx.metrics.counter('full.translate.omlx.interrupted', 1);
        }
      },
    };
  },
};
