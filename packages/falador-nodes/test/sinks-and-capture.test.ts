/**
 * sinks-and-capture.test.ts — cobertura de out.speech, sink.playback e capture.
 * Zero deps externas; servidores/processos fake locais.
 */
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { captureInput, outSpeech, sinkPlayback } from '../src/index.ts';
import type { NodeCtx, NodeRuntime } from '../../falador-graph/src/index.ts';

type AnyCtx = NodeCtx & {
  _emitted: Array<{ port: string; payload: unknown; opts?: unknown }>;
  _logs: Array<{ level: string; msg: string }>;
  _counters: Record<string, number>;
  _timers: Record<string, number[]>;
};

function makeCtx(params: Record<string, unknown>, bindings: Record<string, unknown> = {}): AnyCtx {
  const emitted: Array<{ port: string; payload: unknown; opts?: unknown }> = [];
  const logs: Array<{ level: string; msg: string }> = [];
  const counters: Record<string, number> = {};
  const timers: Record<string, number[]> = {};
  const ac = new AbortController();
  return {
    id: 'test-node',
    params,
    bindings,
    signal: ac.signal,
    _emitted: emitted,
    _logs: logs,
    _counters: counters,
    _timers: timers,
    emit: async (port: string, payload: unknown, opts?: unknown) => {
      emitted.push({ port, payload, opts });
    },
    emitControl: () => {},
    isCancelled: () => false,
    metrics: {
      counter: (name: string, delta = 1) => { counters[name] = (counters[name] ?? 0) + delta; },
      timer: (name: string, ms: number) => { (timers[name] ??= []).push(ms); },
    },
    log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => { logs.push({ level, msg }); },
  } as unknown as AnyCtx;
}

function wavPayload(bytes = 64): { format: 'wav'; sampleRateHz: number; data: Uint8Array } {
  return { format: 'wav', sampleRateHz: 24000, data: new Uint8Array(bytes).fill(1) };
}

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await delay(20);
  }
}

function fakePlayerScript(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'falador-player-'));
  const p = join(dir, 'player.sh');
  writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(p, 0o755);
  return p;
}

// ---- out.speech ------------------------------------------------------------

describe('out.speech', () => {
  test('valida params (model, voice, playbackRate)', () => {
    assert.ok(outSpeech.validateParams!({ model: 123 }).some((e) => e.path === 'params.model'));
    assert.ok(outSpeech.validateParams!({ voice: 123 }).some((e) => e.path === 'params.voice'));
    assert.ok(outSpeech.validateParams!({ playbackRate: 0 }).some((e) => e.path === 'params.playbackRate'));
    assert.ok(outSpeech.validateParams!({ playbackRate: -1 }).some((e) => e.path === 'params.playbackRate'));
    assert.ok(outSpeech.validateParams!({ ttsSpeed: 0 }).some((e) => e.path === 'params.ttsSpeed'));
    assert.ok(outSpeech.validateParams!({ ttsSpeed: -1 }).some((e) => e.path === 'params.ttsSpeed'));
    assert.equal(
      outSpeech.validateParams!({
        model: 'LiquidAI--LFM3-Audio-2B-MLX-8bit',
        voice: 'female',
        playbackRate: 1.25,
        ttsSpeed: 1.1,
      }).length,
      0,
    );
    assert.ok(captureInput.validateParams!({ isDefault: 'no' }).some((e) => e.path === 'params.isDefault'));
    assert.equal(captureInput.validateParams!({ backend: 'sck', isDefault: true }).length, 0);
  });

  test('in_stream: espera a pontuação e fala a frase inteira (não fatia em 5 palavras)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-speech-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const spoken: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        spoken.push(JSON.parse(body).text);
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(4800, 7));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({
      ttsUrl: `http://127.0.0.1:${port}`,
      voice: 'male',
      playbackRate: 1,
      player: fakePlayer,
      targetLanguage: 'English',
    });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();

    const partial = 'This is a translated sentence without punctuation';
    await node.onInput('in_stream', { seq: 1, ts: 1, payload: { text: partial, committed: partial, draft: '', final: false } } as any);
    await delay(80);
    assert.deepEqual(spoken, [], 'sem pontuação não deveria falar 5 palavras soltas');

    const withComma = `${partial}, and it keeps going here`;
    await node.onInput('in_stream', { seq: 2, ts: 2, payload: { text: withComma, committed: withComma, draft: '', final: false } } as any);
    await waitFor(() => spoken.length >= 1, 2000);
    assert.equal(spoken.length, 1);
    assert.equal(
      spoken[0],
      `${partial},`,
      'fala a cláusula até a pontuação de uma vez, não em pedaços de 5 palavras',
    );

    await node.stop('done');
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_stream: cauda curta sem pontuacao fica retida e entra na fala seguinte (nada de "Because" sozinho)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-tail-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string }> = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, player: fakePlayer, speakMinTailWords: 4 });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();

    // Turno fecha com 2 palavras SEM pontuacao (caso real do log: "Because").
    await node.onInput('in_stream', { seq: 1, ts: 1, payload: { text: 'Because', final: true } } as any);
    await delay(80);
    assert.equal(ttsBodies.length, 0, 'cauda curta sem pontuacao nao vira fala isolada');

    // Proximo turno chega: a cauda entra na frente da frase.
    await node.onInput('in_stream', {
      seq: 2, ts: 2, payload: { text: 'o jogo foi dif\u00edcil. \u00c9 isso.', committed: 'o jogo foi dif\u00edcil.', final: true },
    } as any);
    await waitFor(() => ttsBodies.length >= 1, 3000);
    await node.stop('done');
    srv.close();

    const spoken = ttsBodies.map((b) => b.text).join(' | ');
    assert.ok(spoken.startsWith('Because o jogo foi'), `cauda mesclada na proxima fala (recebido: ${spoken})`);
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_txt: detecta idioma e sintetiza/toca em streaming sem emitir legenda', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-speech-'));
    const fakePlayer = join(dir, 'play.sh');
    const playedPcm = join(dir, 'played.pcm');
    const playedArgs = join(dir, 'args.txt');
    writeFileSync(
      fakePlayer,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${playedArgs}"\ncat > "${playedPcm}"\nexit 0\n`,
    );
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string; language: string; voice: string }> = [];
    const paths: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      paths.push(req.url ?? '');
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(4800, 7));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({
      ttsUrl: `http://127.0.0.1:${port}`,
      voice: 'male',
      targetLanguage: 'English',
      playbackRate: 1.25,
      player: fakePlayer,
    });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'Hello world from falador', final: true } } as any);
    await node.stop('done');
    srv.close();

    assert.deepEqual(paths, ['/tts-stream']);
    assert.equal(ttsBodies.length, 1);
    assert.deepEqual(ttsBodies[0], { text: 'Hello world from falador', language: 'English', voice: 'male', sample_rate: 24000, speed: 1 });
    assert.equal(readFileSync(playedPcm).length, 4800);
    const args = readFileSync(playedArgs, 'utf-8').trim().split('\n');
    assert.ok(args.join(' ').includes('atempo=1.25'));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('fala:')));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('playback ok')));
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_txt: detecta idioma e sintetiza/toca em streaming sem emitir legenda', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-speech-'));
    const fakePlayer = join(dir, 'play.sh');
    const playedPcm = join(dir, 'played.pcm');
    const playedArgs = join(dir, 'args.txt');
    writeFileSync(
      fakePlayer,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${playedArgs}"\ncat > "${playedPcm}"\nexit 0\n`,
    );
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string; language: string; voice: string }> = [];
    const paths: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      paths.push(req.url ?? '');
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(4800, 7));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({
      ttsUrl: `http://127.0.0.1:${port}`,
      voice: 'male',
      targetLanguage: 'English',
      playbackRate: 1.25,
      player: fakePlayer,
    });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'Hello world from falador', final: true } } as any);
    await node.stop('done');
    srv.close();

    assert.deepEqual(paths, ['/tts-stream']);
    assert.equal(ttsBodies.length, 1);
    assert.deepEqual(ttsBodies[0], { text: 'Hello world from falador', language: 'English', voice: 'male', sample_rate: 24000, speed: 1 });
    assert.equal(readFileSync(playedPcm).length, 4800);
    const args = readFileSync(playedArgs, 'utf-8').trim().split('\n');
    assert.ok(args.join(' ').includes('atempo=1.25'));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('fala:')));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('playback ok')));
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_txt: detecta idioma e sintetiza/toca em streaming sem emitir legenda', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-speech-'));
    const fakePlayer = join(dir, 'play.sh');
    const playedPcm = join(dir, 'played.pcm');
    const playedArgs = join(dir, 'args.txt');
    writeFileSync(
      fakePlayer,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${playedArgs}"\ncat > "${playedPcm}"\nexit 0\n`,
    );
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string; language: string; voice: string }> = [];
    const paths: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      paths.push(req.url ?? '');
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(4800, 7));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({
      ttsUrl: `http://127.0.0.1:${port}`,
      voice: 'male',
      targetLanguage: 'English',
      playbackRate: 1.25,
      player: fakePlayer,
    });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'Hello world from falador', final: true } } as any);
    await node.stop('done');
    srv.close();

    assert.deepEqual(paths, ['/tts-stream']);
    assert.equal(ttsBodies.length, 1);
    assert.deepEqual(ttsBodies[0], { text: 'Hello world from falador', language: 'English', voice: 'male', sample_rate: 24000, speed: 1 });
    assert.equal(readFileSync(playedPcm).length, 4800);
    const args = readFileSync(playedArgs, 'utf-8').trim().split('\n');
    assert.ok(args.join(' ').includes('atempo=1.25'));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('fala:')));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('playback ok')));
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_txt: detecta idioma e sintetiza/toca em streaming sem emitir legenda', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-speech-'));
    const fakePlayer = join(dir, 'play.sh');
    const playedPcm = join(dir, 'played.pcm');
    const playedArgs = join(dir, 'args.txt');
    writeFileSync(
      fakePlayer,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${playedArgs}"\ncat > "${playedPcm}"\nexit 0\n`,
    );
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string; language: string; voice: string }> = [];
    const paths: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      paths.push(req.url ?? '');
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(4800, 7));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({
      ttsUrl: `http://127.0.0.1:${port}`,
      voice: 'male',
      targetLanguage: 'English',
      playbackRate: 1.25,
      player: fakePlayer,
    });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'Hello world from falador', final: true } } as any);
    await node.stop('done');
    srv.close();

    assert.deepEqual(paths, ['/tts-stream']);
    assert.equal(ttsBodies.length, 1);
    assert.deepEqual(ttsBodies[0], { text: 'Hello world from falador', language: 'English', voice: 'male', sample_rate: 24000, speed: 1 });
    assert.equal(readFileSync(playedPcm).length, 4800);
    const args = readFileSync(playedArgs, 'utf-8').trim().split('\n');
    assert.ok(args.join(' ').includes('atempo=1.25'));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('fala:')));
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('playback ok')));
    rmSync(dir, { recursive: true, force: true });
  });

  test('watchdog: cláusula com áudio demais é abortada e a fila segue (nada de travar a fala)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-watchdog-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n');
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string }> = [];
    // Servidor que NUNCA termina o corpo: simula a frase sem EOS (medido: 154 s de áudio).
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        if (ttsBodies.length > 1) {
          // Segunda cláusula é normal: prova que a fila voltou a andar.
          res.end(Buffer.alloc(4800, 3));
          return;
        }
        const chunk = Buffer.alloc(48000, 3); // 1 s de PCM por chunk
        const push = () => {
          if (res.writableEnded || res.destroyed) return;
          res.write(chunk);
          setTimeout(push, 5);
        };
        push();
        res.on('close', () => { /* cliente abortou (watchdog) */ });
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({
      ttsUrl: `http://127.0.0.1:${port}`,
      voice: 'male',
      targetLanguage: 'English',
      maxQueue: 2,
      maxClauseSec: 1, // teto curto para o teste
      player: fakePlayer,
    });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();

    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'Frase sem fim que nunca termina', final: true } } as any);
    await waitFor(() => (ctx._counters['out.speech.clause_aborted'] ?? 0) >= 1, 5000);
    // Depois de abortar, a fila precisa voltar a andar: a segunda frase é sintetizada.
    await node.onInput('in_txt', { seq: 2, ts: 2, payload: { text: 'Segunda frase', final: true } } as any);
    await waitFor(() => ttsBodies.length >= 2, 5000);

    await node.stop('done');
    srv.close();

    assert.equal(ctx._counters['out.speech.clause_aborted'], 1);
    assert.ok(
      ctx._logs.some((l) => l.level === 'warn' && l.msg.includes('cláusula longa demais')),
      'loga a cláusula abortada',
    );
    assert.ok(ttsBodies.some((b) => b.text === 'Segunda frase'), 'a fala seguinte não é descartada');
    assert.ok(
      ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('playback ok')),
      'a cláusula seguinte toca normalmente (fila liberada)',
    );
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_stream: ignora parciais mutáveis (final: false sem committed) e fala cláusulas estabilizadas + sentença final', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-clause-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string; language: string }> = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, player: fakePlayer });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_stream', {
      seq: 1,
      ts: 1,
      payload: { text: 'Olá tudo bem', final: false },
    } as any);
    await delay(60);
    assert.equal(ttsBodies.length, 0, 'parcial mutável sem committed não deve disparar TTS');
    await node.onInput('in_stream', {
      seq: 2,
      ts: 2,
      payload: { text: 'Olá tudo bem com você? Agora vamos', committed: 'Olá tudo bem com você?', final: false },
    } as any);
    await waitFor(() => ttsBodies.length >= 1, 2000);
    await node.onInput('in_stream', {
      seq: 3,
      ts: 3,
      payload: { text: 'Olá tudo bem com você? Agora vamos continuar.', final: true },
    } as any);
    await waitFor(() => ttsBodies.length >= 2, 2000);
    await node.stop('done');
    srv.close();

    assert.deepEqual(
      ttsBodies.map((b) => b.text),
      ['Olá tudo bem com você?', 'Agora vamos continuar.'],
    );
    assert.equal(ttsBodies[0].language, 'Portuguese');
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_stream: estabiliza idioma English e não vaza estado entre turnos finais', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-lcp-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<{ text: string; language: string }> = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    // Turno A
    await node.onInput('in_stream', {
      seq: 1,
      ts: 1,
      payload: {
        text: 'Also, offer this transparency because buyers want clarity.',
        final: true,
      },
    } as any);
    await waitFor(() => ttsBodies.length >= 1, 2000);
    // Turno B começando com as mesmas palavras iniciais (frase diferente, não pode ser bloqueada)
    await node.onInput('in_stream', {
      seq: 2,
      ts: 2,
      payload: {
        text: 'Also, offer this transparency on the next step for you.',
        final: true,
      },
    } as any);
    await waitFor(() => ttsBodies.length >= 2, 2000);
    await node.stop('done');
    srv.close();

    assert.deepEqual(ttsBodies.map((b) => b.text), [
      'Also, offer this transparency because buyers want clarity.',
      'Also, offer this transparency on the next step for you.',
    ]);
    assert.deepEqual(ttsBodies.map((b) => b.language), ['English', 'English']);
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_stream: deduplica cláusula recente quando re-tradução muda palavra inicial ("According..." vs "And according...")', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-dedup-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsTexts: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsTexts.push(JSON.parse(body).text);
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_stream', {
      seq: 1,
      ts: 1,
      payload: { text: 'According to Fedor,', committed: 'According to Fedor,', final: true },
    } as any);
    await waitFor(() => ttsTexts.length >= 1, 2000);
    await node.onInput('in_stream', {
      seq: 2,
      ts: 2,
      payload: {
        text: 'And according to Fedor,',
        committed: 'And according to Fedor,',
        final: true,
      },
    } as any);
    await node.onInput('in_stream', {
      seq: 3,
      ts: 3,
      payload: {
        text: 'because combustion engines had worse performance back then.',
        committed: 'because combustion engines had worse performance back then.',
        final: true,
      },
    } as any);
    await waitFor(() => ttsTexts.length >= 2, 2000);
    await node.stop('done');
    srv.close();

    assert.deepEqual(ttsTexts, [
      'According to Fedor,',
      'because combustion engines had worse performance back then.',
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_stream: bloco multi-sentença deduplica apenas a sentença já falada e fala a nova', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-multisent-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsTexts: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsTexts.push(JSON.parse(body).text);
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_stream', {
      seq: 1,
      ts: 1,
      payload: { text: 'What do you mean by that?', final: true },
      meta: { targetLanguage: 'English' },
    } as any);
    await waitFor(() => ttsTexts.length >= 1, 2000);
    await node.onInput('in_stream', {
      seq: 2,
      ts: 2,
      payload: { text: 'What do you mean by that? Sometimes you realize the truth.', final: true },
      meta: { targetLanguage: 'English' },
    } as any);
    await waitFor(() => ttsTexts.length >= 2, 2000);
    await node.stop('done');
    srv.close();

    assert.deepEqual(ttsTexts, [
      'What do you mean by that?',
      'Sometimes you realize the truth.',
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  test('começa a tocar ANTES do fim da síntese (PCM por chunk)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-stream-'));
    const fakePlayer = join(dir, 'play.sh');
    const playedPcm = join(dir, 'played.pcm');
    writeFileSync(fakePlayer, `#!/bin/sh\ncat > "${playedPcm}"\nexit 0\n`);
    chmodSync(fakePlayer, 0o755);

    let ended = false;
    const srv = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
      res.write(Buffer.alloc(4800, 1));
      setTimeout(() => {
        res.write(Buffer.alloc(4800, 2));
        res.end();
        ended = true;
      }, 1200);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'fala longa', final: true } } as any);
    await delay(800);
    const midBytes = existsSync(playedPcm) ? readFileSync(playedPcm).length : 0;
    const endedMid = ended;
    await node.stop('done');
    srv.close();
    assert.equal(endedMid, false, 'síntese ainda não terminou no meio da checagem');
    assert.equal(midBytes, 4800, 'player deve ter recebido o 1º chunk antes do fim da síntese');
    assert.equal(ended, true);
    assert.ok((ctx._timers['out.speech.ttft.ms']?.length ?? 0) >= 1);
    rmSync(dir, { recursive: true, force: true });
  });

  test('interrupt cancela playback em curso e encerra limpo no stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-int-'));
    const fakePlayer = join(dir, 'slow-play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\nsleep 10\n');
    chmodSync(fakePlayer, 0o755);

    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
      res.end(Buffer.alloc(9600, 3));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'falando longo', final: true } } as any);
    await delay(120);
    node.onControl!({ kind: 'interrupt', sourceNode: 'asr' });
    await node.stop('done');
    srv.close();
    assert.equal(ctx._counters['out.speech.interrupted'], 1);
    rmSync(dir, { recursive: true, force: true });
  });

  test('mute de áudio da janela (__isAudioMuted + __registerAudioMuteListener): suprime fala, corta player ao vivo e retoma ao desmutar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-mute-'));
    const pidFile = join(dir, 'pid');
    const playedCountFile = join(dir, 'played-count');
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(
      fakePlayer,
      `#!/bin/sh\nif [ ! -f "${pidFile}" ]; then\n  echo $$ > "${pidFile}"\n  sleep 30\n  exit 0\nfi\ndd bs=4800 count=1 of=/dev/null 2>/dev/null\necho ok >> "${playedCountFile}"\ncat > /dev/null\nexit 0\n`,
      { mode: 0o755 },
    );
    chmodSync(fakePlayer, 0o755);

    const ttsTexts: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsTexts.push(JSON.parse(body).text);
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(4800, 5));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    let muted = true;
    const listeners = new Set<(m: boolean) => void>();
    let unsubCalled = 0;
    const setMuted = (val: boolean) => {
      muted = val;
      for (const fn of [...listeners]) fn(muted);
    };

    const ctx = makeCtx(
      { ttsUrl: `http://127.0.0.1:${port}`, player: fakePlayer },
      {
        __isAudioMuted: () => muted,
        __registerAudioMuteListener: (fn: (m: boolean) => void) => {
          listeners.add(fn);
          return () => {
            unsubCalled += 1;
            listeners.delete(fn);
          };
        },
      },
    );

    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();

    setMuted(true);
    await node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'mutado final', final: true } } as any);
    await delay(80);
    assert.equal(ttsTexts.length, 0, 'enquanto mutado não deve chamar /tts-stream');

    setMuted(false);
    await node.onInput('in_txt', { seq: 2, ts: 2, payload: { text: 'falando ao vivo', final: true } } as any);
    await waitFor(() => existsSync(pidFile), 3000);
    const pid = Number(readFileSync(pidFile, 'utf-8').trim());
    assert.ok(pid > 0);
    assert.deepEqual(ttsTexts, ['falando ao vivo']);

    setMuted(true);
    await waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, 3000);

    await node.onInput('in_txt', { seq: 3, ts: 3, payload: { text: 'silenciado de novo', final: true } } as any);
    await delay(60);
    assert.equal(ttsTexts.length, 1);

    setMuted(false);
    await node.onInput('in_txt', { seq: 4, ts: 4, payload: { text: 'voltou a falar', final: true } } as any);
    await waitFor(() => existsSync(playedCountFile), 3000);

    await node.stop('done');
    srv.close();

    assert.deepEqual(ttsTexts, ['falando ao vivo', 'voltou a falar']);
    assert.equal(unsubCalled, 1, 'stop() deve desregistrar o listener de mute');
    assert.equal(listeners.size, 0);
    rmSync(dir, { recursive: true, force: true });
  });

  test('in_stream: parcial sem committed emite onCaption imediatamente sem disparar TTS', async () => {
    const ttsBodies: unknown[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const captions: Array<{ text: string; final: boolean; trace?: unknown }> = [];
    const ctx = makeCtx(
      { ttsUrl: `http://127.0.0.1:${port}` },
      { __onCaption: (c: { text: string; final: boolean; trace?: unknown }) => captions.push(c) },
    );
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();

    await node.onInput('in_stream', {
      seq: 1,
      ts: 1,
      payload: { text: 'Olá', draft: 'Olá', final: false },
      meta: { trace: { turnId: 't1' } },
    } as any);
    await node.onInput('in_stream', {
      seq: 2,
      ts: 2,
      payload: { text: 'Olá mundo', draft: 'Olá mundo', final: false },
      meta: { trace: { turnId: 't1' } },
    } as any);
    await delay(60);

    assert.deepEqual(captions, [
      { text: 'Olá', final: false, trace: { turnId: 't1' } },
      { text: 'Olá mundo', final: false, trace: { turnId: 't1' } },
    ]);
    assert.equal(ttsBodies.length, 0, 'não deve sintetizar/tocar áudio sem committed');

    await node.stop('done');
    srv.close();
  });

  test('in_stream: drainCommittedClause fatia ao acumular >= 8 palavras sem pontuação', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-8w-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const spoken: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        spoken.push(JSON.parse(body).text);
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as { port: number }).port;

    const ctx = makeCtx({
      ttsUrl: `http://127.0.0.1:${port}`,
      player: fakePlayer,
      targetLanguage: 'English',
    });
    const node = outSpeech.create(ctx) as NodeRuntime;
    await node.start();

    const eightWords = 'One two three four five six seven eight';
    await node.onInput('in_stream', {
      seq: 1,
      ts: 1,
      payload: { text: eightWords, committed: eightWords, draft: '', final: false },
    } as any);
    await waitFor(() => spoken.length >= 1, 2000);
    assert.deepEqual(spoken, [eightWords]);

    await node.stop('done');
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---- sink.playback ---------------------------------------------------------

describe('sink.playback', () => {
  test('valida params', () => {
    assert.ok(sinkPlayback.validateParams!({ player: 1 }).some((e) => e.path === 'params.player'));
    assert.ok(sinkPlayback.validateParams!({ muted: 'x' }).some((e) => e.path === 'params.muted'));
    assert.ok(sinkPlayback.validateParams!({ maxQueue: 0 }).some((e) => e.path === 'params.maxQueue'));
    assert.ok(sinkPlayback.validateParams!({ playbackRate: 0 }).some((e) => e.path === 'params.playbackRate'));
    assert.equal(sinkPlayback.validateParams!({ player: '/bin/true', maxQueue: 2, muted: false, playbackRate: 1.2 }).length, 0);
  });

  test('toca WAV com player fake, registra timer e limpa temp', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-play-'));
    const marker = join(dir, 'played');
    const player = fakePlayerScript(`echo played >> "${marker}"; exit 0`);
    const ctx = makeCtx({ player, maxQueue: 4 });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any);
    await waitFor(() => existsSync(marker), 3000);
    await node.stop('done');
    assert.ok(existsSync(marker), 'player deve ter sido chamado');
    assert.ok((ctx._timers['sink.playback.ms']?.length ?? 0) >= 1);
    assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.includes('playback ok')));
    rmSync(dir, { recursive: true, force: true });
  });

  test('muted ignora input sem spawnar player', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-play-'));
    const marker = join(dir, 'played');
    const player = fakePlayerScript(`echo played >> "${marker}"`);
    const ctx = makeCtx({ player, muted: true });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any);
    await node.stop('done');
    assert.ok(!existsSync(marker));
    rmSync(dir, { recursive: true, force: true });
  });

  test('payload inválido é descartado com warn', async () => {
    const ctx = makeCtx({ player: '/usr/bin/true' });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: { format: 'mp3', data: new Uint8Array(2) } } as any);
    await node.onInput('in', { seq: 2, ts: 2, payload: 'not-audio' } as any);
    await node.onInput('in', { seq: 3, ts: 3, control: true, payload: { kind: 'interrupt' } } as any);
    await node.stop('done');
    const warns = ctx._logs.filter((l) => l.level === 'warn' && l.msg.includes('descartado'));
    assert.equal(warns.length, 2);
  });

  test('maxQueue ao vivo: descarta backlog pendente antigo e mantém o mais recente', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-play-'));
    const marker = join(dir, 'count');
    // player lento para manter fila ocupada; maxQueue=2 => 1 tocando + 1 pendente
    const player = fakePlayerScript(`echo 1 >> "${marker}"; sleep 0.25; exit 0`);
    const ctx = makeCtx({ player, maxQueue: 2 });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any); // toca
    await node.onInput('in', { seq: 2, ts: 2, payload: wavPayload() } as any); // pendente
    await node.onInput('in', { seq: 3, ts: 3, payload: wavPayload() } as any); // derruba seq2, fica pendente
    await waitFor(() => (ctx._counters['sink.playback.dropped'] ?? 0) >= 1, 2000);
    await waitFor(() => existsSync(marker), 3000);
    await node.stop('done');
    assert.ok((ctx._counters['sink.playback.dropped'] ?? 0) >= 1);
    assert.ok(ctx._logs.some((l) => l.level === 'warn' && (l.msg.includes('mais recente') || l.msg.includes('backlog antigo descartado'))));
    const lines = readFileSync(marker, 'utf-8').trim().split('\n').filter(Boolean).length;
    assert.ok(lines >= 1 && lines <= 2, `esperava 1-2 reproduções (atual+mais recente), veio ${lines}`);
    rmSync(dir, { recursive: true, force: true });
  });

  test('playbackRate é passado ao afplay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-play-rate-'));
    const argsFile = join(dir, 'args.txt');
    const player = fakePlayerScript(`echo "$@" > "${argsFile}"; exit 0`);
    const ctx = makeCtx({ player, maxQueue: 4, playbackRate: 1.25 });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any);
    await waitFor(() => existsSync(argsFile), 3000);
    await node.stop('done');
    const args = readFileSync(argsFile, 'utf-8');
    assert.match(args, /-r 1\.25/);
    assert.match(args, /-q 1/);
    rmSync(dir, { recursive: true, force: true });
  });

  test('erro do player loga error e não trava stop', async () => {
    const player = fakePlayerScript('exit 7');
    const ctx = makeCtx({ player, maxQueue: 4 });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any);
    await waitFor(() => ctx._logs.some((l) => l.level === 'error' && l.msg.includes('afplay exit')), 3000);
    await node.stop('done');
    assert.ok(ctx._logs.some((l) => l.level === 'error' && l.msg.includes('afplay exit 7')));
  });

  test('interrupt mata o child ativo e incrementa sink.playback.interrupted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-play-'));
    const pidFile = join(dir, 'pid');
    const player = fakePlayerScript(`echo $$ > "${pidFile}"; sleep 30`);
    const ctx = makeCtx({ player, maxQueue: 4 });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any);
    await waitFor(() => existsSync(pidFile), 2000);
    const pid = Number(readFileSync(pidFile, 'utf-8').trim());
    assert.ok(pid > 0);
    node.onControl?.({ kind: 'interrupt', scope: 'node', reason: 'test' } as any);
    await waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, 3000);
    assert.equal(ctx._counters['sink.playback.interrupted'], 1);
    await node.stop('done');
    rmSync(dir, { recursive: true, force: true });
  });

  test('stop() aguarda fala em curso antes de limpar temp dir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-play-'));
    const started = join(dir, 'started');
    const player = fakePlayerScript(`echo 1 > "${started}"; sleep 0.3; exit 0`);
    const ctx = makeCtx({ player, maxQueue: 4 });
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any);
    await waitFor(() => existsSync(started), 2000);
    const t0 = Date.now();
    await node.stop('done');
    assert.ok(Date.now() - t0 >= 150, 'stop deve aguardar fala em curso');
    rmSync(dir, { recursive: true, force: true });
  });

  test('mute de áudio da janela em sink.playback: descarta mutado, mata player no meio e volta ao desmutar', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-play-winmute-'));
    const pidFile = join(dir, 'pid');
    const doneFile = join(dir, 'done');
    const player = fakePlayerScript(
      `if [ ! -f "${pidFile}" ]; then echo $$ > "${pidFile}"; sleep 30; exit 0; fi; echo ok >> "${doneFile}"; exit 0`,
    );

    let muted = true;
    const listeners = new Set<(m: boolean) => void>();
    let unsub = 0;
    const setMuted = (v: boolean) => {
      muted = v;
      for (const fn of [...listeners]) fn(muted);
    };

    const ctx = makeCtx(
      { player, maxQueue: 4 },
      {
        __isAudioMuted: () => muted,
        __registerAudioMuteListener: (fn: (m: boolean) => void) => {
          listeners.add(fn);
          return () => { unsub += 1; listeners.delete(fn); };
        },
      },
    );
    const node = sinkPlayback.create(ctx) as NodeRuntime;
    await node.start();

    // Mutado: ignora sem erro
    await node.onInput('in', { seq: 1, ts: 1, payload: wavPayload() } as any);
    await delay(60);
    assert.equal(existsSync(pidFile), false);

    // Desmuta -> começa a tocar -> muta no meio -> mata child
    setMuted(false);
    await node.onInput('in', { seq: 2, ts: 2, payload: wavPayload() } as any);
    await waitFor(() => existsSync(pidFile), 3000);
    const pid = Number(readFileSync(pidFile, 'utf-8').trim());
    setMuted(true);
    await waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }, 3000);

    // Desmuta de novo -> próximo chunk toca até o fim
    setMuted(false);
    await node.onInput('in', { seq: 3, ts: 3, payload: wavPayload() } as any);
    await waitFor(() => existsSync(doneFile), 3000);

    await node.stop('done');
    assert.equal(unsub, 1);
    assert.equal(ctx._logs.filter((l) => l.level === 'error').length, 0);
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---- capture -------------------------------------------------------

describe('capture', () => {
  test('valida params', () => {
    assert.ok(captureInput.validateParams!({ backend: 'nope' }).some((e) => e.path === 'params.backend'));
    assert.ok(captureInput.validateParams!({ backend: 'ffmpeg' }).some((e) => e.path === 'params.backend'), 'backend ffmpeg foi removido');
    assert.ok(captureInput.validateParams!({ input: 1 }).some((e) => e.path === 'params.input'));
    assert.ok(captureInput.validateParams!({ isDefault: 'x' }).some((e) => e.path === 'params.isDefault'));
    assert.equal(captureInput.validateParams!({ backend: 'sck', input: 'Google Chrome' }).length, 0);
    assert.equal(captureInput.validateParams!({ backend: 'sounddevice', input: '' }).length, 0);
    assert.equal(captureInput.validateParams!({ backend: 'chat' }).length, 0);
  });

  test('chat não spawna child', async () => {
    const ctx = makeCtx({ backend: 'chat' });
    const node = captureInput.create(ctx) as NodeRuntime;
    await node.start();
    await node.stop('done');
    assert.equal(ctx._emitted.length, 0);
    assert.ok(ctx._logs.some((l) => l.msg.includes('modo chat')));
  });

  test('sck: chunking 80ms/2560 bytes e contadores', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-cap-'));
    // emite 5120 bytes (2 chunks) e depois dorme
    const fakeSck = join(dir, 'fake-sck');
    writeFileSync(fakeSck, `#!/bin/sh\nhead -c 5120 /dev/zero\nsleep 30\n`, { mode: 0o755 });
    chmodSync(fakeSck, 0o755);
    const ctx = makeCtx({ backend: 'sck', sckPath: fakeSck });
    const node = captureInput.create(ctx) as NodeRuntime;
    await node.start();
    await waitFor(() => ctx._emitted.length >= 2, 3000);
    await node.stop('done');
    assert.equal(ctx._emitted[0].port, 'out_wav');
    assert.ok(ctx._emitted[0].payload instanceof Uint8Array);
    assert.equal((ctx._emitted[0].payload as Uint8Array).byteLength, 2560);
    assert.equal((ctx._emitted[1].payload as Uint8Array).byteLength, 2560);
    assert.ok((ctx._counters['capture.chunks'] ?? 0) >= 2);
    assert.ok((ctx._counters['capture.bytes'] ?? 0) >= 5120);
    rmSync(dir, { recursive: true, force: true });
  });

  test('sounddevice: input vazio ⇒ device padrão do sistema (--device "")', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-cap-'));
    const argFile = join(dir, 'args');
    const fakePy = join(dir, 'fake-python');
    writeFileSync(fakePy, `#!/bin/sh\necho "$@" > "${argFile}"\nhead -c 2560 /dev/zero\nsleep 30\n`, { mode: 0o755 });
    chmodSync(fakePy, 0o755);
    const ctx = makeCtx({ backend: 'sounddevice', pythonPath: fakePy, sidecarPath: '/fake/sidecar.py' });
    const node = captureInput.create(ctx) as NodeRuntime;
    await node.start();
    await waitFor(() => ctx._emitted.length >= 1, 3000);
    await node.stop('done');
    assert.equal((ctx._emitted[0].payload as Uint8Array).byteLength, 2560);
    const argv = readFileSync(argFile, 'utf-8');
    assert.match(argv, /--device\s+--rate/, 'device vazio ⇒ padrão do sistema');
    assert.match(argv, /--rate 16000/);
    assert.match(argv, /--chunk-ms 80/);
    rmSync(dir, { recursive: true, force: true });
  });

  test('spawn error propaga no start', async () => {
    const ctx = makeCtx({ backend: 'sck', sckPath: '/definitely/missing/capture-sck' });
    const node = captureInput.create(ctx) as NodeRuntime;
    await assert.rejects(() => node.start());
    await node.stop('cleanup');
  });

  test('stop mata child ativo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-cap-'));
    const pidFile = join(dir, 'pid');
    const fakeSck = join(dir, 'fake-sck');
    writeFileSync(fakeSck, `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 30\n`, { mode: 0o755 });
    chmodSync(fakeSck, 0o755);
    const ctx = makeCtx({ backend: 'sck', sckPath: fakeSck });
    const node = captureInput.create(ctx) as NodeRuntime;
    await node.start();
    await waitFor(() => existsSync(pidFile), 2000);
    const pid = Number(readFileSync(pidFile, 'utf-8').trim());
    await node.stop('done');
    await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 3000);
    rmSync(dir, { recursive: true, force: true });
  });

  test('abort do signal impede emissão de chunks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-cap-'));
    const gate = join(dir, 'gate');
    const fakeSck = join(dir, 'fake-sck');
    writeFileSync(fakeSck, `#!/bin/sh\nwhile [ ! -f "${gate}" ]; do sleep 0.05; done\nhead -c 5120 /dev/zero\nsleep 30\n`, { mode: 0o755 });
    chmodSync(fakeSck, 0o755);
    const ac = new AbortController();
    const ctx = makeCtx({ backend: 'sck', sckPath: fakeSck });
    (ctx as any).signal = ac.signal;
    const node = captureInput.create(ctx) as NodeRuntime;
    await node.start();
    ac.abort();
    writeFileSync(gate, 'go');
    await delay(300);
    await node.stop('done');
    assert.equal(ctx._emitted.length, 0, 'não deve emitir após abort');
    rmSync(dir, { recursive: true, force: true });
  });

  test('child encerra inesperadamente e loga warn/error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-cap-'));
    const fakeSck = join(dir, 'fake-sck');
    writeFileSync(fakeSck, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    chmodSync(fakeSck, 0o755);
    const ctx = makeCtx({ backend: 'sck', sckPath: fakeSck });
    const node = captureInput.create(ctx) as NodeRuntime;
    await node.start();
    await waitFor(() => ctx._logs.some((l) => l.msg.includes('encerrou')), 3000);
    assert.ok(ctx._logs.some((l) => l.level === 'error' && l.msg.includes('code=1')));
    await node.stop('done');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('out.speech — verificação estrita do modelo carregado', () => {
  test('falha explicitamente no start() se /health reportar outro modelo (sem fallback)', async () => {
    const http = await import('node:http');
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: '/cache/models--LiquidAI--LFM3-Audio-2B-MLX-8bit/snapshots/abc', ready: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const addr = srv.address() as { port: number };
    try {
      const ctx = makeCtx({
        model: 'mlx-community/Kokoro-82M-bf16',
        ttsUrl: `http://127.0.0.1:${addr.port}`,
      });
      const node = outSpeech.create(ctx) as NodeRuntime;
      await assert.rejects(() => node.start(), /sem fallback/i);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});

describe('out.speech — P0/P1 ttsSpeed, activeCtrls, alignNewWords final e dedup recente', () => {
  test('envia speed: 1.25 e playbackRate: 1.0 por padrão para Kokoro e respeita ttsSpeed explícito', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-speed-'));
    const fakePlayer = join(dir, 'play.sh');
    const playedArgs = join(dir, 'args.txt');
    writeFileSync(fakePlayer, `#!/bin/sh\nprintf '%s\\n' "$@" > "${playedArgs}"\ncat > /dev/null\nexit 0\n`, { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsBodies: Array<Record<string, unknown>> = [];
    const srv = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ model: 'mlx-community/Kokoro-82M-bf16', ready: true }));
        return;
      }
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const ctx1 = makeCtx({
        model: 'mlx-community/Kokoro-82M-bf16',
        ttsUrl: `http://127.0.0.1:${port}`,
        player: fakePlayer,
      });
      const n1 = outSpeech.create(ctx1) as NodeRuntime;
      await n1.start();
      await n1.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'Testing Kokoro default speed.', final: true } } as any);
      await n1.stop('done');

      assert.equal(ttsBodies.length, 1);
      assert.equal(ttsBodies[0].speed, 1.25);
      const args1 = readFileSync(playedArgs, 'utf-8');
      assert.equal(args1.includes('atempo='), false, 'playbackRate default para Kokoro deve ser 1.0 (sem atempo)');

      const ctx2 = makeCtx({
        model: 'mlx-community/Kokoro-82M-bf16',
        ttsUrl: `http://127.0.0.1:${port}`,
        player: fakePlayer,
        ttsSpeed: 1.4,
      });
      const n2 = outSpeech.create(ctx2) as NodeRuntime;
      await n2.start();
      await n2.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'Testing explicit ttsSpeed.', final: true } } as any);
      await n2.stop('done');

      assert.equal(ttsBodies.length, 2);
      assert.equal(ttsBodies[1].speed, 1.4);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('alignNewWords no final após revisão de prefixo alinha por âncora de 2 palavras ou subsequência sem repetir trecho já falado', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-align-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsTexts: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsTexts.push(JSON.parse(body).text);
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
      const node = outSpeech.create(ctx) as NodeRuntime;
      await node.start();

      // 1) Parcial estabilizada em committed: fala "We saw the fast fox,"
      await node.onInput('in_stream', {
        seq: 1,
        ts: 1,
        payload: {
          text: 'We saw the fast fox, jumping',
          committed: 'We saw the fast fox,',
          final: false,
        },
      } as any);
      await waitFor(() => ttsTexts.length >= 1, 2000);

      // 2) No final, todo o prefixo foi revisado (LCP=0, âncora de 3 palavras falha porque "fast" mudou para "quick" e "brown" entrou),
      // mas âncora de 2 palavras ("fast fox" falha, então subsequência ordenada "We saw the ... fox" casa >=50%) -> só deve falar o resto!
      await node.onInput('in_stream', {
        seq: 2,
        ts: 2,
        payload: {
          text: 'Well, we saw the quick brown fox jumping over the lazy dog.',
          final: true,
        },
      } as any);
      await waitFor(() => ttsTexts.length >= 2, 2000);
      await node.stop('done');

      assert.deepEqual(ttsTexts, [
        'We saw the fast fox,',
        'jumping over the lazy dog.',
      ]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isDuplicateRecentClause deduplica cláusula coberta (>=65%) pela concatenação das últimas cláusulas recentes (<=15s)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-concat-dedup-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    const ttsTexts: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        ttsTexts.push(JSON.parse(body).text);
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
      const node = outSpeech.create(ctx) as NodeRuntime;
      await node.start();

      await node.onInput('in_txt', {
        seq: 1,
        ts: 1,
        payload: { text: 'First we analyze the audio.', final: true },
      } as any);
      await node.onInput('in_txt', {
        seq: 2,
        ts: 2,
        payload: { text: 'Then we translate it cleanly.', final: true },
      } as any);
      await waitFor(() => ttsTexts.length >= 2, 2000);

      // Re-emissão combinada (cada cláusula isolada tinha <50% de match com uma única anterior, mas >=65% na concatenação)
      await node.onInput('in_txt', {
        seq: 3,
        ts: 3,
        payload: { text: 'First we analyze the audio and then we translate it cleanly.', final: true },
      } as any);
      await delay(80);
      await node.stop('done');

      assert.deepEqual(ttsTexts, [
        'First we analyze the audio.',
        'Then we translate it cleanly.',
      ]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('interrupt aborta tanto fetch em curso quanto fetch prefetched (activeCtrls)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-abort-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);

    let reqCount = 0;
    let abortedCount = 0;
    const srv = createServer((req, res) => {
      reqCount += 1;
      res.on('close', () => {
        if (!res.writableEnded) abortedCount += 1;
      });
      if (reqCount === 1) {
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.write(Buffer.alloc(2400, 1));
      }
      // 2a requisição (prefetch) fica pendente até ser abortada
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, targetLanguage: 'English', player: fakePlayer });
      const node = outSpeech.create(ctx) as NodeRuntime;
      await node.start();
      await Promise.all([
        node.onInput('in_txt', { seq: 1, ts: 1, payload: { text: 'First clause.', final: true } } as any),
        node.onInput('in_txt', { seq: 2, ts: 2, payload: { text: 'Second prefetched clause.', final: true } } as any),
      ]);
      await waitFor(() => reqCount >= 2, 2000);

      node.onControl?.({ kind: 'interrupt', scope: 'node', reason: 'barge_in' } as any);
      await waitFor(() => abortedCount >= 2, 2000);
      assert.ok(abortedCount >= 2, `esperado >= 2 aborts, recebido ${abortedCount}`);
      await node.stop('done');
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('usa SEMPRE params.targetLanguage selecionado no Speech e nunca faz auto-detect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'falador-out-lang-'));
    const fakePlayer = join(dir, 'play.sh');
    writeFileSync(fakePlayer, '#!/bin/sh\ncat > /dev/null\nexit 0\n', { mode: 0o755 });
    chmodSync(fakePlayer, 0o755);
    const langsSent: string[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        try { langsSent.push(String(JSON.parse(body).language ?? '')); } catch { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
        res.end(Buffer.alloc(2400, 1));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;

    try {
      const ctx = makeCtx({ ttsUrl: `http://127.0.0.1:${port}`, player: fakePlayer, targetLanguage: 'Portuguese' });
      const node = outSpeech.create(ctx) as NodeRuntime;
      await node.start();
      // Texto parece inglês e meta.targetLanguage veio English, mas Speech está fixado em Portuguese
      await node.onInput('in_txt', {
        seq: 1,
        ts: 1,
        payload: { text: 'OpenShift container platform.', final: true },
        meta: { targetLanguage: 'English' },
      } as any);
      await waitFor(() => langsSent.length >= 1, 2000);
      assert.equal(langsSent[0], 'Portuguese');
      await node.stop('done');
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
