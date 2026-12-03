// falador-nodes — translate.llm: nó unificado de tradução (Stream + Full, MLX omlx + GGUF)
// Entradas: in_stream (tokens_parcial) | in_txt (phrase)
// Saídas:   out_stream (tokens_parcial: { text, committed?, draft?, final }) | out_txt (phrase)
import type { ControlMsg, NodeCtx, NodeRuntime, NodeTypeDef } from '../../falador-graph/src/index.ts';
import { postSse, payloadText } from './sse.ts';
import { inheritTrace } from './trace.ts';

const DEFAULT_BASE = 'http://127.0.0.1:8080';
const DEFAULT_SPLASH = 'http://127.0.0.1:8000';
const DEFAULT_MODEL = 'Hy-MT3-1.8B-MLX-4bit';

const LANG_ISO: Record<string, string> = {
  english: 'en', portuguese: 'pt', spanish: 'es', french: 'fr', german: 'de',
  italian: 'it', dutch: 'nl', polish: 'pl', russian: 'ru', chinese: 'zh',
  japanese: 'ja', korean: 'ko', arabic: 'ar', turkish: 'tr', hindi: 'hi',
  ukrainian: 'uk', czech: 'cs', swedish: 'sv', norwegian: 'no', danish: 'da',
  finnish: 'fi', greek: 'el', hebrew: 'he', thai: 'th', vietnamese: 'vi',
  indonesian: 'id', malay: 'ms', romanian: 'ro', hungarian: 'hu', bulgarian: 'bg',
  croatian: 'hr', slovak: 'sk', slovenian: 'sl', serbian: 'sr', catalan: 'ca',
  galician: 'gl', basque: 'eu', irish: 'ga', icelandic: 'is', estonian: 'et',
  latvian: 'lv', lithuanian: 'lt', persian: 'fa', urdu: 'ur', bengali: 'bn',
  tamil: 'ta', telugu: 'te', marathi: 'mr', gujarati: 'gu', kannada: 'kn',
  malayalam: 'ml', punjabi: 'pa', swahili: 'sw', tagalog: 'tl', afrikaans: 'af',
};

export function toIsoLangCode(lang: string): string {
  const clean = lang.trim();
  if (!clean) return 'en';
  const low = clean.toLowerCase();
  if (LANG_ISO[low]) return LANG_ISO[low];
  if (/^[a-z]{2}(?:[-_][a-z]{2})?$/i.test(clean)) return clean;
  return low.slice(0, 2);
}

/** Detecção determinística (< 1 ms, sem LLM) do idioma de origem quando sourceLanguage está em auto-detect. */
export function detectSourceLanguage(text: string): string {
  const s = text.trim();
  if (!s) return 'English';
  if (/[\u3040-\u30ff]/.test(s)) return 'Japanese';
  if (/[\uac00-\ud7af]/.test(s)) return 'Korean';
  if (/[\u4e00-\u9fff]/.test(s)) return 'Chinese';
  if (/[\u0400-\u04ff]/.test(s)) return 'Russian';
  if (/[\u0600-\u06ff]/.test(s)) return 'Arabic';

  const low = ` ${s.toLowerCase()} `;
  if (/[ãõç]|\b(não|voce|você|está|estão|para|com|isso|aqui|então|obrigado|ola|olá|bom|dia|tudo|bem|meu|minha|onde|quando|como|porque|mas)\b/.test(low)) {
    return 'Portuguese';
  }
  if (/[ñ¿¡]|\b(el|la|los|las|estoy|estás|gracias|hola|buenos|días|como|donde|para|con|pero|qué|por)\b/.test(low)) {
    return 'Spanish';
  }
  if (/[œ]|\b(bonjour|merci|avec|pour|dans|vous|nous|est|sont|mais|oui|non|très|comment|où)\b/.test(low)) {
    return 'French';
  }
  if (/[üß]|\b(und|der|die|das|ist|nicht|ich|sie|wir|danke|hallo|wie|wo|warum|aber|mit)\b/.test(low)) {
    return 'German';
  }
  if (/\b(ciao|grazie|come|dove|sono|siamo|questo|quella|perché|per|con|non)\b/.test(low)) {
    return 'Italian';
  }
  return 'English';
}

export type TranslateAdapter = 'translategemma' | 'hymt' | 'default';

export function resolveTranslateAdapter(model: string): TranslateAdapter {
  if (/translategemma/i.test(model)) return 'translategemma';
  if (/hy-mt/i.test(model)) return 'hymt';
  return 'default';
}

export function resolveTranslateEndpoint(model: string, baseUrl?: string, splashUrl?: string): string {
  if (splashUrl && splashUrl.trim() && (model.toLowerCase().endsWith('.gguf') || model.toLowerCase().startsWith('gguf:'))) {
    return splashUrl.replace(/\/+$/, '');
  }
  return (baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
}

export function dynamicMaxTokens(srcText: string, cap: number): number {
  return Math.min(cap, Math.max(64, Math.ceil(srcText.length * 1.4)));
}

export function sanitizeTranslation(raw: string): string {
  return raw
    .replace(/^(?:<\|(?:mixed_start|audio_start|text_end)\|>)+/, '')
    .replace(/^(?:translation|tradu[çc][aã]o)\s*:\s*/i, '')
    .trim();
}

/** Detecta e corta loops repetitivos de n-gramas (3..6 palavras repetidas >= 3× seguidas). */
export function stripNgramLoop(text: string): string {
  const words = text.trim().split(/\s+/);
  if (words.length < 9) return text;
  const norm = words.map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase());
  for (let n = 3; n <= 6; n++) {
    if (words.length < n * 3) continue;
    for (let i = 0; i <= words.length - n * 3; i++) {
      const gram = norm.slice(i, i + n).join(' ');
      if (!gram.trim()) continue;
      let reps = 1;
      let j = i + n;
      while (j + n <= words.length && norm.slice(j, j + n).join(' ') === gram) {
        reps++;
        j += n;
      }
      if (reps >= 3) {
        return words.slice(0, i + n).join(' ');
      }
    }
  }
  return text;
}

export interface TokenProb {
  token: string;
  prob: number;
}

/**
 * LocalAgreement-2 por palavras + corte por confiança de logprobs.
 * Retorna o prefixo estável (committed) e a cauda provisória (draft).
 */
export function computeAgreement(
  prevText: string,
  currentText: string,
  prevCommitted: string,
  tokenProbs: TokenProb[],
  logprobThreshold: number,
): { committed: string; draft: string } {
  const currWords = currentText.trim() ? currentText.trim().split(/\s+/) : [];
  if (currWords.length === 0) return { committed: prevCommitted, draft: '' };

  const prevWords = prevText.trim() ? prevText.trim().split(/\s+/) : [];
  let commonLen = 0;
  const minLen = Math.min(prevWords.length, currWords.length);
  while (commonLen < minLen && prevWords[commonLen].toLowerCase() === currWords[commonLen].toLowerCase()) {
    commonLen++;
  }

  let candidateCommitted = currWords.slice(0, commonLen).join(' ');

  if (tokenProbs.length > 0 && candidateCommitted.length > 0) {
    let charPos = 0;
    let safeCharLen = 0;
    for (const tp of tokenProbs) {
      if (tp.prob < logprobThreshold) break;
      charPos += tp.token.length;
      safeCharLen = charPos;
    }
    if (safeCharLen < candidateCommitted.length) {
      const sliced = currentText.slice(0, safeCharLen);
      const lastSpace = sliced.lastIndexOf(' ');
      candidateCommitted = lastSpace > 0 ? sliced.slice(0, lastSpace).trim() : '';
    }
  }

  let committed = candidateCommitted;
  // Monotônico: o que já foi falado não pode ser trocado. Se a nova tradução revisou
  // o começo, mantém o prefixo anterior (o out.speech depende disto para não repetir).
  if (prevCommitted) {
    const extendsPrev = currentText.toLowerCase().startsWith(prevCommitted.toLowerCase())
      && candidateCommitted.length >= prevCommitted.length;
    committed = extendsPrev ? candidateCommitted : prevCommitted;
  }

  const draft = committed.length > 0 && currentText.toLowerCase().startsWith(committed.toLowerCase())
    ? currentText.slice(committed.length).trimStart()
    : (committed ? '' : currentText);

  return { committed, draft };
}

function countWords(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

export const translateLlm: NodeTypeDef = {
  type: 'translate.llm',
  paramNames: [
    'baseUrl',
    'splashUrl',
    'model',
    'sourceLanguage',
    'targetLanguage',
    'temperature',
    'maxTokens',
    'enableThinking',
    'waitK',
    'minIntervalMs',
    'historyMax',
    'historyCharBudget',
    'logprobThreshold',
    'noRepeatNgramSize',
    'timeoutMs',
  ],
  bindingNames: ['__onThought', '__registerReset', '__onCaption'],
  inputs: [
    { name: 'in_stream', type: 'tokens_parcial', required: false },
    { name: 'in_txt', type: 'phrase', required: false, multi: true },
  ],
  outputs: [
    { name: 'out_stream', type: 'tokens_parcial', required: false },
    { name: 'out_txt', type: 'phrase', required: false },
  ],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    for (const k of ['baseUrl', 'splashUrl', 'model', 'sourceLanguage', 'targetLanguage'] as const) {
      if (p[k] !== undefined && typeof p[k] !== 'string') {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser string` });
      }
    }
    for (const k of ['temperature', 'maxTokens', 'waitK', 'minIntervalMs', 'historyMax', 'historyCharBudget', 'logprobThreshold', 'noRepeatNgramSize', 'timeoutMs'] as const) {
      if (p[k] !== undefined && (typeof p[k] !== 'number' || Number.isNaN(p[k]))) {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser número` });
      }
    }
    if (p.minIntervalMs !== undefined && (typeof p.minIntervalMs !== 'number' || p.minIntervalMs < 0)) {
      errs.push({ path: 'params.minIntervalMs', code: 'INVALID_PARAM', message: 'minIntervalMs deve ser número >= 0' });
    }
    if (p.enableThinking !== undefined && typeof p.enableThinking !== 'boolean') {
      errs.push({ path: 'params.enableThinking', code: 'INVALID_PARAM', message: 'enableThinking deve ser boolean' });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    const baseUrl = (ctx.params.baseUrl as string | undefined) ?? DEFAULT_BASE;
    const splashUrl = (ctx.params.splashUrl as string | undefined) ?? DEFAULT_SPLASH;
    const rawModel = (ctx.params.model as string | undefined) ?? DEFAULT_MODEL;
    const endpoint = resolveTranslateEndpoint(rawModel, baseUrl, splashUrl);
    const adapter = resolveTranslateAdapter(rawModel);
    const rawSourceLang = String(ctx.params.sourceLanguage ?? '').trim();
    const rawTargetLang = String(ctx.params.targetLanguage ?? '').trim() || 'Portuguese';

    const temperature = (ctx.params.temperature as number | undefined) ?? 0.0;
    const maxTokensCap = (ctx.params.maxTokens as number | undefined) ?? 256;
    const enableThinking = (ctx.params.enableThinking as boolean | undefined) ?? false;
    const waitK = (ctx.params.waitK as number | undefined) ?? 3;
    // Sem isto, cada parcial do ASR (a cada ~100-300 ms) vira uma chamada de LLM.
    const minIntervalMs = (ctx.params.minIntervalMs as number | undefined) ?? 250;
    const historyMax = (ctx.params.historyMax as number | undefined) ?? 5;
    const historyCharBudget = (ctx.params.historyCharBudget as number | undefined) ?? 3000;
    const logprobThreshold = (ctx.params.logprobThreshold as number | undefined) ?? 0.45;
    const noRepeatNgramSize = (ctx.params.noRepeatNgramSize as number | undefined) ?? 3;
    const timeoutMs = (ctx.params.timeoutMs as number | undefined) ?? 60_000;

    const onThought = ctx.bindings.__onThought as
      | ((ev: { thoughtId: string; text: string; final: boolean }) => void)
      | undefined;
    const onCaption = ctx.bindings.__onCaption as
      | ((ev: { text: string; final: boolean; trace?: unknown }) => void)
      | undefined;
    const registerReset = ctx.bindings.__registerReset as ((fn: () => void) => void) | undefined;

    const history: Array<{ src: string; tgt: string }> = [];
    const staticSystem =
      `You are a real-time translator. Translate the user's text into ${rawTargetLang || 'the target language'}. ` +
      'Output ONLY the translation in plain text. Preserve names, numbers, and technical terms. Never add explanations, quotes, or prefixes.';

    function pushHistory(src: string, tgt: string): void {
      if (historyMax <= 0 || !src || !tgt) return;
      history.push({ src, tgt });
      while (history.length > historyMax) history.shift();
      let chars = history.reduce((sum, h) => sum + h.src.length + h.tgt.length, 0);
      while (history.length > 1 && chars > historyCharBudget) {
        const removed = history.shift()!;
        chars -= removed.src.length + removed.tgt.length;
      }
    }

    function effectiveSourceLang(text: string): string {
      return rawSourceLang || detectSourceLanguage(text);
    }

    function buildUserPrompt(text: string, srcLang: string): string {
      if (adapter === 'hymt') {
        if (srcLang.toLowerCase() === 'chinese' || rawTargetLang.toLowerCase() === 'chinese') {
          return `将以下文本翻译为${rawTargetLang}，注意只需要输出翻译后的结果，不要额外解释：\n\n${text}`;
        }
        // Prompt oficial do card Hy-MT2 (tencent/Hy-MT2-1.8B): "only output the
        // translated result without any additional explanation:\n\n{source}"
        return `Translate the following text into ${rawTargetLang}. Note that you should only output the translated result without any additional explanation:\n\n${text}`;
      }
      return `Translate from ${srcLang} to ${rawTargetLang}:\n${text}`;
    }

    function buildMessages(userText: string): Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }> {
      const srcLang = effectiveSourceLang(userText);
      if (adapter === 'translategemma') {
        const tgtCode = toIsoLangCode(rawTargetLang);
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
    let pendingPartial: { text: string; msg: { meta?: Record<string, unknown> } } | null = null;
    let thoughtSeq = 0;

    // Cache persistente entre turnos para dedup de frases repetidas (janela 60s)
    const recentSrcCache: Array<{ src: string; tgt: string; ts: number }> = [];
    function findRecentTranslation(src: string): string | null {
      const now = Date.now();
      // expira entradas > 60s
      while (recentSrcCache.length > 0 && now - recentSrcCache[0].ts > 60_000) recentSrcCache.shift();
      const norm = src.trim().toLowerCase();
      return recentSrcCache.find((e) => e.src === norm)?.tgt ?? null;
    }
    function recordRecentTranslation(src: string, tgt: string): void {
      const norm = src.trim().toLowerCase();
      recentSrcCache.push({ src: norm, tgt, ts: Date.now() });
      if (recentSrcCache.length > 50) recentSrcCache.shift();
    }

    function resetTurnState(resetOffset = true): void {
      prevTranslation = '';
      prevCommitted = '';
      lastCompletedSrc = '';
      lastCompletedTgt = '';
      pendingPartial = null;
      if (resetOffset) committedSourceOffset = 0;
    }

    registerReset?.(() => {
      history.length = 0;
      resetTurnState();
    });

    async function callOmlxStream(
      userText: string,
      withLogprobs: boolean,
      onToken: (acc: string, t0: number, tLlmTtftMs: number | undefined) => void,
      signal: AbortSignal,
      maxTokensOverride?: number,
    ): Promise<{ text: string; tokenProbs: TokenProb[]; t0: number; tLlmTtftMs?: number; aborted: boolean }> {
      const body: Record<string, unknown> = {
        model: rawModel,
        messages: buildMessages(userText),
        temperature,
        max_tokens: maxTokensOverride ?? dynamicMaxTokens(userText, maxTokensCap),
        ...(userText.includes('\n\n') ? {} : { stop: ['\n\n'] }),
        stream: true,
        ...(adapter === 'default' ? { no_repeat_ngram_size: noRepeatNgramSize } : {}),
        chat_template_kwargs: { enable_thinking: enableThinking },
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
      const timer = setTimeout(() => timeoutCtrl.abort(), timeoutMs);

      let acc = '';
      let reasoningAcc = '';
      const tokenProbs: TokenProb[] = [];
      const thoughtId = `${ctx.id}:${++thoughtSeq}`;
      const tStart = Date.now();
      let t0 = 0;
      let tLlmTtftMs: number | undefined;
      let ttftLogged = false;
      let aborted = false;

      try {
        await postSse(`${endpoint}/v1/chat/completions`, body, {
          onData(json) {
            if (timeoutCtrl.signal.aborted) return;
            const choice = (json as {
              choices?: Array<{
                delta?: { content?: unknown; reasoning_content?: unknown };
                logprobs?: { content?: Array<{ token?: string; logprob?: number }> };
              }>;
            })?.choices?.[0];
            const delta = choice?.delta ?? {};
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              reasoningAcc += delta.reasoning_content;
              try { onThought?.({ thoughtId, text: reasoningAcc, final: false }); } catch { /* noop */ }
            }
            const lpList = choice?.logprobs?.content;
            if (Array.isArray(lpList)) {
              for (const item of lpList) {
                if (typeof item?.token === 'string' && typeof item?.logprob === 'number') {
                  tokenProbs.push({ token: item.token, prob: Math.exp(item.logprob) });
                }
              }
            }
            const content = delta.content;
            if (typeof content !== 'string' || content.length === 0) return;
            if (!ttftLogged) {
              const now = Date.now();
              tLlmTtftMs = now;
              t0 = now - tStart;
              ctx.metrics.timer('translate.llm.ttftMs', t0);
              ttftLogged = true;
            }
            acc = sanitizeTranslation(acc + content);
            if (acc) onToken(acc, t0, tLlmTtftMs);
          },
          onDone() {
            ctx.metrics.timer('translate.llm.totalMs', Date.now() - tStart);
          },
        }, timeoutCtrl.signal);
      } catch (e: unknown) {
        const err = e as Error;
        if (inFlightInterrupted || err?.name === 'AbortError' || signal.aborted) {
          aborted = true;
          if (!inFlightInterrupted) ctx.metrics.counter('translate.llm.aborted', 1);
        } else {
          ctx.log('error', `translate.llm falhou: ${err?.message ?? String(e)}`);
        }
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onParentAbort);
      }

      if (reasoningAcc) {
        try { onThought?.({ thoughtId, text: reasoningAcc, final: true }); } catch { /* noop */ }
      }
      const cleaned = stripNgramLoop(sanitizeTranslation(acc));
      return { text: cleaned, tokenProbs, t0, tLlmTtftMs, aborted };
    }

    let streamPumpRunning = false;
    let lastPartialCallAt = 0;

    /** Dorme, mas acorda na hora se o run for abortado. */
    function sleepAbortable(ms: number): Promise<void> {
      return new Promise((resolve) => {
        if (ctx.signal.aborted) { resolve(); return; }
        const done = () => { clearTimeout(t); ctx.signal.removeEventListener('abort', done); resolve(); };
        const t = setTimeout(done, ms);
        ctx.signal.addEventListener('abort', done, { once: true });
      });
    }

    /** Contém crescimento O(N²) em turnos longos sem pontuação terminal, fatiando em cláusula (>=10 palavras) ou na palavra 20. */
    function extractLongClause(slice: string): { done: string; rest: string; consumed: number } | null {
      const wordMatches = [...slice.matchAll(/\S+/g)];
      if (wordMatches.length < 28) return null;

      let best: { done: string; rest: string; consumed: number } | null = null;
      for (const m of slice.matchAll(/[,;:]\s+/g)) {
        const idx = m.index ?? 0;
        const done = slice.slice(0, idx + 1).trim();
        const consumed = idx + m[0].length;
        const rest = slice.slice(consumed).trimStart();
        if (countWords(done) >= 10 && rest.length > 0) {
          best = { done, rest, consumed };
        }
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
    /** Se o texto acumulado do ASR já tem frase fechada por (. ? !) seguida de mais texto, separa para fechar em balão próprio. */
    function extractCompletedSentence(slice: string): { done: string; rest: string; consumed: number } | null {
      const m = slice.match(/^(.+?[.!?]+)\s+(.+)$/s);
      if (!m) return null;
      const done = m[1].trim();
      const rest = m[2].trimStart();
      if (!done || !rest) return null;
      const consumed = slice.length - m[2].length;
      return { done, rest, consumed };
    }

    async function flushFinalSegment(segment: string, msg: { meta?: Record<string, unknown> }, inPort: 'in_stream' | 'in_txt' = 'in_stream'): Promise<void> {
      if (!segment) return;
      if (lastCompletedSrc === segment && lastCompletedTgt) {
        const reused = lastCompletedTgt;
        resetTurnState(false);
        await emitFinalResult(segment, reused, msg, 0, undefined, inPort);
        return;
      }
      // dedup entre turnos: se já traduzimos isso recentemente, reutiliza
      const cached = findRecentTranslation(segment);
      if (cached) {
        resetTurnState(false);
        await emitFinalResult(segment, cached, msg, 0, undefined, inPort);
        return;
      }
      resetTurnState(false);
      const ctrl = new AbortController();
      inFlightCtrl = ctrl;
      inFlightInterrupted = false;
      const onRunAbort = () => ctrl.abort();
      ctx.signal.addEventListener('abort', onRunAbort, { once: true });
      try {
        const res = await callOmlxStream(segment, false, () => {}, ctrl.signal);
        if (!res.aborted && !inFlightInterrupted && res.text) {
          await emitFinalResult(segment, res.text, msg, res.t0, res.tLlmTtftMs, inPort);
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
        while (pendingPartial && !ctx.signal.aborted) {
          // Coalesce: parciais que chegam durante a espera sobrescrevem pendingPartial,
          // então uma pausa curta troca N chamadas de LLM por 1 com o texto mais novo.
          if (minIntervalMs > 0 && lastPartialCallAt !== 0) {
            const wait = minIntervalMs - (Date.now() - lastPartialCallAt);
            if (wait > 0) {
              await sleepAbortable(wait);
              if (!pendingPartial || ctx.signal.aborted) break;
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
            await flushFinalSegment(split.done, next.msg, 'in_stream');
            activeSlice = next.text.slice(committedSourceOffset).trimStart();
          }
          if (activeSlice && (countWords(activeSlice) >= waitK || /[.!?,;:]$/.test(activeSlice))) {
            lastPartialCallAt = Date.now();
            const p = runStreamPartial(activeSlice, next.msg.meta);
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

    async function runStreamPartial(userText: string, meta?: Record<string, unknown>): Promise<void> {
      const ctrl = new AbortController();
      inFlightCtrl = ctrl;
      inFlightSrc = userText;
      inFlightInterrupted = false;
      const onRunAbort = () => ctrl.abort();
      ctx.signal.addEventListener('abort', onRunAbort, { once: true });

      let lastEmittedTokenText = '';
      try {
        const res = await callOmlxStream(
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
              targetLanguage: rawTargetLang,
            };
            void ctx.emit(
              'out_stream',
              { text: clean, committed: prevCommitted, draft: tokenDraft, final: false },
              { meta: tokenMeta },
            );
            try { onCaption?.({ text: clean, final: false, trace: tokenMeta.trace }); } catch { /* callback do host */ }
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
          targetLanguage: rawTargetLang,
        };
        await ctx.emit(
          'out_stream',
          { text: display, committed, draft, final: false },
          { meta: outMeta },
        );
        try { onCaption?.({ text: display, final: false, trace: outMeta.trace }); } catch { /* callback do host */ }
      } finally {
        ctx.signal.removeEventListener('abort', onRunAbort);
        if (inFlightCtrl === ctrl) {
          inFlightCtrl = null;
          inFlightSrc = '';
        }
      }
    }

    async function emitFinalResult(
      userText: string,
      translated: string,
      msg: { meta?: Record<string, unknown> },
      t0: number,
      tLlmTtftMs?: number,
      inPort: 'in_stream' | 'in_txt' = 'in_stream',
    ): Promise<void> {
      const tLlmFinalMs = Date.now();
      const outMeta = {
        ...msg.meta,
        ...inheritTrace(msg, { tLlmTtftMs: tLlmTtftMs ?? tLlmFinalMs, tLlmFinalMs }),
        ttftMs: t0,
        targetLanguage: rawTargetLang,
      };
      if (inPort === 'in_txt') {
        await ctx.emit('out_txt', translated, { meta: outMeta });
      } else {
        await ctx.emit('out_stream', { text: translated, committed: translated, draft: '', final: true }, { meta: outMeta });
      }
      // Fluxos sem out.speech (ex.: transcript-translate.json): translate é terminal e o
      // runner auto-vinca __onCaption — sem isto a tradução nunca aparece na conversa
      // (bug do review 2026-12-01: binding declarado, lido e NUNCA chamado).
      if (translated) {
        try { onCaption?.({ text: translated, final: true, trace: outMeta.trace }); } catch { /* callback do host */ }
      }
      pushHistory(userText, translated);
      recordRecentTranslation(userText, translated);
    }

    return {
      async start() {},
      async onInput(port, msg) {
        if (msg.control) return;
        const pl = payloadText(msg.payload);
        if (!pl) return;
        const userText = pl.text.trim();
        if (!userText) return;

        if (port === 'in_txt') {
          const ctrl = new AbortController();
          inFlightCtrl = ctrl;
          inFlightInterrupted = false;
          const onRunAbort = () => ctrl.abort();
          ctx.signal.addEventListener('abort', onRunAbort, { once: true });
          try {
            const res = await callOmlxStream(
              userText,
              false,
              (_acc, _t0, _tLlmTtftMs) => { /* in_txt: sem parciais — só out_txt no final */ },
              ctrl.signal,
            );
            if (!res.aborted && !inFlightInterrupted && res.text) {
              await emitFinalResult(userText, res.text, msg, res.t0, res.tLlmTtftMs, 'in_txt');
            }
          } finally {
            ctx.signal.removeEventListener('abort', onRunAbort);
            if (inFlightCtrl === ctrl) inFlightCtrl = null;
          }
          return;
        }

        if (!pl.final) {
          if (committedSourceOffset > userText.length) committedSourceOffset = 0;
          const activeSlice = userText.slice(committedSourceOffset).trimStart();
          if (countWords(activeSlice) < waitK && !/[.!?,;:]$/.test(activeSlice)) return;
          pendingPartial = { text: userText, msg };
          if (inFlightCtrl && inFlightSrc && !activeSlice.toLowerCase().startsWith(inFlightSrc.toLowerCase())) {
            prevTranslation = '';
            prevCommitted = '';
            inFlightCtrl.abort();
          }
          void pumpStream();
          return;
        }

        pendingPartial = null;
        if (committedSourceOffset > userText.length) committedSourceOffset = 0;
        const tailText = userText.slice(committedSourceOffset).trimStart();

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
            await emitFinalResult(tailText, reused, msg, 0, undefined, 'in_stream');
          } else {
            await flushFinalSegment(tailText, msg, 'in_stream');
          }
        }
        resetTurnState(true);
      },
      async stop() {
        pendingPartial = null;
        inFlightCtrl?.abort();
        inFlightCtrl = null;
        inFlightSrc = '';
        inFlightPromise = null;
        resetTurnState();
      },
      onControl(c: ControlMsg) {
        if (c.kind === 'interrupt' || c.kind === 'cancel') {
          pendingPartial = null;
          if (inFlightCtrl) {
            inFlightInterrupted = true;
            inFlightCtrl.abort();
            inFlightCtrl = null;
          }
          inFlightSrc = '';
          inFlightPromise = null;
          resetTurnState();
          ctx.metrics.counter('translate.llm.interrupted', 1);
        }
      },
    };
  },
};
