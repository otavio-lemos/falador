import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { NodeCtx, NodeRuntime } from '../../falador-graph/src/index.ts';
import {
  encodeTtsLanguage,
  fullTranslateOmlx,
  LFM3_SPEECH_LANGS,
  parseWavHeaderSampleRate,
  resolveKokoroVoice,
  resolveTtsSpeaker,
  toWsRealtimeUrl,
} from '../src/index.ts';

type AnyCtx = NodeCtx & {
  _emitted: Array<{ port: string; payload: unknown; opts?: unknown }>;
  _logs: Array<{ level: string; msg: string }>;
  _counters: Record<string, number>;
  _timers: Record<string, number[]>;
  _ac: AbortController;
};

function makeCtx(params: Record<string, unknown>, bindings: Record<string, unknown> = {}): AnyCtx {
  const emitted: Array<{ port: string; payload: unknown; opts?: unknown }> = [];
  const logs: Array<{ level: string; msg: string }> = [];
  const counters: Record<string, number> = {};
  const timers: Record<string, number[]> = {};
  const ac = new AbortController();
  return {
    id: 'full1',
    params,
    bindings,
    signal: ac.signal,
    _emitted: emitted,
    _logs: logs,
    _counters: counters,
    _timers: timers,
    _ac: ac,
    emit: async (port: string, payload: unknown, opts?: unknown) => {
      emitted.push({ port, payload, opts });
    },
    emitControl: () => {},
    isCancelled: () => false,
    metrics: {
      counter: (name: string, delta = 1) => {
        counters[name] = (counters[name] ?? 0) + delta;
      },
      timer: (name: string, ms: number) => {
        (timers[name] ??= []).push(ms);
      },
    },
    log: (level: string, msg: string) => {
      logs.push({ level, msg });
    },
  } as unknown as AnyCtx;
}

async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await delay(20);
  }
}

function makeWavBuffer(sampleRate: number, pcmBytes: Uint8Array): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcmBytes.byteLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcmBytes.byteLength, 40);
  return Buffer.concat([header, Buffer.from(pcmBytes)]);
}

function wsEncodeText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  if (len < 126) return Buffer.concat([Buffer.from([0x81, len]), payload]);
  if (len < 65536) {
    const h = Buffer.alloc(4);
    h[0] = 0x81;
    h[1] = 126;
    h.writeUInt16BE(len, 2);
    return Buffer.concat([h, payload]);
  }
  const h = Buffer.alloc(10);
  h[0] = 0x81;
  h[1] = 127;
  h.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([h, payload]);
}

interface FakeOmlxServer {
  url: string;
  wsPaths: string[];
  wsTextMessages: Array<Record<string, unknown>>;
  wsBinaryChunks: Buffer[];
  chatBodies: Array<Record<string, unknown>>;
  speechBodies: Array<Record<string, unknown>>;
  sendWs(obj: unknown): void;
  close(): Promise<void>;
}

function startFakeOmlx(opts: {
  onChat?: (body: Record<string, unknown>, res: http.ServerResponse) => void;
  onSpeech?: (body: Record<string, unknown>, res: http.ServerResponse) => void;
  onWsStart?: (msg: Record<string, unknown>, send: (obj: unknown) => void) => void;
}): Promise<FakeOmlxServer> {
  const wsPaths: string[] = [];
  const wsTextMessages: Array<Record<string, unknown>> = [];
  const wsBinaryChunks: Buffer[] = [];
  const chatBodies: Array<Record<string, unknown>> = [];
  const speechBodies: Array<Record<string, unknown>> = [];
  const sockets = new Set<Socket>();
  let activeWsSocket: Socket | null = null;

  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (req.url === '/v1/chat/completions') {
        chatBodies.push(body);
        if (opts.onChat) {
          opts.onChat(body, res);
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Olá ' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'mundo' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (req.url === '/v1/audio/speech') {
        speechBodies.push(body);
        if (opts.onSpeech) {
          opts.onSpeech(body, res);
          return;
        }
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.end(makeWavBuffer(24000, new Uint8Array([1, 2, 3, 4])));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });

  srv.on('upgrade', (req, socket) => {
    sockets.add(socket);
    activeWsSocket = socket;
    wsPaths.push(req.url ?? '');
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const sendWs = (obj: unknown) => {
      if (!socket.destroyed) socket.write(wsEncodeText(JSON.stringify(obj)));
    };

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const mLen = masked ? 4 : 0;
        if (buf.length < off + mLen + len) return;
        let payload = buf.subarray(off + mLen, off + mLen + len);
        if (masked) {
          const mask = buf.subarray(off, off + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(off + mLen + len);
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x1) {
          const parsed = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
          wsTextMessages.push(parsed);
          if (parsed.type === 'start') {
            if (opts.onWsStart) opts.onWsStart(parsed, sendWs);
            else sendWs({ type: 'ready' });
          }
        } else if (opcode === 0x2) {
          wsBinaryChunks.push(Buffer.from(payload));
        }
      }
    });
  });

  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        wsPaths,
        wsTextMessages,
        wsBinaryChunks,
        chatBodies,
        speechBodies,
        sendWs: (obj: unknown) => {
          if (activeWsSocket && !activeWsSocket.destroyed) {
            activeWsSocket.write(wsEncodeText(JSON.stringify(obj)));
          }
        },
        close: () =>
          new Promise<void>((r) => {
            for (const s of sockets) {
              try {
                s.destroy();
              } catch { /* ignore */ }
            }
            srv.close(() => r());
          }),
      });
    });
  });
}

function createFakePlayer(): {
  dir: string;
  playerPath: string;
  argsFile: string;
  pcmFile: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'falador-fake-player-'));
  const argsFile = join(dir, 'args.txt');
  const pcmFile = join(dir, 'audio.pcm');
  const playerPath = join(dir, 'play-pcm');
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$@" > "${argsFile}"`,
    `cat >> "${pcmFile}"`,
    '',
  ].join('\n');
  writeFileSync(playerPath, script, 'utf8');
  chmodSync(playerPath, 0o755);
  return {
    dir,
    playerPath,
    argsFile,
    pcmFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('full.translate.omlx', () => {
  test('helpers puros e contrato de portas/parâmetros', () => {
    assert.equal(toWsRealtimeUrl('http://127.0.0.1:8080/'), 'ws://127.0.0.1:8080/v1/audio/transcriptions/realtime');
    assert.equal(toWsRealtimeUrl('https://omlx.local:8443'), 'wss://omlx.local:8443/v1/audio/transcriptions/realtime');
    assert.equal(resolveKokoroVoice('Kokoro-82M-bf16', 'female', 'Portuguese'), 'pf_dora');
    assert.equal(resolveKokoroVoice('Kokoro-82M-bf16', 'male', 'Portuguese'), 'pm_alex');
    assert.equal(resolveKokoroVoice('Kokoro-82M-bf16', 'female', 'English'), 'af_heart');
    assert.equal(resolveKokoroVoice('Kokoro-82M-bf16', 'male', 'Japanese'), 'jm_kumo');
    assert.equal(resolveKokoroVoice('Kokoro-82M-bf16', 'af_sky', 'English'), 'af_sky');
    assert.equal(resolveKokoroVoice('LFM3-Audio-2B', 'female', 'Portuguese'), 'female');

    // DICIONÁRIO Qwen3-TTS CustomVoice: 'male'/'female'/inválido NUNCA vão para o servidor
    assert.equal(resolveTtsSpeaker('Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit', 'male', 'Portuguese'), 'ryan');
    assert.equal(resolveTtsSpeaker('Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit', 'female', 'Portuguese'), 'serena');
    assert.equal(resolveTtsSpeaker('Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit', 'af_heart', 'Portuguese'), 'serena', 'voz de outro modelo vira timbre real');
    assert.equal(resolveTtsSpeaker('Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit', 'vivian', 'Portuguese'), 'vivian', 'speaker explícito passa');
    assert.equal(resolveTtsSpeaker('Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit', 'female', 'Japanese'), 'ono_anna', 'prefere timbre nativo do idioma');

    // Idioma da fala: cada família tem o seu formato
    assert.equal(encodeTtsLanguage('LiquidAI--LFM3-Audio-2B-MLX-8bit', 'Portuguese'), 'pt');
    assert.equal(encodeTtsLanguage('LiquidAI--LFM3-Audio-2B-MLX-8bit', 'English'), 'en');
    assert.equal(encodeTtsLanguage('LFM3-Omni-2B-MLX-8bit', 'pt-BR'), 'pt');
    assert.equal(encodeTtsLanguage('LiquidAI--LFM3-Audio-2B-MLX-8bit', 'Russian'), '', 'LFM3 não fala russo: campo omitido');
    assert.equal(encodeTtsLanguage('mlx-community--Kokoro-82M-bf16', 'Portuguese'), 'p', 'Kokoro usa lang_code de uma letra');
    assert.equal(encodeTtsLanguage('Kokoro-82M-bf16', 'English'), 'a');
    assert.equal(encodeTtsLanguage('Kokoro-82M-bf16', 'German'), '', 'Kokoro não tem alemão');
    assert.equal(encodeTtsLanguage('macos-say', 'Portuguese'), 'pt-BR', 'say resolve voz por locale');
    assert.equal(encodeTtsLanguage('Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit', 'Portuguese'), 'portuguese', 'Qwen3-TTS fala por nome completo');
    assert.equal(encodeTtsLanguage('Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit', 'pt-BR'), 'pt-br', 'preserva o pedido do usuário');
    assert.equal(encodeTtsLanguage('algum-modelo-desconhecido', 'Portuguese'), '', 'modelo desconhecido omite o idioma');
    assert.equal(encodeTtsLanguage('LiquidAI--LFM3-Audio-2B-MLX-8bit', ''), '');
    assert.equal(Object.keys(LFM3_SPEECH_LANGS).length, 18);

    const wav = makeWavBuffer(22050, new Uint8Array([9, 8, 7, 6]));
    assert.equal(parseWavHeaderSampleRate(wav, 24000), 22050);
    assert.equal(parseWavHeaderSampleRate(new Uint8Array(10), 24000), 24000);

    assert.equal(fullTranslateOmlx.type, 'full.translate.omlx');
    assert.deepEqual(fullTranslateOmlx.inputs, [
      { name: 'in_wav', type: 'pcm16k', required: false },
      { name: 'in_txt', type: 'phrase', required: false, multi: true },
    ]);
    assert.deepEqual(fullTranslateOmlx.outputs, [
      { name: 'out_stream', type: 'tokens_parcial', required: false },
      { name: 'out_txt', type: 'phrase', required: false },
    ]);
    assert.ok(fullTranslateOmlx.validateParams!({ ttsSpeed: 0 }).some((e) => e.path === 'params.ttsSpeed'));
    assert.ok(fullTranslateOmlx.validateParams!({ maxQueue: 0 }).some((e) => e.path === 'params.maxQueue'));
    assert.ok(fullTranslateOmlx.validateParams!({ logprobThreshold: 1.5 }).some((e) => e.path === 'params.logprobThreshold'));
    assert.ok(fullTranslateOmlx.paramNames.includes('ttsLanguage'), 'idioma da fala é parâmetro do nó');
    assert.ok(fullTranslateOmlx.validateParams!({ ttsLanguage: 1 }).some((e) => e.path === 'params.ttsLanguage'));
    assert.equal(fullTranslateOmlx.validateParams!({ baseUrl: 'http://127.0.0.1:8080', ttsSpeed: 1.25, maxQueue: 3 }).length, 0);
  });

  test('idioma de fala fora da lista do modelo TTS é omitido com aviso (nunca 500)', async () => {
    const fakePlayer = createFakePlayer();
    try {
      const ctx = makeCtx({
        ttsModel: 'LiquidAI--LFM3-Audio-2B-MLX-8bit',
        targetLanguage: 'Portuguese',
        ttsLanguage: 'Russian',
        voice: 'male',
        player: fakePlayer.playerPath,
      });
      const node = fullTranslateOmlx.create(ctx) as NodeRuntime;
      await node.start();
      assert.ok(
        ctx._logs.some((l) => l.level === 'warn' && l.msg.includes('não aceita o idioma de fala "Russian"')),
        'loga explicitamente que o idioma pedido não é suportado',
      );
      assert.equal(ctx._counters['full.translate.omlx.tts_language_unsupported'], 1);
      await node.stop('done');
    } finally {
      fakePlayer.cleanup();
    }
  });

  test('pipeline completo: STT WS → Translate SSE (onToken) → TTS WAV 44B header + play-pcm', async () => {
    const fakePlayer = createFakePlayer();
    const expectedPcm = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80]);
    const srv = await startFakeOmlx({
      onChat: (_body, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Olá ' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'mundo' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '!' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      },
      onSpeech: (_body, res) => {
        const wav = makeWavBuffer(22050, expectedPcm);
        res.writeHead(200, { 'content-type': 'audio/wav' });
        // Fragmenta antes e depois dos 44 bytes para testar o parser incremental de header
        res.write(wav.subarray(0, 20));
        res.write(wav.subarray(20, 44));
        res.write(wav.subarray(44));
        res.end();
      },
    });

    try {
      const captions: Array<{ text: string; final: boolean }> = [];
      const ctx = makeCtx(
        {
          baseUrl: srv.url,
          sttModel: 'nemotron',
          translateModel: 'Hy-MT3-1.8B-MLX-4bit',
          ttsModel: 'Kokoro-82M-bf16',
          sourceLanguage: 'English',
          targetLanguage: 'Portuguese',
          voice: 'female',
          ttsSpeed: 1.25,
          waitK: 2,
          minIntervalMs: 0,
          silenceFlushMs: 5000,
          player: fakePlayer.playerPath,
        },
        {
          __onCaption: (ev: { text: string; final: boolean }) => captions.push(ev),
        },
      );

      const node = fullTranslateOmlx.create(ctx) as NodeRuntime;
      await node.start();

      // Chunk antes do ready é enfileirado e enviado após ready
      const chunk1 = new Uint8Array([1, 2, 3, 4]);
      const chunk2 = new Uint8Array([5, 6, 7, 8]);
      await node.onInput('in_wav', { seq: 1, ts: Date.now(), payload: chunk1 });
      await waitFor(() => srv.wsTextMessages.some((m) => m.type === 'start'));
      assert.equal(srv.wsPaths[0], '/v1/audio/transcriptions/realtime');
      assert.equal(srv.wsTextMessages[0].model, 'nemotron');
      assert.equal(srv.wsTextMessages[0].language, 'en');

      // Após ready, chunk2 vai direto como binary frame
      await waitFor(() => srv.wsBinaryChunks.length >= 1);
      await node.onInput('in_wav', { seq: 2, ts: Date.now(), payload: chunk2 });
      await waitFor(() => srv.wsBinaryChunks.length >= 2);
      assert.deepEqual(Buffer.concat(srv.wsBinaryChunks), Buffer.concat([chunk1, chunk2]));

      // Delta parcial + done dispara tradução streaming (onToken) + TTS
      srv.sendWs({ type: 'transcript.delta', delta: 'Hello world' });
      await waitFor(() => captions.some((c) => !c.final && c.text.includes('Olá')));
      srv.sendWs({ type: 'transcript.done', text: 'Hello world' });

      await waitFor(() => ctx._emitted.some((e) => e.port === 'out_txt'));
      await waitFor(() => srv.speechBodies.length >= 1);
      await waitFor(() => {
        try {
          return readFileSync(fakePlayer.pcmFile).length >= expectedPcm.length;
        } catch {
          return false;
        }
      });

      const outTxt = ctx._emitted.find((e) => e.port === 'out_txt')?.payload;
      assert.equal(outTxt, 'Olá mundo!');
      assert.ok(captions.some((c) => !c.final), 'onCaption parcial emitido token-a-token');
      assert.equal(captions.at(-1)?.text, 'Olá mundo!');
      assert.equal(captions.at(-1)?.final, true);

      // Verifica body TTS com Kokoro resolvido e targetLanguage explícito
      assert.equal(srv.speechBodies[0].model, 'Kokoro-82M-bf16');
      assert.equal(srv.speechBodies[0].voice, 'pf_dora');
      assert.equal(srv.speechBodies[0].language, 'p', 'Kokoro recebe lang_code de uma letra');
      assert.equal(srv.speechBodies[0].speed, 1.25);
      assert.equal(srv.speechBodies[0].stream, true);
      assert.equal(srv.speechBodies[0].response_format, 'wav');

      // Verifica args e PCM puro entregue ao play-pcm (sem os 44 bytes do header WAV)
      const args = readFileSync(fakePlayer.argsFile, 'utf8').trim().split('\n');
      assert.deepEqual(args, ['--rate', '22050', '--speed', '1']);
      const deliveredPcm = readFileSync(fakePlayer.pcmFile);
      assert.deepEqual(deliveredPcm, expectedPcm);

      await node.stop('done');
      assert.ok(srv.wsTextMessages.some((m) => m.type === 'stop'), 'enviou stop ao WS');
    } finally {
      await srv.close();
      fakePlayer.cleanup();
    }
  });

  test('ttsModel="—" opera em modo só-legenda (zero chamadas /v1/audio/speech)', async () => {
    const srv = await startFakeOmlx({});
    try {
      const captions: Array<{ text: string; final: boolean }> = [];
      const ctx = makeCtx(
        {
          baseUrl: srv.url,
          ttsModel: '—',
          targetLanguage: 'Spanish',
        },
        {
          __onCaption: (ev: { text: string; final: boolean }) => captions.push(ev),
        },
      );
      const node = fullTranslateOmlx.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in_txt', { seq: 1, ts: Date.now(), payload: 'Good morning' });

      assert.equal(srv.speechBodies.length, 0);
      assert.equal(ctx._emitted.find((e) => e.port === 'out_txt')?.payload, 'Olá mundo');
      assert.ok(captions.some((c) => c.final && c.text === 'Olá mundo'));
      await node.stop('done');
    } finally {
      await srv.close();
    }
  });

  test('silenceFlushMs fecha segmento automaticamente sem transcript.done', async () => {
    const srv = await startFakeOmlx({});
    try {
      const ctx = makeCtx({
        baseUrl: srv.url,
        ttsModel: '—',
        targetLanguage: 'Portuguese',
        silenceFlushMs: 80,
        waitK: 10,
      });
      const node = fullTranslateOmlx.create(ctx) as NodeRuntime;
      await node.start();
      await node.onInput('in_wav', { seq: 1, ts: Date.now(), payload: new Uint8Array(640) });
      await waitFor(() => srv.wsTextMessages.some((m) => m.type === 'start'));

      srv.sendWs({ type: 'transcript.delta', delta: 'Hi there' });
      await waitFor(() => ctx._emitted.some((e) => e.port === 'out_txt'), 2000);
      assert.equal(ctx._emitted.find((e) => e.port === 'out_txt')?.payload, 'Olá mundo');
      await node.stop('done');
    } finally {
      await srv.close();
    }
  });

  test('mute e interrupt abortam TTS mantendo legendas quando mutado', async () => {
    const fakePlayer = createFakePlayer();
    const srv = await startFakeOmlx({});
    let muteListener: ((m: boolean) => void) | null = null;
    let muted = false;

    try {
      const captions: Array<{ text: string; final: boolean }> = [];
      const ctx = makeCtx(
        {
          baseUrl: srv.url,
          ttsModel: 'Kokoro-82M-bf16',
          targetLanguage: 'Portuguese',
          player: fakePlayer.playerPath,
        },
        {
          __onCaption: (ev: { text: string; final: boolean }) => captions.push(ev),
          __isAudioMuted: () => muted,
          __registerAudioMuteListener: (fn: (m: boolean) => void) => {
            muteListener = fn;
          },
        },
      );

      const node = fullTranslateOmlx.create(ctx) as NodeRuntime;
      await node.start();

      muted = true;
      muteListener?.(true);
      await node.onInput('in_txt', { seq: 1, ts: Date.now(), payload: 'Hello' });
      assert.equal(srv.speechBodies.length, 0, 'mutado não chama /v1/audio/speech');
      assert.ok(captions.some((c) => c.final && c.text === 'Olá mundo'));

      node.onControl?.({ kind: 'interrupt', scope: 'node', reason: 'barge-in' });
      assert.equal(ctx._counters['full.translate.omlx.interrupted'], 1);
      await node.stop('done');
    } finally {
      await srv.close();
      fakePlayer.cleanup();
    }
  });

  test('modelo não-Kokoro usa --speed ttsSpeed no player, loga fala e não faz prefetch concorrente', async () => {
    const fakePlayer = createFakePlayer();
    const expectedPcm = Buffer.from([1, 2, 3, 4]);
    let inFlightSpeech = 0;
    let maxConcurrentSpeech = 0;
    let releaseFirstSpeech: (() => void) | null = null;
    let speechCount = 0;

    const srv = await startFakeOmlx({
      onChat: (body, res) => {
        const msgs = body.messages as Array<{ content: string }>;
        const prompt = msgs[msgs.length - 1]?.content ?? '';
        const text = prompt.includes('First') ? 'Primeira frase.' : 'Segunda frase.';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      },
      onSpeech: (_body, res) => {
        speechCount += 1;
        inFlightSpeech += 1;
        maxConcurrentSpeech = Math.max(maxConcurrentSpeech, inFlightSpeech);
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.write(makeWavBuffer(24000, expectedPcm));
        if (speechCount === 1) {
          releaseFirstSpeech = () => {
            inFlightSpeech -= 1;
            res.end();
          };
        } else {
          inFlightSpeech -= 1;
          res.end();
        }
      },
    });

    try {
      const ctx = makeCtx({
        baseUrl: srv.url,
        ttsModel: 'LiquidAI--LFM3-Audio-2B-MLX-8bit',
        targetLanguage: 'Portuguese',
        voice: 'male',
        ttsSpeed: 1.25,
        player: fakePlayer.playerPath,
      });
      const node = fullTranslateOmlx.create(ctx) as NodeRuntime;
      await node.start();

      await node.onInput('in_txt', { seq: 1, ts: Date.now(), payload: 'First sentence' });
      await node.onInput('in_txt', { seq: 2, ts: Date.now(), payload: 'Second sentence' });

      await waitFor(() => releaseFirstSpeech !== null);
      // Aguarda um pouco para garantir que nenhum prefetch concorrente dispare para a segunda frase
      await delay(60);
      assert.equal(maxConcurrentSpeech, 1, 'não deve fazer prefetch concorrente fora do Kokoro');
      assert.equal(srv.speechBodies.length, 1);

      releaseFirstSpeech!();
      await waitFor(() => srv.speechBodies.length >= 2);
      await waitFor(() => {
        try {
          return readFileSync(fakePlayer.argsFile, 'utf8').includes('--speed');
        } catch {
          return false;
        }
      });

      const args = readFileSync(fakePlayer.argsFile, 'utf8').trim().split('\n');
      assert.deepEqual(args, ['--rate', '24000', '--speed', '1.25']);
      assert.ok(ctx._logs.some((l) => l.level === 'info' && l.msg.startsWith('fala: "Primeira frase."')));
      // LFM3 recebe o idioma em ISO (o servidor monta "Perform TTS in Portuguese using a male voice.")
      assert.equal(srv.speechBodies[0].language, 'pt');
      assert.equal(srv.speechBodies[0].voice, 'male');

      await node.stop('done');
    } finally {
      await srv.close();
      fakePlayer.cleanup();
    }
  });

  test('overflow da fila TTS loga aviso tts_dropped', async () => {
    const fakePlayer = createFakePlayer();
    const expectedPcm = Buffer.from([1, 2, 3, 4]);
    let releaseFirstSpeech: (() => void) | null = null;
    let speechCount = 0;

    const srv = await startFakeOmlx({
      onChat: (body, res) => {
        const msgs = body.messages as Array<{ content: string }>;
        const prompt = msgs[msgs.length - 1]?.content ?? '';
        const text = prompt.includes('One')
          ? 'Um.'
          : prompt.includes('Two')
            ? 'Dois.'
            : 'Três.';
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      },
      onSpeech: (_body, res) => {
        speechCount += 1;
        res.writeHead(200, { 'content-type': 'audio/wav' });
        res.write(makeWavBuffer(24000, expectedPcm));
        if (speechCount === 1) {
          releaseFirstSpeech = () => res.end();
        } else {
          res.end();
        }
      },
    });

    try {
      const ctx = makeCtx({
        baseUrl: srv.url,
        ttsModel: 'LiquidAI--LFM3-Audio-2B-MLX-8bit',
        targetLanguage: 'Portuguese',
        maxQueue: 1,
        player: fakePlayer.playerPath,
      });
      const node = fullTranslateOmlx.create(ctx) as NodeRuntime;
      await node.start();

      await node.onInput('in_txt', { seq: 1, ts: Date.now(), payload: 'One' });
      await waitFor(() => releaseFirstSpeech !== null);

      await node.onInput('in_txt', { seq: 2, ts: Date.now(), payload: 'Two' });
      await node.onInput('in_txt', { seq: 3, ts: Date.now(), payload: 'Three' });

      assert.ok((ctx._counters['full.translate.omlx.tts_dropped'] ?? 0) >= 1);
      assert.ok(ctx._logs.some((l) => l.level === 'warn' && l.msg.includes('tts_dropped')));

      releaseFirstSpeech!();
      await node.stop('done');
    } finally {
      await srv.close();
      fakePlayer.cleanup();
    }
  });
});
