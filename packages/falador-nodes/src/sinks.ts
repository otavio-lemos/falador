// falador-nodes — sinks: Fala em streaming (out.speech) e reprodução de áudio (afplay).
import type { ChildProcess } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ControlMsg, NodeCtx, NodeRuntime, NodeTypeDef } from '../../falador-graph/src/index.ts';
import { payloadText } from './sse.ts';
import { ttsSts as _ttsSts } from './tts-sts.ts';
import type { AudioChunkPayload } from './tts-sts.ts';

// ---- out.speech (Fala: síntese + playback em streaming, sem escrever legenda) ----

export const outSpeech: NodeTypeDef = {
  type: 'out.speech',
  sink: true,
  paramNames: [
    'model',
    'voice',
    'targetLanguage',
    'playbackRate',
    'ttsSpeed',
    'ttsUrl',
    'sampleRateHz',
    'timeoutMs',
    'maxTextChars',
    'player',
    'maxQueue',
    'maxClauseSec',
    'speakMinTailWords',
    'holdTailMaxMs',
  ],
  bindingNames: ['__onCaption', '__isAudioMuted', '__registerAudioMuteListener'],
  inputs: [
    { name: 'in_stream', type: 'tokens_parcial', required: false, multi: true },
    { name: 'in_txt', type: 'phrase', required: false, multi: true },
  ],
  outputs: [],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    for (const k of ['model', 'voice', 'ttsUrl', 'player'] as const) {
      if (p[k] !== undefined && typeof p[k] !== 'string') {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser string` });
      }
    }
    for (const k of ['sampleRateHz', 'timeoutMs', 'maxTextChars', 'playbackRate', 'ttsSpeed'] as const) {
      if (p[k] !== undefined && (typeof p[k] !== 'number' || Number.isNaN(p[k]) || p[k] <= 0)) {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser número > 0` });
      }
    }
    if (p.maxClauseSec !== undefined && (typeof p.maxClauseSec !== 'number' || Number.isNaN(p.maxClauseSec) || p.maxClauseSec <= 0)) {
      errs.push({ path: 'params.maxClauseSec', code: 'INVALID_PARAM', message: 'maxClauseSec deve ser número > 0' });
    }
    if (p.speakMinTailWords !== undefined && (typeof p.speakMinTailWords !== 'number' || p.speakMinTailWords < 1)) {
      errs.push({ path: 'params.speakMinTailWords', code: 'INVALID_PARAM', message: 'speakMinTailWords deve ser número >= 1' });
    }
    if (p.holdTailMaxMs !== undefined && (typeof p.holdTailMaxMs !== 'number' || p.holdTailMaxMs <= 0)) {
      errs.push({ path: 'params.holdTailMaxMs', code: 'INVALID_PARAM', message: 'holdTailMaxMs deve ser número > 0' });
    }
    if (p.maxQueue !== undefined && (typeof p.maxQueue !== 'number' || p.maxQueue < 1)) {
      errs.push({ path: 'params.maxQueue', code: 'INVALID_PARAM', message: 'maxQueue deve ser número >= 1' });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    const rawModel = typeof ctx.params.model === 'string' ? ctx.params.model.trim() : undefined;
    const isKokoro = Boolean(rawModel && /kokoro/i.test(rawModel));
    const isOmni = Boolean(rawModel && /lfm.*omni/i.test(rawModel));
    const isLfmAudio = Boolean(rawModel && /lfm.*audio/i.test(rawModel));
    const rawParamUrl = typeof ctx.params.ttsUrl === 'string' ? ctx.params.ttsUrl.trim() : '';
    const isDefaultSidecarUrl =
      rawParamUrl === '' ||
      rawParamUrl === 'http://127.0.0.1:8091' ||
      rawParamUrl === 'http://127.0.0.1:8092';
    const resolvedTtsUrl = isDefaultSidecarUrl
      ? (isOmni ? 'http://127.0.0.1:8092' : isLfmAudio ? 'http://127.0.0.1:8091' : (rawParamUrl || 'http://127.0.0.1:8091'))
      : rawParamUrl;
    const ttsUrl = resolvedTtsUrl.replace(/\/+$/, '');
    const voice = (ctx.params.voice as string | undefined) ?? 'female';
    const defaultLang = typeof ctx.params.targetLanguage === 'string' && ctx.params.targetLanguage.trim()
      ? ctx.params.targetLanguage.trim()
      : '';
    const sampleRateHz = (ctx.params.sampleRateHz as number | undefined) ?? 24000;
    const timeoutMs = (ctx.params.timeoutMs as number | undefined) ?? 60_000;
    const maxTextChars = (ctx.params.maxTextChars as number | undefined) ?? 1400;
    const defaultPlayer = fileURLToPath(new URL('../../../services/play-pcm', import.meta.url));
    const player = (ctx.params.player as string | undefined) ?? defaultPlayer;
    const rawTtsSpeed = ctx.params.ttsSpeed as number | undefined;
    const rawPlaybackRate = ctx.params.playbackRate as number | undefined;
    const ttsSpeed = isKokoro
      ? (rawTtsSpeed ?? (rawPlaybackRate !== undefined && rawPlaybackRate !== 1 ? rawPlaybackRate : 1.25))
      : (rawTtsSpeed ?? 1.0);
    const playbackRate = isKokoro ? 1.0 : (rawPlaybackRate ?? 1.25);
    const maxQueue = (ctx.params.maxQueue as number | undefined) ?? 4;
    // Watchdog da fala: cláusula acima disso é abortada (áudio já recebido é cortado).
    const maxClauseSec = (ctx.params.maxClauseSec as number | undefined) ?? 20;
    // Cauda curta de fim de turno ("field.", "Because") não vira fala sozinha: fica retida
    // e entra na próxima. NÃO é timer de acúmulo — o `holdTailMaxMs` é só rede de segurança
    // para não perder a cauda se o turno seguinte não vier.
    const minTailWords = (ctx.params.speakMinTailWords as number | undefined) ?? 4;
    const holdTailMaxMs = (ctx.params.holdTailMaxMs as number | undefined) ?? 1500;
    const onCaption = ctx.bindings.__onCaption as
      | ((c: { text: string; final: boolean; trace?: unknown }) => void)
      | undefined;
    const isAudioMuted = ctx.bindings.__isAudioMuted as (() => boolean) | undefined;
    const registerMute = ctx.bindings.__registerAudioMuteListener as
      | ((fn: (muted: boolean) => void) => (() => void) | void)
      | undefined;

    let pending = 0;
    let dropped = 0;
    let stopped = false;
    let generation = 0;
    let clearGen = -1;
    // Cauda retida (fragmento curto que ainda não virou fala).
    let heldTail = '';
    let holdTimer: ReturnType<typeof setTimeout> | null = null;
    const activeCtrls = new Set<AbortController>();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    function abortAllFetches(): void {
      for (const c of activeCtrls) c.abort();
      activeCtrls.clear();
      if (activeReader) {
        const r = activeReader;
        activeReader = null;
        void r.cancel().catch(() => {});
      }
    }
    let activeChild: ChildProcess | null = null;
    let activeChildSr = 0;
    let activeChildExit: Promise<void> = Promise.resolve();
    let spokenWords: string[] = [];
    const recentClauses: Array<{ norm: string; words: string[]; ts: number }> = [];

    type QueueItem = { text: string; language: string; gen: number; trace?: unknown; prefetched?: Promise<Response | null> };
    const speakQueue: QueueItem[] = [];
    let speakPump: Promise<void> = Promise.resolve();

    const unsubMute = registerMute?.((muted: boolean) => {
      if (muted) {
        clearGen = generation;
        generation += 1;
        spokenWords = [];
        abortAllFetches();
        if (activeChild) {
          try { activeChild.kill('SIGKILL'); } catch { /* ignore */ }
          activeChild = null;
        }
        speakQueue.length = 0;
        pending = 0;
      }
    });

    function startTtsFetch(text: string, language: string, myGen: number): Promise<Response | null> {
      const clean = text.replace(/\s+/g, ' ').trim();
      const truncated = clean.length > maxTextChars ? clean.slice(0, maxTextChars) + '…' : clean;
      const ctrl = new AbortController();
      activeCtrls.add(ctrl);
      const onAbort = () => ctrl.abort();
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      return fetch(`${ttsUrl}/tts-stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: truncated,
          language,
          voice,
          sample_rate: sampleRateHz,
          speed: ttsSpeed,
          ...(rawModel && rawModel !== '-' && rawModel !== '—' ? { model: rawModel } : {}),
        }),
        signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(timeoutMs)]),
      })
        .then((res) => {
          if (!res.ok || !res.body) {
            ctx.log('error', `out.speech: /tts-stream respondeu HTTP ${res.status}`);
            ctx.metrics.counter('out.speech.tts_errors', 1);
            return null;
          }
          return res;
        })
        .catch((e: unknown) => {
          const err = e as Error;
          if (err?.name !== 'AbortError' && !ctx.signal.aborted && myGen === generation) {
            ctx.log('error', `out.speech falhou: ${err?.message ?? String(e)}`);
            ctx.metrics.counter('out.speech.tts_errors', 1);
          }
          return null;
        })
        .finally(() => {
          ctx.signal.removeEventListener('abort', onAbort);
          activeCtrls.delete(ctrl);
        });
    }

    async function playResponse(item: QueueItem): Promise<void> {
      if (ctx.signal.aborted || item.gen !== generation || isAudioMuted?.() === true) return;
      const tTts = Date.now();
      const res = await (item.prefetched ?? startTtsFetch(item.text, item.language, item.gen));
      if (!res || !res.body) return;
      if (ctx.signal.aborted || item.gen !== generation || isAudioMuted?.() === true) return;

      const sr = Number(res.headers.get('x-sample-rate')) || sampleRateHz;
      // Teto de segurança por cláusula (ver watchdog no loop de leitura).
      const maxClauseBytes = Math.round(maxClauseSec * 2 * sr);
      ctx.log('info', `fala: "${item.text}"`);

      const tPlay = Date.now();
      let bytes = 0;
      let captioned = false;
      try {
        if (activeChild && (activeChildSr !== sr || !activeChild.stdin || activeChild.stdin.destroyed || activeChild.stdin.writableEnded || activeChild.exitCode !== null)) {
          const old = activeChild;
          const oldExit = activeChildExit;
          activeChild = null;
          activeChildSr = 0;
          try { old.stdin?.end(); } catch { /* ignore */ }
          await Promise.race([oldExit, new Promise<void>((r) => setTimeout(r, 1000))]);
        }
        if (!activeChild) {
          const isPlayPcm = player === defaultPlayer || /(?:^|\/)play-pcm$/.test(player);
          const args = isPlayPcm
            ? ['--rate', String(sr), '--speed', String(playbackRate)]
            : [
                '-f', 's16le', '-ar', String(sr), '-ch_layout', 'mono',
                '-nodisp', '-autoexit', '-loglevel', 'error',
                ...(playbackRate !== 1 ? ['-af', `atempo=${playbackRate}`] : []),
                '-',
              ];
          const p = spawn(player, args, { stdio: ['pipe', 'ignore', 'ignore'] });
          activeChild = p;
          activeChildSr = sr;
          p.stdin?.on('error', () => { /* ffplay morto antes do fim do pipe (barge-in) */ });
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
        const p = activeChild;
        const reader = res.body!.getReader();
        activeReader = reader;
        try {
          while (true) {
            if (item.gen !== generation || ctx.signal.aborted || isAudioMuted?.() === true) {
              await reader.cancel().catch(() => {});
              if (activeChild === p) {
                activeChild = null;
                activeChildSr = 0;
                try { p.kill('SIGKILL'); } catch { /* ignore */ }
              }
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0 && p.stdin && !p.stdin.destroyed) {
              bytes += value.byteLength;
              // Watchdog: uma cláusula sem pontuação final pode não emitir EOS e gerar minutos de
              // áudio (medido: 154 s/7223 KB numa frase de 9 palavras). Sem este corte o item
              // segura a fila inteira e toda fala seguinte é descartada.
              if (bytes > maxClauseBytes) {
                ctx.metrics.counter('out.speech.clause_aborted', 1);
                ctx.log('warn', `out.speech: cláusula longa demais (${(bytes / (2 * sr)).toFixed(1)}s de áudio), abortada para não travar a fila`);
                await reader.cancel().catch(() => { /* ignore */ });
                if (activeChild === p) {
                  activeChild = null;
                  activeChildSr = 0;
                  try { p.kill('SIGKILL'); } catch { /* ignore */ }
                }
                bytes = 0;
                break;
              }
              if (!captioned && item.gen === generation && !ctx.signal.aborted) {
                captioned = true;
                try { onCaption?.({ text: item.text, final: true, trace: item.trace }); } catch { /* noop */ }
              }
              if (!p.stdin.write(value)) {
                await new Promise<void>((r) => p.stdin!.once('drain', r));
              }
            }
          }
        } catch { /* stream abortado */ }
        finally {
          if (activeReader === reader) activeReader = null;
        }

        if (item.gen === generation && bytes > 0) {
          const audioMs = Math.round((bytes / (2 * sr * playbackRate)) * 1000);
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
          ctx.metrics.timer('out.speech.ttft.ms', tPlay - tTts);
          ctx.metrics.timer('out.speech.playback.ms', Date.now() - tPlay);
          ctx.log(
            'info',
            `playback ok (${((Date.now() - tPlay) / 1000).toFixed(1)}s, ${(bytes / 1024).toFixed(0)} KB)`,
          );
        }
      } catch (e: unknown) {
        if (item.gen === generation && !ctx.signal.aborted) {
          ctx.log('error', `out.speech.playback: ${String(e)}`);
        }
      }
    }

    function pumpSpeak(): void {
      speakPump = speakPump.then(async () => {
        while (!stopped) {
          const next = speakQueue.shift();
          if (!next) break;
          if (!next.prefetched && next.gen === generation && !ctx.signal.aborted && isAudioMuted?.() !== true) {
            next.prefetched = startTtsFetch(next.text, next.language, next.gen);
          }
          const ahead = speakQueue[0];
          if (ahead && !ahead.prefetched && ahead.gen === generation && !ctx.signal.aborted && isAudioMuted?.() !== true) {
            ahead.prefetched = startTtsFetch(ahead.text, ahead.language, ahead.gen);
          }
          try {
            await playResponse(next);
          } catch (e: unknown) {
            ctx.log('error', `out.speech.playback: ${String(e)}`);
          } finally {
            if (next.gen > clearGen) pending = Math.max(0, pending - 1);
          }
        }
      }).catch(() => { /* mantém cadeia viva */ });
    }

    function enqueueSpeak(text: string, trace?: unknown, explicitLang?: string): void {
      if (stopped || ctx.signal.aborted) return;
      const clean = text.replace(/\s+/g, ' ').trim();
      if (!clean) return;
      if (isAudioMuted?.() === true) {
        try { onCaption?.({ text: clean, final: true, trace }); } catch { /* noop */ }
        return;
      }
      const language = defaultLang || explicitLang || 'Portuguese';
      let droppedNow = 0;
      while (pending >= maxQueue && speakQueue.length > 0) {
        speakQueue.shift();
        pending -= 1;
        dropped += 1;
        droppedNow += 1;
        ctx.metrics.counter('out.speech.dropped', 1);
      }
      if (pending >= maxQueue) {
        dropped += 1;
        ctx.metrics.counter('out.speech.dropped', 1);
        ctx.log('warn', `out.speech: fila de fala cheia, mantendo a mais recente (${dropped} descartada(s))`);
        return;
      }
      speakQueue.push({ text: clean, language, gen: generation, trace });
      pending += 1;
      if (droppedNow > 0) ctx.log('warn', `out.speech: backlog antigo descartado para manter ao vivo (${dropped} total)`);
      pumpSpeak();
    }

    const normWord = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

    const countWords = (t: string) => (t.trim() ? t.trim().split(/\s+/).length : 0);

    function clearHoldTimer(): void {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    }

    function takeHeldTail(): string {
      const t = heldTail;
      heldTail = '';
      clearHoldTimer();
      return t;
    }

    function holdTail(text: string, trace?: unknown, explicitLang?: string): void {
      heldTail = heldTail ? `${heldTail} ${text}`.trim() : text.trim();
      clearHoldTimer();
      // Rede de segurança: se o turno seguinte não vier, fala a cauda depois deste tempo.
      holdTimer = setTimeout(() => {
        holdTimer = null;
        const held = takeHeldTail();
        if (held && !stopped && ctx.signal.aborted === false && isAudioMuted?.() !== true) {
          recordAndSpeak(held, trace, explicitLang);
        }
      }, holdTailMaxMs);
    }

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
          // Sobreposição ordenada de palavras (ex.: "And according to Fedor" vs "According to Fedor")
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
      if (words.length >= 3) {
        const recentWindow = recentClauses.filter((c) => now - c.ts <= 15_000).slice(-6);
        if (recentWindow.length > 0) {
          const combinedWords: string[] = [];
          for (const c of recentWindow) combinedWords.push(...c.words);
          let j = 0;
          let matched = 0;
          for (const w of words) {
            const idx = combinedWords.indexOf(w, j);
            if (idx >= 0) {
              matched += 1;
              j = idx + 1;
            }
          }
          if (matched / words.length >= 0.65) return true;
        }
      }
      return false;
    }

    function recordAndSpeak(text: string, trace?: unknown, explicitLang?: string): void {
      // Cauda retida entra na frente da próxima fala (nunca vira fala isolada).
      const pendingHold = takeHeldTail();
      const toSpeak = (pendingHold ? `${pendingHold} ${text}` : text).trim();
      if (!toSpeak) return;
      const sentences = toSpeak.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [toSpeak];
      for (const rawSent of sentences) {
        const sent = rawSent.trim();
        if (!sent || isDuplicateRecentClause(sent)) continue;
        const words = sent.split(/\s+/).map(normWord).filter(Boolean);
        recentClauses.push({ norm: words.join(' '), words, ts: Date.now() });
        enqueueSpeak(sent, trace, explicitLang);
      }
    }

    /** Fragmento de fim de turno sem pontuação e curto demais: segura para a próxima fala. */
    const isHoldableTail = (tail: string): boolean =>
      countWords(tail) < minTailWords && !/[.!?…:;]"?$/.test(tail.trim());

    function alignNewWords(incomingText: string, isFinal = false): string[] {
      const words = incomingText.trim() ? incomingText.trim().split(/\s+/) : [];
      if (words.length === 0) return [];
      if (spokenWords.length === 0) return words;

      // Longest Common Prefix (LCP) normalizado no nível de palavras.
      let lcp = 0;
      const limit = Math.min(spokenWords.length, words.length);
      while (lcp < limit && normWord(spokenWords[lcp]) === normWord(words[lcp])) {
        lcp += 1;
      }
      if (lcp > 0) {
        return words.slice(lcp);
      }

      // Se o começo foi revisado mas o fim já falado aparece como âncora no novo texto,
      // alinha após a última âncora falada para não repetir.
      const tailLen = Math.min(3, spokenWords.length);
      const tail = spokenWords.slice(-tailLen).map(normWord);
      for (let i = words.length - tailLen; i >= 0; i -= 1) {
        let match = true;
        for (let j = 0; j < tailLen; j += 1) {
          if (normWord(words[i + j]) !== tail[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          return words.slice(i + tailLen);
        }
      }

      // No final do turno ativo, nunca tratar revisão total como turno novo:
      // tenta âncora de 2 palavras ou subsequência ordenada antes do corte por contagem.
      if (isFinal) {
        if (spokenWords.length >= 3) {
          const tail2 = spokenWords.slice(-2).map(normWord);
          for (let i = words.length - 2; i >= 0; i -= 1) {
            if (normWord(words[i]) === tail2[0] && normWord(words[i + 1]) === tail2[1]) {
              return words.slice(i + 2);
            }
          }
        }
        const m = spokenWords.length;
        const n = words.length;
        const normSpoken = spokenWords.map(normWord);
        const normIncoming = words.map(normWord);
        const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
        for (let r = 1; r <= m; r += 1) {
          for (let c = 1; c <= n; c += 1) {
            if (normSpoken[r - 1] === normIncoming[c - 1]) {
              dp[r][c] = dp[r - 1][c - 1] + 1;
            } else {
              dp[r][c] = dp[r - 1][c] >= dp[r][c - 1] ? dp[r - 1][c] : dp[r][c - 1];
            }
          }
        }
        const best = dp[m][n];
        if (best / m >= 0.5) {
          for (let c = 1; c <= n; c += 1) {
            if (dp[m][c] === best) {
              return words.slice(c);
            }
          }
        }
        return words.slice(spokenWords.length);
      }

      // Turno novo sem sobreposição com o anterior: reinicia o histórico falado.
      spokenWords = [];
      return words;
    }

    function drainCommittedClause(unspokenWords: string[]): string[] | null {
      // Fala até a ÚLTIMA pontuação já estável — o Kokoro fatia em frases por dentro,
      // então mandar o trecho inteiro mantém a prosódia e evita N sínteses por frase.
      const joined = unspokenWords.join(' ');
      const re = /[,;:.!?]+(?:\s+|$)/g;
      let cut = -1;
      let match: RegExpExecArray | null;
      while ((match = re.exec(joined)) !== null) {
        const prefix = joined.slice(0, match.index + match[0].length).trim();
        if (prefix.split(/\s+/).filter(Boolean).length >= 3) cut = match.index + match[0].length;
      }
      if (cut > 0) return joined.slice(0, cut).trim().split(/\s+/).filter(Boolean);
      // Sem pontuação estável ainda: só fatia quando já acumulou texto demais para esperar.
      if (unspokenWords.length >= 8) return unspokenWords;
      return null;
    }

    function modelMatches(expected: string, loaded: string): boolean {
      const norm = (s: string) => {
        const m = s.match(/models--([^/]+)/);
        const raw = m ? m[1] : s;
        return raw.replace(/^models--/, '').replace(/--/g, '/').toLowerCase();
      };
      const a = norm(expected);
      const b = norm(loaded);
      if (a === b) return true;
      const aRepo = a.split('/').pop() ?? a;
      const bRepo = b.split('/').pop() ?? b;
      return aRepo === bRepo;
    }

    return {
      async start() {
        if (player === defaultPlayer) {
          const swiftPath = `${defaultPlayer}.swift`;
          if (!existsSync(defaultPlayer) || (existsSync(swiftPath) && statSync(swiftPath).mtimeMs > statSync(defaultPlayer).mtimeMs)) {
            ctx.log('info', 'compilando play-pcm.swift…');
            await promisify(execFile)('swiftc', ['-O', swiftPath, '-o', defaultPlayer]);
          }
        }
        if (rawModel && rawModel !== '-' && rawModel !== '—') {
          try {
            const hRes = await fetch(`${ttsUrl}/health`, { signal: AbortSignal.timeout(1500) });
            if (hRes.ok) {
              const h = (await hRes.json()) as { model?: unknown };
              if (typeof h?.model === 'string' && h.model.trim() && !modelMatches(rawModel, h.model)) {
                const msg = `out.speech: sidecar em ${ttsUrl} está com modelo '${h.model}' em vez de '${rawModel}' (sem fallback)`;
                ctx.log('error', msg);
                throw new Error(msg);
              }
            }
          } catch (e) {
            if (e instanceof Error && e.message.includes('sem fallback')) throw e;
          }
        }
      },
      async onInput(port, msg) {
        if (msg.control) return;
        const pl = payloadText(msg.payload);
        if (!pl) return;

        if (port === 'in_txt' || pl.final) {
          const metaLang = typeof (msg.meta as { targetLanguage?: unknown } | undefined)?.targetLanguage === 'string'
            ? String((msg.meta as { targetLanguage?: unknown }).targetLanguage).trim()
            : '';
          const tailWords = alignNewWords(pl.text, true);
          if (tailWords.length > 0) {
            const tailText = tailWords.join(' ');
            // Fim de turno vindo do stream: cauda curta SEM pontuação ("Because", "And
            // with our group") fica retida e entra na próxima fala — não vira fala isolada
            // de 1-3 palavras. `in_txt` (texto explícito) sempre fala.
            if (port === 'in_stream' && isHoldableTail(tailText)) {
              holdTail(tailText, msg.meta?.trace, metaLang || undefined);
            } else {
              recordAndSpeak(tailText, msg.meta?.trace, metaLang || undefined);
            }
          }
          spokenWords = [];
          return;
        }

        // Em in_stream, atualiza a legenda palavra-por-palavra imediatamente,
        // mas só sintetiza áudio para cláusulas estabilizadas em `committed`.
        const preview = pl.text.trim();
        if (port === 'in_stream' && preview) {
          try { onCaption?.({ text: preview, final: false, trace: msg.meta?.trace }); } catch { /* noop */ }
        }
        const committed = typeof (msg.payload as { committed?: unknown } | null)?.committed === 'string'
          ? String((msg.payload as { committed: string }).committed).trim()
          : '';
        if (!committed) return;
        const metaLang = typeof (msg.meta as { targetLanguage?: unknown } | undefined)?.targetLanguage === 'string'
          ? String((msg.meta as { targetLanguage?: unknown }).targetLanguage).trim()
          : '';
        const newWords = alignNewWords(committed, false);
        const clauseWords = drainCommittedClause(newWords);
        if (clauseWords && clauseWords.length > 0) {
          spokenWords = [...spokenWords, ...clauseWords];
          recordAndSpeak(clauseWords.join(' '), msg.meta?.trace, metaLang || undefined);
        }
        return;
      },
      async stop() {
        stopped = true;
        heldTail = '';
        clearHoldTimer();
        spokenWords = [];
        recentClauses.length = 0;
        if (typeof unsubMute === 'function') {
          try { unsubMute(); } catch { /* ignore */ }
        }
        speakQueue.length = 0;
        pending = 0;
        await speakPump.catch(() => {});
        abortAllFetches();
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
          clearGen = generation;
          generation += 1;
          spokenWords = [];
          recentClauses.length = 0;
          abortAllFetches();
          if (activeChild) {
            try { activeChild.kill('SIGKILL'); } catch { /* ignore */ }
            activeChild = null;
          }
          speakQueue.length = 0;
          pending = 0;
          heldTail = '';
          clearHoldTimer();
          ctx.metrics.counter('out.speech.interrupted', 1);
        }
      },
    };
  },
};

// ---- sink.playback --------------------------------------------------------

export const sinkPlayback: NodeTypeDef = {
  type: 'sink.playback',
  sink: true,
  paramNames: ['player', 'tempDir', 'maxQueue', 'playbackRate', 'muted'],
  bindingNames: ['__onCaption', '__isAudioMuted', '__registerAudioMuteListener'],
  inputs: [{ name: 'in', type: 'audio_chunk' }],
  outputs: [],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    if (p.player !== undefined && typeof p.player !== 'string') {
      errs.push({ path: 'params.player', code: 'INVALID_PARAM', message: 'player deve ser string (caminho)"' });
    }
    if (p.muted !== undefined && typeof p.muted !== 'boolean') {
      errs.push({ path: 'params.muted', code: 'INVALID_PARAM', message: 'muted deve ser boolean' });
    }
    if (p.playbackRate !== undefined && (typeof p.playbackRate !== 'number' || p.playbackRate <= 0)) {
      errs.push({ path: 'params.playbackRate', code: 'INVALID_PARAM', message: 'playbackRate deve ser número > 0' });
    }
    if (p.maxQueue !== undefined && (typeof p.maxQueue !== 'number' || p.maxQueue < 1)) {
      errs.push({ path: 'params.maxQueue', code: 'INVALID_PARAM', message: 'maxQueue deve ser número >= 1' });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    const player = (ctx.params.player as string | undefined) ?? '/usr/bin/afplay';
    const playbackRate = (ctx.params.playbackRate as number | undefined) ?? 1.25;
    const maxQueue = (ctx.params.maxQueue as number | undefined) ?? 16;
    const muted = ctx.params.muted === true;
    const onCaption = ctx.bindings.__onCaption as
      | ((c: { text: string; final: boolean; trace?: unknown }) => void)
      | undefined;
    const isAudioMuted = ctx.bindings.__isAudioMuted as (() => boolean) | undefined;
    const registerMute = ctx.bindings.__registerAudioMuteListener as
      | ((fn: (muted: boolean) => void) => (() => void) | void)
      | undefined;
    let dir: string | null = null;
    let pending = 0;
    let dropped = 0;
    let fileNo = 0;
    let stopped = false;
    let activeChild: ChildProcess | null = null;
    let generation = 0;
    let clearGen = -1;
    const queue: Array<{ payload: AudioChunkPayload; gen: number }> = [];
    let pump: Promise<void> = Promise.resolve();

    const unsubMute = registerMute?.((nowMuted: boolean) => {
      if (nowMuted) {
        clearGen = generation;
        generation += 1;
        queue.length = 0;
        pending = 0;
        if (activeChild) {
          try { activeChild.kill('SIGKILL'); } catch { /* ignore */ }
          activeChild = null;
        }
      }
    });

    async function play(payload: AudioChunkPayload, myGen: number): Promise<void> {
      if (stopped || ctx.signal.aborted || myGen !== generation || isAudioMuted?.() === true) return;
      if (!dir) dir = await mkdtemp(join(tmpdir(), 'falador-play-'));
      if (stopped || ctx.signal.aborted || myGen !== generation || isAudioMuted?.() === true) return;
      const file = join(dir, `chunk-${fileNo++}.wav`);
      await new Promise<void>((resolve, reject) => {
        const ws = createWriteStream(file);
        ws.on('error', reject);
        ws.on('finish', () => resolve());
        ws.end(Buffer.from(payload.data));
      });
      if (stopped || ctx.signal.aborted || myGen !== generation || isAudioMuted?.() === true) {
        await rm(file, { force: true }).catch(() => {});
        return;
      }
      const t0 = Date.now();
      await new Promise<void>((resolve, reject) => {
        const args = playbackRate !== 1 ? ['-r', String(playbackRate), '-q', '1', file] : [file, '-q', '1'];
        const p = spawn(player, args);
        activeChild = p;
        const onAbort = () => {
          try { p.kill('SIGKILL'); } catch { /* ignore */ }
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        const cleanup = () => {
          ctx.signal.removeEventListener('abort', onAbort);
          if (activeChild === p) activeChild = null;
        };
        p.on('error', (err) => {
          cleanup();
          reject(err);
        });
        p.on('exit', (code) => {
          cleanup();
          if (code === 0 || code === null || myGen !== generation) resolve(); // null = kill no stop/interrupt
          else reject(new Error(`afplay exit ${code}`));
        });
      });
      if (myGen === generation) {
        ctx.metrics.timer('sink.playback.ms', Date.now() - t0);
        ctx.log('info', `playback ok (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      }
      await rm(file, { force: true }).catch(() => {});
    }

    function pumpPlay(): void {
      pump = pump.then(async () => {
        while (!stopped) {
          const next = queue.shift();
          if (!next) break;
          try {
            await play(next.payload, next.gen);
          } catch (e: unknown) {
            ctx.log('error', `sink.playback: ${String(e)}`);
          } finally {
            if (next.gen > clearGen) pending = Math.max(0, pending - 1);
          }
        }
      }).catch(() => {});
    }

    return {
      async start() {},
      async onInput(_port, msg) {
        if (muted || isAudioMuted?.() === true || stopped || ctx.signal.aborted || msg.control) return;
        const payload = msg.payload as AudioChunkPayload | null;
        if (!payload || payload.format !== 'wav' || !(payload.data instanceof Uint8Array)) {
          ctx.log('warn', 'sink.playback: payload não é AudioChunkPayload — descartado');
          return;
        }
        while (pending >= maxQueue && queue.length > 0) {
          queue.shift();
          pending -= 1;
          dropped += 1;
          ctx.metrics.counter('sink.playback.dropped', 1);
        }
        if (pending >= maxQueue) {
          dropped += 1;
          ctx.metrics.counter('sink.playback.dropped', 1);
          ctx.log('warn', `sink.playback: fila cheia, mantendo a mais recente (${dropped} descartada(s))`);
          return;
        }
        queue.push({ payload, gen: generation });
        pending += 1;
        if (dropped > 0) ctx.log('warn', `sink.playback: backlog antigo descartado para manter ao vivo (${dropped} total)`);
        pumpPlay();
      },
      async stop() {
        stopped = true;
        if (typeof unsubMute === 'function') {
          try { unsubMute(); } catch { /* ignore */ }
        }
        queue.length = 0;
        pending = 0;
        const dirToClean = dir;
        await pump.catch(() => {}).then(() => {
          if (dirToClean) return rm(dirToClean, { recursive: true, force: true }).catch(() => {});
        });
      },
      onControl(c: ControlMsg) {
        if (c.kind === 'interrupt') {
          generation += 1;
          if (activeChild) {
            try { activeChild.kill('SIGKILL'); } catch { /* ignore */ }
            activeChild = null;
          }
          ctx.metrics.counter('sink.playback.interrupted', 1);
        }
      },
    };
  },
};
