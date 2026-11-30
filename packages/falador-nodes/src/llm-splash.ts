// falador-nodes — llm.splash: LLM genérico via Splash external engine (GGUF)
// ENTRADA:  in (phrase), parcs (tokens_parcial — age só em final:true)
// SAÍDA:    out (tokens_parcial — resposta final com trace)
import type {
  ControlMsg,
  Envelope,
  NodeCtx,
  NodeRuntime,
  NodeTypeDef,
} from '../../falador-graph/src/index.ts';
import { payloadText, omlxAuthHeaders } from './sse.ts';

const DEFAULT_URL = 'http://127.0.0.1:8000';
const DEFAULT_MODEL = '';
const DEFAULT_TEMPERATURE = 0.1;
const DEFAULT_MAX_TOKENS = 512;
const DEFAULT_TOP_P = 0.9;
const DEFAULT_TIMEOUT_MS = 60000;

export const llmSplash: NodeTypeDef = {
  type: 'llm.splash',
  paramNames: [
    'url',
    'model',
    'system',
    'temperature',
    'topP',
    'maxTokens',
    'enableThinking',
    'timeoutMs',
  ],
  bindingNames: ['__onThought'],
  inputs: [
    { name: 'in', type: 'phrase' },
    { name: 'parcs', type: 'tokens_parcial' },
  ],
  outputs: [{ name: 'out', type: 'tokens_parcial' }],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    if (p.url !== undefined && typeof p.url !== 'string') {
      errs.push({ path: 'params.url', code: 'INVALID_PARAM', message: 'url deve ser string' });
    }
    if (p.model !== undefined && typeof p.model !== 'string') {
      errs.push({ path: 'params.model', code: 'INVALID_PARAM', message: 'model deve ser string' });
    }
    for (const k of ['temperature', 'topP', 'maxTokens', 'timeoutMs'] as const) {
      if (p[k] !== undefined && typeof p[k] !== 'number') {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser number` });
      }
    }
    if (p.system !== undefined && typeof p.system !== 'string') {
      errs.push({ path: 'params.system', code: 'INVALID_PARAM', message: 'system deve ser string' });
    }
    if (p.enableThinking !== undefined && typeof p.enableThinking !== 'boolean') {
      errs.push({ path: 'params.enableThinking', code: 'INVALID_PARAM', message: 'enableThinking deve ser boolean' });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    const url = (ctx.params.url as string | undefined) ?? DEFAULT_URL;
    const model = (ctx.params.model as string | undefined) ?? DEFAULT_MODEL;
    const system = (ctx.params.system as string | undefined) ?? '';
    const temperature = (ctx.params.temperature as number | undefined) ?? DEFAULT_TEMPERATURE;
    const topP = (ctx.params.topP as number | undefined) ?? DEFAULT_TOP_P;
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
      return (await res.json()) as {
        choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      };
    }

    return {
      async onInput(msg, ctx) {
        if (msg.port !== 'in' && msg.port !== 'parcs') return;
        const text = msg.data?.text ?? '';
        if (!text) return;
        const final = msg.port === 'in' || msg.data?.final === true;
        if (!final && msg.port === 'parcs') return; // só age no final para parcs

        if (interruptedCurrent) return;
        controller = new AbortController();
        const timer = setTimeout(() => controller!.abort(), timeoutMs);
        try {
          const messages: Array<{ role: string; content: string }> = [];
          if (system) messages.push({ role: 'system', content: system });
          messages.push({ role: 'user', content: msg.data?.text ?? '' });
          const body = {
            model,
            messages,
            temperature: temperature,
            max_tokens: maxTokens,
            top_p: topP,
            stream: false,
            chat_template_kwargs: { enable_thinking: enableThinking },
          };
          const data = await callChatCompletions(body, controller.signal);
          clearTimeout(timer);
          if (interruptedCurrent) return;
          const content = data.choices?.[0]?.message?.content?.trim() ?? '';
          const reasoning = data.choices?.[0]?.message?.reasoning_content?.trim() ?? '';
          if (content) {
            const outMsg = { ...msg, text: content, final };
            if (reasoning && onThought) {
              onThought({ thoughtId: `${ctx.nodeId}-${thoughtSeq++}`, text: reasoning, final });
            }
            ctx.emit('out', outMsg);
            ctx.log('info', `llm.splash: ${content.length} chars`);
          }
        } catch (e: unknown) {
          clearTimeout(timer);
          if (interruptedCurrent || (e as Error).name === 'AbortError') return;
          ctx.log('error', `llm.splash falhou: ${(e as Error).message}`);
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
