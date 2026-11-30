// falador-nodes — splash: conector para engine externo Splash (GGUF via Metal)
// ENTRADA:  in (phrase) — texto para processar pelo modelo GGUF no Splash
// SAÍDA:    out (tokens_parcial) — resposta do modelo via Splash
// BINDINGS: nenhum obrigatório
import type {
  ControlMsg,
  Envelope,
  NodeCtx,
  NodeRuntime,
  NodeTypeDef,
} from '../../falador-graph/src/index.ts';
import { postJsonBytes, payloadText, omlxAuthHeaders } from './sse.ts';

const DEFAULT_URL = 'http://127.0.0.1:8000'; // Splash default port

export const splash: NodeTypeDef = {
  type: 'splash',
  paramNames: [
    'url',
    'model',
    'temperature',
    'maxTokens',
    'topP',
    'system',
    'enableThinking',
    'timeoutMs',
  ],
  inputs: [{ name: 'in', type: 'phrase' }],
  outputs: [{ name: 'out', type: 'tokens_parcial' }],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    if (p.url !== undefined && typeof p.url !== 'string') {
      errs.push({ path: 'params.url', code: 'INVALID_PARAM', message: 'url deve ser string' });
    }
    if (p.model !== undefined && typeof p.model !== 'string') {
      errs.push({ path: 'params.model', code: 'INVALID_PARAM', message: 'model deve ser string' });
    }
    for (const k of ['temperature', 'topP', 'timeoutMs'] as const) {
      if (p[k] !== undefined && typeof p[k] !== 'number') {
        errs.push({ path: `params.${k}`, code: 'INVALID_PARAM', message: `${k} deve ser number` });
      }
    }
    if (p.maxTokens !== undefined && typeof p.maxTokens !== 'number') {
      errs.push({ path: 'params.maxTokens', code: 'INVALID_PARAM', message: 'maxTokens deve ser number' });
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
    const model = (ctx.params.model as string | undefined) ?? '';
    const temperature = (ctx.params.temperature as number | undefined) ?? 0.1;
    const maxTokens = (ctx.params.maxTokens as number | undefined) ?? 512;
    const topP = (ctx.params.topP as number | undefined) ?? 0.9;
    const system = (ctx.params.system as string | undefined) ?? '';
    const enableThinking = (ctx.params.enableThinking as boolean | undefined) ?? false;
    const timeoutMs = (ctx.params.timeoutMs as number | undefined) ?? 60_000;

    return {
      async onInput(msg, ctx) {
        if (msg.port !== 'in') return;
        const text = payloadText(msg);
        if (!text) return;

        const body = {
          model,
          messages: [
            ...(system ? [{ role: 'system', content: system }] : []),
            { role: 'user', content: text },
          ],
          temperature,
          max_tokens: maxTokens,
          top_p: topP,
          stream: false,
          chat_template_kwargs: { enable_thinking: enableThinking },
        };

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const res = await fetch(`${url}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...omlxAuthHeaders() },
            body: JSON.stringify(body),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            ctx.log('error', `Splash HTTP ${res.status}: ${errText.slice(0, 200)}`);
            return;
          }
          const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
          const content = data.choices?.[0]?.message?.content ?? '';
          if (!content) return;
          ctx.emit('out', { text: content, final: true });
        } catch (e: unknown) {
          if ((e as Error).name === 'AbortError') {
            ctx.log('warn', 'Splash timeout');
          } else {
            ctx.log('error', `Splash error: ${(e as Error).message}`);
          }
        }
      },
    };
  },
};
