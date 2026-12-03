/**
 * decision-turn-translate.test.ts — decision.llm, turn.detector, translate.llm.omlx.
 * Fake HTTP local, zero deps.
 */
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { decisionLlm, turnDetector, translateLlm } from '../src/index.ts';
import { computeAgreement, stripNgramLoop } from '../src/translate-llm.ts';
import type { NodeCtx, NodeRuntime } from '../../falador-graph/src/index.ts';

type AnyCtx = NodeCtx & {
  _emitted: Array<{ port: string; payload: unknown; opts?: any }>;
  _logs: Array<{ level: string; msg: string }>;
  _counters: Record<string, number>;
  _timers: Record<string, number[]>;
  _ac: AbortController;
};

function makeCtx(params: Record<string, unknown>, bindings: Record<string, unknown> = {}): AnyCtx {
  const emitted: Array<{ port: string; payload: unknown; opts?: any }> = [];
  const logs: Array<{ level: string; msg: string }> = [];
  const counters: Record<string, number> = {};
  const timers: Record<string, number[]> = {};
  const ac = new AbortController();
  return {
    id: 'test-node', params, bindings, signal: ac.signal,
    _emitted: emitted, _logs: logs, _counters: counters, _timers: timers, _ac: ac,
    emit: async (port: string, payload: unknown, opts?: unknown) => { emitted.push({ port, payload, opts }); },
    emitControl: () => {}, isCancelled: () => false,
    metrics: {
      counter: (name: string, delta = 1) => { counters[name] = (counters[name] ?? 0) + delta; },
      timer: (name: string, ms: number) => { (timers[name] ??= []).push(ms); },
    },
    log: (level: string, msg: string) => { logs.push({ level, msg }); },
  } as unknown as AnyCtx;
}

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!pred()) { if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout'); await delay(20); }
}

function httpServer(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handler(req, Buffer.concat(chunks).toString('utf8'), res));
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    srv.listen(0, '127.0.0.1', () => { const addr = srv.address() as AddressInfo; resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise<void>((r) => srv.close(() => r())) }); });
  });
}

// ---- decision.llm ----------------------------------------------------------

describe('decision.llm', () => {
  test('valida params e outputsFor', () => {
    assert.ok(decisionLlm.validateParams!({ options: [] }).length > 0);
    assert.ok(decisionLlm.validateParams!({ options: ['ok', 'bad option'] }).length > 0);
    assert.ok(decisionLlm.validateParams!({ options: ['auto', 'human'], defaultOption: 'nope' }).length > 0);
    assert.equal(decisionLlm.validateParams!({ options: ['auto', 'human'], defaultOption: 'auto' }).length, 0);
    const outs = decisionLlm.outputsFor!({ options: ['a', 'b'] });
    assert.deepEqual(outs.map((o) => o.name), ['a', 'b', 'decider']);
    assert.deepEqual(outs.find((o) => o.name === 'decider'), { name: 'decider', type: 'decider', required: false });
  });

  test('modo chat: escolhe opção pelo texto e emite na porta correta com meta', async () => {
    const thoughts: Array<{ thoughtId: string; text: string; final: boolean }> = [];
    const srv = await httpServer((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"Revisão necessária"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"hu"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"man"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'm', mode: 'chat', options: ['auto', 'human'], defaultOption: 'auto' }, {
        __onThought: (ev: { thoughtId: string; text: string; final: boolean }) => thoughts.push(ev),
      });
      const node = decisionLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'preciso revisar', final: true }, meta: { trace: { turnId: 't1' } } } as any);
      await waitFor(() => ctx._emitted.length >= 1, 3000);
      assert.equal(ctx._emitted[0].port, 'human');
      assert.equal((ctx._emitted[0].payload as any).final, true);
      assert.equal(ctx._emitted[0].opts?.meta?.decision, 'human');
      assert.ok((ctx._timers['decision.llm.ms']?.length ?? 0) >= 1);
      assert.equal(ctx._counters['decision.llm.human'], 1);
      assert.equal(thoughts.at(-1)?.text, 'Revisão necessária');
      assert.equal(thoughts.at(-1)?.final, true);
      assert.equal(thoughts.at(-1)?.thoughtId, 'test-node:1');
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('modo chat: sem match usa defaultOption; ignora parciais e control', async () => {
    const srv = await httpServer((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"xyz"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'm', mode: 'chat', options: ['auto', 'human'], defaultOption: 'auto' });
      const node = decisionLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in', { seq: 1, ts: 1, control: true, payload: {} } as any);
      await node.onInput('in', { seq: 2, ts: 2, payload: { text: 'parcial', final: false } } as any);
      assert.equal(ctx._emitted.length, 0);
      await node.onInput('in', { seq: 3, ts: 3, payload: { text: 'decide', final: true } } as any);
      await waitFor(() => ctx._emitted.length >= 1, 3000);
      assert.equal(ctx._emitted[0].port, 'auto');
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('modo systemone: usa /v1/systemone, emite confidence/probabilities', async () => {
    const bodies: any[] = [];
    const srv = await httpServer((req, body, res) => {
      bodies.push({ url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answers: { route: { choice: 'human', confidence: 0.91, probabilities: { auto: 0.09, human: 0.91 } } } }));
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'd1', mode: 'systemone', options: ['auto', 'human'], defaultOption: 'auto', criteria: { auto: 'safe', human: 'needs review' } });
      const node = decisionLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'apagar banco', final: true } } as any);
      await waitFor(() => ctx._emitted.length >= 1, 3000);
      assert.equal(ctx._emitted[0].port, 'human');
      assert.equal(bodies[0].url, '/v1/systemone');
      assert.equal(bodies[0].body.questions.route.criteria.auto, 'safe');
      const dm = (ctx._emitted[0].payload as any).decision;
      assert.equal(dm.mode, 'systemone');
      assert.equal(dm.confidence, 0.91);
      assert.deepEqual(dm.probabilities, { auto: 0.09, human: 0.91 });
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('modo systemone: erro cai no defaultOption e loga', async () => {
    const srv = await httpServer((_req, _body, res) => { res.writeHead(500); res.end('bad'); });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'd1', mode: 'systemone', options: ['auto', 'human'], defaultOption: 'auto' });
      const node = decisionLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'x', final: true } } as any);
      await waitFor(() => ctx._emitted.length >= 1, 3000);
      assert.equal(ctx._emitted[0].port, 'auto');
      assert.ok(ctx._logs.some((l) => l.level === 'error' && l.msg.includes('systemone')));
      await node.stop('done');
    } finally { await srv.close(); }
  });
});

// ---- turn.detector ---------------------------------------------------------

describe('turn.detector', () => {
  test('valida params', () => {
    assert.ok(turnDetector.validateParams!({ mode: 'bad' }).some((e) => e.path === 'params.mode'));
    assert.ok(turnDetector.validateParams!({ minWords: 0 }).some((e) => e.path === 'params.minWords'));
    assert.ok(turnDetector.validateParams!({ completeThreshold: 2 }).some((e) => e.path === 'params.completeThreshold'));
    assert.ok(turnDetector.validateParams!({ maxWaitMs: 0 }).some((e) => e.path === 'params.maxWaitMs'));
    assert.ok(turnDetector.validateParams!({ maxMergedTurns: 0 }).some((e) => e.path === 'params.maxMergedTurns'));
    assert.equal(turnDetector.validateParams!({ mode: 'systemone', minWords: 3, completeThreshold: 0.6, maxWaitMs: 1000, maxMergedTurns: 2 }).length, 0);
  });

  test('fast-path: termina com "?" e >=minWords fecha imediato sem HTTP', async () => {
    const srv = await httpServer((_req, _body, res) => { res.writeHead(500); res.end('should not call'); });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, mode: 'systemone', minWords: 3, maxWaitMs: 5000 });
      const node = turnDetector.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'como você está?', final: true } } as any);
      await waitFor(() => ctx._emitted.length >= 1, 1000);
      assert.equal((ctx._emitted[0].payload as any).final, true);
      assert.ok(String((ctx._emitted[0].payload as any).text).includes('como você está?'));
      assert.equal(ctx._counters['turn.detector.immediate'], 1);
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('parcial repassa preview e cancela wait; final curto arma timeout e flush por maxWaitMs', async () => {
    const ctx = makeCtx({ mode: 'heuristic', minWords: 5, maxWaitMs: 80 });
    const node = turnDetector.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'um dois', final: false } } as any);
    await waitFor(() => ctx._emitted.length >= 1, 1000);
    assert.equal((ctx._emitted[0].payload as any).final, false);
    assert.ok(String((ctx._emitted[0].payload as any).text).includes('um dois'));

    await node.onInput('in', { seq: 2, ts: 2, payload: { text: 'oi', final: true } } as any); // curto (<5 words)
    assert.equal(ctx._emitted.filter((e) => (e.payload as any).final === true).length, 0);
    await waitFor(() => ctx._emitted.some((e) => (e.payload as any).final === true), 2000);
    assert.equal(ctx._counters['turn.detector.timeoutFlush'], 1);
    await node.stop('done');
  });

  test('systemone: incomplete arma wait, complete faz flush imediato; falha de rede não derruba', async () => {
    let call = 0;
    const bodies: any[] = [];
    const srv = await httpServer((_req, body, res) => {
      bodies.push(JSON.parse(body));
      call++;
      if (call === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ answers: { turn: { choice: 'incomplete', confidence: 0.9 } } }));
      } else if (call === 2) {
        res.writeHead(500); res.end('net fail');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ answers: { turn: { choice: 'complete', confidence: 0.99 } } }));
      }
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, mode: 'systemone', minWords: 2, maxWaitMs: 80, completeThreshold: 0.65 });
      const node = turnDetector.create(ctx) as NodeRuntime;
      await node.start();

      // 1) incomplete -> espera timeout
      await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'eu estava dizendo', final: true } } as any);
      assert.equal(bodies[0].model, 'LiquidAI--d1-2B-MLX-4bit');
      await waitFor(() => ctx._emitted.some((e) => (e.payload as any).final === true), 2000);
      assert.ok((ctx._counters['turn.detector.timeoutFlush'] ?? 0) >= 1);

      // 2) falha de rede -> trata como incomplete, não crasha; flush por timeout
      const before = ctx._emitted.filter((e) => (e.payload as any).final).length;
      await node.onInput('in', { seq: 2, ts: 2, payload: { text: 'continua falando aqui', final: true } } as any);
      await waitFor(() => ctx._emitted.filter((e) => (e.payload as any).final).length > before, 2000);
      assert.ok(ctx._logs.some((l) => l.level === 'warn' && l.msg.includes('systemone fallback')));

      // 3) complete -> flush imediato
      const before2 = ctx._emitted.filter((e) => (e.payload as any).final).length;
      await node.onInput('in', { seq: 3, ts: 3, payload: { text: 'frase completa agora', final: true } } as any);
      await waitFor(() => ctx._emitted.filter((e) => (e.payload as any).final).length > before2, 2000);
      assert.ok((ctx._counters['turn.detector.immediate'] ?? 0) >= 1);
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('stop() faz flush do buffer pendente; onControl interrupt limpa wait', async () => {
    const ctx = makeCtx({ mode: 'heuristic', minWords: 10, maxWaitMs: 5000 });
    const node = turnDetector.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'curto', final: true } } as any);
    // buffer tem "curto" mas minWords não atingido e timer longo
    assert.equal(ctx._emitted.filter((e) => (e.payload as any).final).length, 0);
    node.onControl?.({ kind: 'interrupt', scope: 'node' } as any); // limpa timer, não apaga buffer
    await node.stop('done');
    // stop deve flushar buffer
    const finals = ctx._emitted.filter((e) => (e.payload as any).final === true);
    assert.ok(finals.some((e) => String((e.payload as any).text).includes('curto')));
  });
});

// ---- translate.llm -----------------------------------------------------------

describe('translate.llm', () => {
  test('valida params', () => {
    assert.ok(translateLlm.validateParams!({ baseUrl: 1 }).some((e) => e.path === 'params.baseUrl'));
    assert.ok(translateLlm.validateParams!({ targetLanguage: 1 }).some((e) => e.path === 'params.targetLanguage'));
    assert.ok(translateLlm.validateParams!({ temperature: 'x' }).some((e) => e.path === 'params.temperature'));
    assert.ok(translateLlm.validateParams!({ maxTokens: NaN }).some((e) => e.path === 'params.maxTokens'));
    assert.ok(translateLlm.validateParams!({ enableThinking: 'x' }).some((e) => e.path === 'params.enableThinking'));
    assert.ok(translateLlm.validateParams!({ minIntervalMs: -1 }).some((e) => e.path === 'params.minIntervalMs'));
    assert.equal(translateLlm.validateParams!({ baseUrl: 'http://x', model: 'm', sourceLanguage: 'en', targetLanguage: 'pt', temperature: 0, maxTokens: 10, enableThinking: false, minIntervalMs: 250 }).length, 0);
  });

  test('in_stream: parciais próximos são coalescidos (minIntervalMs), não 1 chamada por parcial', async () => {
    let calls = 0;
    const srv = await httpServer((_req, _body, res) => {
      calls += 1;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"texto traduzido"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 20);
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'm', targetLanguage: 'Portuguese', waitK: 3, minIntervalMs: 250 });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      const words = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
      for (let i = 3; i <= words.length; i += 1) {
        await node.onInput('in_stream', { seq: i, ts: i, payload: { text: words.slice(0, i).join(' '), final: false } } as any);
        await delay(40);
      }
      await delay(400);
      assert.ok(calls >= 1, 'deveria traduzir pelo menos uma vez');
      assert.ok(calls <= 3, `esperava no máximo 3 chamadas de LLM para 6 parciais, foram ${calls}`);
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('in_stream: committed nunca volta atrás quando o LLM revisa o começo (evita fala duplicada)', () => {
    // 2ª tradução parcial começa diferente ("Everyone, ..." em vez de "Good evening to everyone,").
    // O que já foi falado não pode ser reemitido: committed só cresce.
    const revisao = computeAgreement(
      'Good evening to everyone,',
      'Everyone, and welcome to the presentation of our new product.',
      'Good evening to everyone,',
      [],
      0.5,
    );
    assert.equal(revisao.committed, 'Good evening to everyone,');

    const extensao = computeAgreement(
      'Good evening to everyone, welcome',
      'Good evening to everyone, welcome',
      'Good evening to',
      [],
      0.5,
    );
    assert.equal(extensao.committed, 'Good evening to everyone, welcome');
  });

  test('in_txt: tradução via SSE emite out_stream (parciais + final) e out_txt', async () => {
    const bodies: any[] = [];
    const thoughts: Array<{ thoughtId: string; text: string; final: boolean }> = [];
    const srv = await httpServer((_req, body, res) => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"Identificar idioma"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"<|mixed_start|>olá"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":" mundo"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'm', sourceLanguage: 'English', targetLanguage: 'Portuguese', temperature: 0.1, maxTokens: 256, enableThinking: false }, {
        __onThought: (ev: { thoughtId: string; text: string; final: boolean }) => thoughts.push(ev),
      });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in_txt', { seq: 1, ts: 1, payload: 'hello world' } as any);
      await waitFor(() => ctx._emitted.some((e) => e.port === 'out_txt'), 3000);
      // in_txt → só out_txt, sem out_stream final
      assert.equal(ctx._emitted.find((e) => e.port === 'out_txt')?.payload, 'olá mundo');
      assert.ok(!ctx._emitted.some((e) => e.port === 'out_stream' && (e.payload as any)?.final === true));
      assert.equal(bodies[0].model, 'm');
      assert.ok(String(bodies[0].messages[0].content).includes('Portuguese'));
      assert.equal(bodies[0].messages[1].content, 'Translate from English to Portuguese:\nhello world');
      assert.equal(bodies[0].stream, true);
      assert.equal(bodies[0].no_repeat_ngram_size, 3);
      assert.equal(bodies[0].chat_template_kwargs.enable_thinking, false);
      assert.ok((ctx._timers['translate.llm.ttftMs']?.length ?? 0) >= 1);
      assert.ok((ctx._timers['translate.llm.totalMs']?.length ?? 0) >= 1);
      assert.equal(thoughts.at(-1)?.text, 'Identificar idioma');
      assert.equal(thoughts.at(-1)?.final, true);
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('in_stream: Wait-k segura início curto, LocalAgreement-2 + logprobs separam committed/draft e final grava histórico KV', async () => {
    const bodies: any[] = [];
    let callNum = 0;
    const srv = await httpServer((_req, body, res) => {
      bodies.push(JSON.parse(body));
      callNum++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (callNum === 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'olá meu' }, logprobs: { content: [{ token: 'olá', logprob: -0.05 }, { token: ' meu', logprob: -0.1 }] } }] })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'olá meu amigo' }, logprobs: { content: [{ token: 'olá', logprob: -0.05 }, { token: ' meu', logprob: -0.1 }, { token: ' amigo', logprob: -1.5 }] } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'm', sourceLanguage: 'English', targetLanguage: 'Portuguese', waitK: 3 });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      // Abaixo de waitK (2 palavras) não chama LLM
      await node.onInput('in_stream', { seq: 1, ts: 1, payload: { text: 'hello my', final: false } } as any);
      assert.equal(bodies.length, 0);
      // 3 palavras -> passe 1
      await node.onInput('in_stream', { seq: 2, ts: 2, payload: { text: 'hello my dear', final: false } } as any);
      await waitFor(() => ctx._emitted.filter((e) => e.port === 'out_stream').length >= 1, 2000);
      assert.equal(bodies.length, 1);
      // 4 palavras -> passe 2 (LocalAgreement-2 commita 'olá meu', segura 'amigo' no draft por logprob baixo)
      await node.onInput('in_stream', { seq: 3, ts: 3, payload: { text: 'hello my dear friend', final: false } } as any);
      await waitFor(
        () => ctx._emitted.some((e) => e.port === 'out_stream' && (e.payload as any)?.committed === 'olá meu'),
        2000,
      );
      assert.equal(bodies.length, 2);
      const secondEmit = ctx._emitted.find(
        (e) => e.port === 'out_stream' && (e.payload as any)?.committed === 'olá meu',
      )?.payload as any;
      assert.equal(secondEmit.committed, 'olá meu');
      assert.equal(secondEmit.draft, 'amigo');
      // final igual ao último passe concluído: reaproveita sem nova chamada HTTP e emite out_stream(final:true)
      await node.onInput('in_stream', { seq: 4, ts: 4, payload: { text: 'hello my dear friend', final: true } } as any);
      assert.equal(bodies.length, 2, 'reaproveitou último passe sem chamar HTTP');
      await waitFor(() => ctx._emitted.some((e) => e.port === 'out_stream' && (e.payload as any)?.final === true && (e.payload as any)?.text === 'olá meu amigo'), 2000);
      assert.ok(!ctx._emitted.some((e) => e.port === 'out_txt'));
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('interrupt aborta sem final e incrementa contador', async () => {
    let release: (() => void) | null = null;
    const srv = await httpServer((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"par"}}]}\n\n');
      release = () => { res.write('data: [DONE]\n\n'); res.end(); };
      setTimeout(() => release?.(), 2000);
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'm', targetLanguage: 'Portuguese' });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      const p = node.onInput('in_txt', { seq: 1, ts: 1, payload: 'hello' } as any);
      await waitFor(() => release !== null, 3000);
      node.onControl?.({ kind: 'interrupt', scope: 'node' } as any);
      release?.();
      await p;
      assert.ok(!ctx._emitted.some((e) => e.port === 'out_txt'));
      assert.equal(ctx._counters['translate.llm.interrupted'], 1);
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('translategemma: auto-detecta sourceLanguage (<1ms) e envia content estruturado sem system role', async () => {
    const bodies: any[] = [];
    const srv = await httpServer((_req, body, res) => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Hello world"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'mlx-community/translategemma-4b-it-4bit', sourceLanguage: '', targetLanguage: 'English' });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in_txt', { seq: 1, ts: 1, payload: 'Olá, não está tudo bem com você?' } as any);
      await waitFor(() => ctx._emitted.some((e) => e.port === 'out_txt'), 3000);
      assert.equal(bodies[0].messages.length, 1);
      assert.equal(bodies[0].messages[0].role, 'user');
      assert.deepEqual(bodies[0].messages[0].content, [
        { type: 'text', source_lang_code: 'pt', target_lang_code: 'en', text: 'Olá, não está tudo bem com você?' },
      ]);
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('hy-mt: usa prompt direto sem system; temperature=0 omite top_p/top_k e mantém repetition_penalty=1.05', async () => {
    const bodies: any[] = [];
    const srv = await httpServer((_req, body, res) => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Olá mundo"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      // temperature default (0): omite top_p e top_k
      const ctx = makeCtx({ baseUrl: srv.url, model: 'mlx-community/Hy-MT2-1.8B-8bit', sourceLanguage: '', targetLanguage: 'Portuguese' });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in_txt', { seq: 1, ts: 1, payload: 'Hello world' } as any);
      await waitFor(() => ctx._emitted.some((e) => e.port === 'out_txt'), 3000);
      assert.equal(bodies[0].messages.length, 1);
      assert.equal(bodies[0].messages[0].role, 'user');
      assert.equal(bodies[0].messages[0].content, 'Translate the following text into Portuguese. Note that you should only output the translated result without any additional explanation:\n\nHello world');
      assert.equal(bodies[0].top_p, undefined);
      assert.equal(bodies[0].top_k, undefined);
      assert.equal(bodies[0].repetition_penalty, 1.05);
      await node.stop('done');

      // temperature != 0: inclui top_p=0.6 e top_k=20
      const ctx2 = makeCtx({ baseUrl: srv.url, model: 'mlx-community/Hy-MT3-1.8B-MLX-4bit', sourceLanguage: '', targetLanguage: 'Portuguese', temperature: 0.3 });
      const node2 = translateLlm.create(ctx2) as NodeRuntime;
      await node2.start();
      await node2.onInput('in_txt', { seq: 2, ts: 2, payload: 'Hello world' } as any);
      await waitFor(() => ctx2._emitted.some((e) => e.port === 'out_txt'), 3000);
      assert.equal(bodies[1].top_p, 0.6);
      assert.equal(bodies[1].top_k, 20);
      assert.equal(bodies[1].repetition_penalty, 1.05);
      await node2.stop('done');
    } finally { await srv.close(); }
  });

  test('DEFAULT_MODEL é Hy-MT3-1.8B-MLX-4bit quando model é omitido', async () => {
    const bodies: any[] = [];
    const srv = await httpServer((_req, body, res) => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Olá"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, targetLanguage: 'Portuguese' });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in_txt', { seq: 1, ts: 1, payload: 'Hello' } as any);
      await waitFor(() => ctx._emitted.some((e) => e.port === 'out_txt'), 3000);
      assert.equal(bodies[0].model, 'Hy-MT3-1.8B-MLX-4bit');
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('stripNgramLoop normaliza pontuação antes de comparar n-gramas', () => {
    assert.equal(
      stripNgramLoop('eu acho que, eu acho que! eu acho que.'),
      'eu acho que,',
    );
    assert.equal(
      stripNgramLoop('Prefixo bom. Repete isto aqui, repete isto aqui; repete isto aqui!'),
      'Prefixo bom. Repete isto aqui,',
    );
    assert.equal(
      stripNgramLoop('Frase normal sem nenhum loop repetido aqui.'),
      'Frase normal sem nenhum loop repetido aqui.',
    );
  });

  test('in_stream: janela longa (>=28 palavras) fatia na última cláusula após >=10 palavras ou na palavra 20', async () => {
    const bodies: any[] = [];
    const srv = await httpServer((_req, body, res) => {
      const parsed = JSON.parse(body);
      bodies.push(parsed);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'traduzido' } }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      // Caso 1: com vírgula após >=10 palavras
      const ctx1 = makeCtx({ baseUrl: srv.url, model: 'm', sourceLanguage: 'English', targetLanguage: 'Portuguese', waitK: 3, minIntervalMs: 0 });
      const node1 = translateLlm.create(ctx1) as NodeRuntime;
      await node1.start();
      const withComma =
        'one two three four five six seven eight nine ten eleven twelve, thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone twentytwo twentythree twentyfour twentyfive twentysix twentyseven twentyeight';
      await node1.onInput('in_stream', { seq: 1, ts: 1, payload: { text: withComma, final: false } } as any);
      await waitFor(() => ctx1._emitted.some((e) => e.port === 'out_stream' && (e.payload as any)?.final === true), 2000);
      assert.ok(bodies.some((b) => String(b.messages.at(-1).content).endsWith('ten eleven twelve,')));
      await node1.stop('done');

      // Caso 2: sem pontuação -> fatia na palavra 20
      bodies.length = 0;
      const ctx2 = makeCtx({ baseUrl: srv.url, model: 'm', sourceLanguage: 'English', targetLanguage: 'Portuguese', waitK: 3, minIntervalMs: 0 });
      const node2 = translateLlm.create(ctx2) as NodeRuntime;
      await node2.start();
      const words29 = Array.from({ length: 29 }, (_, idx) => `w${idx + 1}`).join(' ');
      await node2.onInput('in_stream', { seq: 1, ts: 1, payload: { text: words29, final: false } } as any);
      await waitFor(() => ctx2._emitted.some((e) => e.port === 'out_stream' && (e.payload as any)?.final === true), 2000);
      assert.ok(bodies.some((b) => String(b.messages.at(-1).content).endsWith('w19 w20')));
      await node2.stop('done');
    } finally { await srv.close(); }
  });

  test('in_stream: final igual ao parcial em voo aguarda inFlightPromise e reutiliza sem segunda chamada; parcial limita max_tokens a 160', async () => {
    const bodies: any[] = [];
    let releaseFirst: (() => void) | null = null;
    const srv = await httpServer((_req, body, res) => {
      bodies.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"tradução em voo"}}]}\n\n');
      releaseFirst = () => {
        res.write('data: [DONE]\n\n');
        res.end();
      };
    });
    try {
      const ctx = makeCtx({ baseUrl: srv.url, model: 'm', sourceLanguage: 'English', targetLanguage: 'Portuguese', waitK: 3, maxTokens: 256 });
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();

      const longSrc = Array.from({ length: 25 }, (_, i) => `word${i}abcdef`).join(' '); // >200 chars -> dynamicMaxTokens > 160
      await node.onInput('in_stream', { seq: 1, ts: 1, payload: { text: longSrc, final: false } } as any);
      await waitFor(() => releaseFirst !== null, 2000);
      assert.equal(bodies.length, 1);
      assert.equal(bodies[0].max_tokens, 160);

      // Chega final com o mesmo texto enquanto a parcial ainda está em voo
      const finalPromise = node.onInput('in_stream', { seq: 2, ts: 2, payload: { text: longSrc, final: true } } as any);
      await delay(20);
      releaseFirst!();
      await finalPromise;

      assert.equal(bodies.length, 1, 'deveria aguardar e reutilizar a chamada em voo sem abrir segunda requisição');
      assert.ok(ctx._emitted.some((e) => e.port === 'out_stream' && (e.payload as any)?.final === true && (e.payload as any)?.text === 'tradução em voo'));
      await node.stop('done');
    } finally { await srv.close(); }
  });

  test('in_stream: emite deltas parciais em out_stream e onCaption durante onToken antes do fim do SSE', async () => {
    let streamClosed = false;
    let release: (() => void) | null = null;
    const captions: Array<{ text: string; final: boolean; trace?: unknown }> = [];
    const srv = await httpServer((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Olá"}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"content":" mundo"}}]}\n\n');
      }, 20);
      release = () => {
        streamClosed = true;
        res.write('data: [DONE]\n\n');
        res.end();
      };
    });
    try {
      const ctx = makeCtx(
        { baseUrl: srv.url, model: 'm', sourceLanguage: 'English', targetLanguage: 'Portuguese', waitK: 3, minIntervalMs: 0 },
        { __onCaption: (ev: { text: string; final: boolean; trace?: unknown }) => captions.push(ev) },
      );
      const node = translateLlm.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in_stream', {
        seq: 1,
        ts: 1,
        payload: { text: 'hello world today', final: false },
        meta: { trace: { turnId: 't-stream' } },
      } as any);

      await waitFor(() => captions.some((c) => c.text === 'Olá mundo' && c.final === false), 2000);
      assert.equal(streamClosed, false, 'deve emitir antes do fim do stream SSE');

      const outStreams = ctx._emitted.filter((e) => e.port === 'out_stream').map((e) => e.payload as any);
      const outMetas = ctx._emitted.filter((e) => e.port === 'out_stream').map((e) => e.opts?.meta as any);
      assert.ok(outStreams.some((p) => p.text === 'Olá' && p.final === false), 'deve emitir out_stream parcial "Olá"');
      assert.ok(outStreams.some((p) => p.text === 'Olá mundo' && p.final === false), 'deve emitir out_stream parcial "Olá mundo"');
      assert.ok(outMetas.every((m) => m?.targetLanguage === 'Portuguese'), 'parciais out_stream devem carregar meta.targetLanguage');
      assert.ok(captions.some((c) => c.text === 'Olá' && c.final === false), 'deve emitir onCaption parcial "Olá"');
      assert.ok(captions.some((c) => c.text === 'Olá mundo' && c.final === false), 'deve emitir onCaption parcial "Olá mundo"');

      release!();
      await delay(50);
      await node.stop('done');
    } finally { await srv.close(); }
  });
});
