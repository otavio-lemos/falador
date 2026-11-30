// falador-nodes — translate.llm.splash: tradução via Splash external engine (GGUF)
// Se targetLanguage ou model estiver vazio / '-' / '—' / 'none' / 'off', atua em modo passthrough
// sem chamar nenhum LLM.
import type { ControlMsg, NodeCtx, NodeRuntime, NodeTypeDef } from '../../falador-graph/src/index.ts';
import { omlxAuthHeaders } from './sse.ts';
import { inheritTrace } from './trace.ts';

const DEFAULT_URL = 'http://127.0.0.1:8000';
const DEFAULT_MODEL = '';
const DEFAULT_TEMPERATURE = 0.1;
const DEFAULT_MAX_TOKENS = 256;
const DEFAULT_TIMEOUT_MS = 60000;

function isDisabledValue(v: string): boolean {
  const s = v.trim();
  return !s || s === '-' || s === '—' || s.toLowerCase() === 'none' || s.toLowerCase() === 'off';
}

export const translateLlmSplash: NodeTypeDef = {
  type: 'translate.llm.splash',
  paramNames: ['url', 'model', 'sourceLanguage', 'targetLanguage', 'temperature', 'maxTokens', 'enableThinking', 'timeoutMs'],
  bindingNames: ['__onThought'],
  inputs: [
    { name: 'in', type: 'phrase' },
    { name: 'parcs', type: 'tokens_parcial' },
  ],
  outputs: [{ name: 'out', type: 'tokens_parcial' }],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    for (const k of ['url', 'model', 'targetLanguage'] as const) {
      if (p[k] !== undefined && typeof p[k] !== 'string') {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser string` });
      }
    }
    if (p.sourceLanguage !== undefined && typeof p.sourceLanguage !== 'string') {
      errs.push({ path: 'params.sourceLanguage', code: 'INVALID_PARAM', message: 'sourceLanguage deve ser string' });
    }
    for (const k of ['temperature', 'maxTokens', 'timeoutMs'] as const) {
      if (p[k] !== undefined && (typeof p[k] !== 'number' || Number.isNaN(p[k]))) {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser número` });
      }
    }
    if (p.enableThinking !== undefined && typeof p.enableThinking !== 'boolean') {
      errs.push({ path: 'params.enableThinking', code: 'INVALID_PARAM', message: 'enableThinking deve ser boolean' });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    const url = (ctx.params.url as string | undefined) ?? DEFAULT_URL;
    const rawModel = (ctx.params.model as string | undefined) ?? '';
    const rawSourceLang = String(ctx.params.sourceLanguage ?? '').trim();
    const rawTargetLang = String(ctx.params.targetLanguage ?? '').trim();
    const disabled = isDisabledValue(rawTargetLang) || isDisabledValue(rawModel);
    const temperature = (ctx.params.temperature as number | undefined) ?? DEFAULT_TEMPERATURE;
    const maxTokens = (ctx.params.maxTokens as number | undefined) ?? DEFAULT_MAX_TOKENS;
    const enableThinking = (ctx.params.enableThinking as boolean | undefined) ?? false;
    const timeoutMs = (ctx.params.timeoutMs as number | undefined) ?? DEFAULT_TIMEOUT_MS;

    let controller: AbortController | null = null;
    let interruptedCurrent = false;
    let thoughtSeq = 0;
    const onThought = ctx.bindings.__onThought as
      | ((ev: { thoughtId: string; text: string; final: boolean }) => void)
      | undefined;

    async function callChatCompletions(body: Record<string, unknown>, signal: AbortSignal) {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...omlxAuthHeaders() },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status} de ${url}/v1/chat/completions: ${txt.slice(0, 200)}`);
      }
      return (await res.json()) as { choices?: Array<{ message?: { content?: string; reasoning_content?: string } }> };
    }

    return {
      async start() {},
      async onInput(msg, ctx) {
        if (msg.port !== 'in' && msg.port !== 'parcs') return;
        const text = msg.data?.text ?? '';
        if (!text) return;
        const final = msg.port === 'in' || msg.data?.final === true;
        if (!final && msg.port === 'parcs') return;

        if (disabled) {
          if (!text) return;
          await ctx.emit('out', { text, final }, { meta: msg.meta });
          return;
        }
        if (interruptedCurrent) return;
        controller = new AbortController();
        const timer = setTimeout(() => controller!.abort(), timeoutMs);
        try {
          const system = `Translate the following text into ${rawTargetLang}. Respond in text.`;
          const userContent = rawSourceLang
            ? `Translate from ${rawSourceLang} to ${rawTargetLang}:\n${text}`
            : `Translate into ${rawTargetLang}:\n${text}`;
          const data = await callChatCompletions(
            {
              model: rawModel,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: userContent },
              ],
              temperature,
              max_tokens: maxTokens,
              stream: false,
              chat_template_kwargs: { enable_thinking: enableThinking },
            },
            controller.signal,
          );
          clearTimeout(timer);
          if (interruptedCurrent) return;
          const content = data.choices?.[0]?.message?.content?.trim() ?? '';
          const reasoning = data.choices?.[0]?.message?.reasoning_content?.trim() ?? '';
          if (content) {
            const thoughtId = `${ctx.id}:${++thoughtSeq}`;
            if (reasoning) {
              try { onThought?.({ thoughtId, text: reasoning, final: true }); } catch { /* callback do host */ }
            }
            await ctx.emit('out', { text: content, final: true }, { meta: { ...msg.meta, ...inheritTrace(msg, { tLlmFinalMs: Date.now() }) } });
          }
        } catch (e: unknown) {
          clearTimeout(timer);
          if (interruptedCurrent || (e as Error).name === 'AbortError') return;
          ctx.log('error', `translate.llm.splash falhou: ${(e as Error).message}`);
        }
      },
      onControl(msg, ctx) {
        if (msg.kind === 'interrupt') {
          interruptedCurrent = true;
          controller?.abort();
        }
      },
      stop(ctx) {
        interruptedCurrent = true;
        controller?.abort();
      },
    };
  },
};
