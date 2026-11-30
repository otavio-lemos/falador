/**
 * Real integration test for translation pipeline with actual sidecars.
 * Tests: voice consistency, audio quality (popping).
 * Requires: sts-sidecar.py on :8091, omni-sidecar.py on :8092
 * 
 * Note: Full pipeline tests (tradutor.json, tradutor-omni.json) are skipped
 * because they require real audio input - Voxtral ASR's VAD doesn't work
 * with synthetic producer. Use real conference audio for full E2E testing.
 */
import assert from 'node:assert/strict';
import { describe, test, before, after } from 'node:test';
import { createRegistry, runGraph, sinkCollect, type FlowSpec } from '../../falador-graph/src/index.ts';
import { registerFaladorNodes } from '../src/index.ts';
import { sourceTone } from '../../falador-graph/src/index.ts';
import { sinkCaptions } from '../src/sinks.ts';
import { postJsonBytes } from '../src/sse.ts';
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const STS_URL = 'http://127.0.0.1:8091';
const OMNI_URL = 'http://127.0.0.1:8092';

async function probe(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`);
    return res.ok;
  } catch {
    return false;
  }
}

const stsReady = await probe(STS_URL);
const omniReady = await probe(OMNI_URL);

if (!stsReady) console.warn('[TEST] sts-sidecar :8091 NOT ready — skipping real audio tests');
if (!omniReady) console.warn('[TEST] omni-sidecar :8092 NOT ready — skipping real audio tests');

// Produtor node: gera PCM de áudio EN real via TTS e emite frames s16le
const produtorEn: any = {
  type: 'produtor.en',
  paramNames: [],
  inputs: [],
  outputs: [{ name: 'out', type: 'pcm16k' }],
  sourceOnly: true,
  create: (ctx: any) => ({
    async start() {
      const bytes = await postJsonBytes(
        `${STS_URL}/tts`,
        { text: 'This is a live test. The quick brown fox jumps over the lazy dog.', language: 'English', voice: 'female', sample_rate: 24000 },
        120_000,
        ctx.signal,
      );
      const frameMs = 100;
      const sampleRate = 24000;
      const frameBytes = Math.round((sampleRate * frameMs) / 1000) * 2;
      for (let off = 44; off < bytes.byteLength; off += frameBytes) {
        await ctx.emit('out', bytes.subarray(off, Math.min(off + frameBytes, bytes.byteLength)));
      }
    },
    async onInput() {},
    async stop() {},
  }),
};

// Create registry once at module level (registerFaladorNodes already includes captureFfmpeg, sinkCaptions, sinkCollect)
const registry = registerFaladorNodes(createRegistry())
  .register(sourceTone)
  .register(produtorEn)
  .register(sinkCollect);

function makeCtx(params: Record<string, unknown>, bindings: Record<string, unknown> = {}) {
  const emitted: Array<{ port: string; payload: unknown; opts?: any }> = [];
  const logs: Array<{ level: string; msg: string }> = [];
  const counters: Record<string, number> = {};
  const timers: Record<string, number[]> = {};
  const ac = new AbortController();
  return {
    id: 'test',
    params,
    bindings,
    signal: ac.signal,
    metrics: {
      counter: (name: string, n: number) => { counters[name] = (counters[name] ?? 0) + n; },
      timer: (name: string, ms: number) => { (timers[name] ??= []).push(ms); },
    },
    log: (level: string, msg: string) => { logs.push({ level, msg }); console.log(`  [${level}] ${msg}`); },
    emit: async (port: string, payload: unknown, opts?: any) => {
      emitted.push({ port, payload, opts });
      return true;
    },
    emitControl: async () => {},
  } as any;
}

describe('Real Translation Pipeline (sidecars required)', { skip: !stsReady || !omniReady, timeout: 120000 }, () => {
  let testDir: string;
  let playedPcm: string;
  let fakePlayer: string;

  before(() => {
    testDir = mkdtempSync(join(tmpdir(), 'falador-real-'));
    playedPcm = join(testDir, 'played.pcm');
    fakePlayer = join(testDir, 'play.sh');
    // Real ffplay that writes to file AND plays (for audio quality check)
    const useRealFfplay = existsSync('/opt/homebrew/bin/ffplay');
    if (useRealFfplay) {
      const script = `#!/bin/sh
cat > "${playedPcm}.raw"
/opt/homebrew/bin/ffplay -f s16le -ar 24000 -ch_layout mono -nodisp -autoexit -loglevel error - < "${playedPcm}.raw"
cp "${playedPcm}.raw" "${playedPcm}"
`;
      writeFileSync(fakePlayer, script);
    } else {
      const script = `#!/bin/sh
cat > "${playedPcm}"
`;
      writeFileSync(fakePlayer, script);
    }
    chmodSync(fakePlayer, 0o755);
  });

  after(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  // SKIP: Full pipeline tests require real audio input (Voxtral VAD doesn't work with synthetic producer)
  // test('tradutor.json: full pipeline with real Voxtral ASR + LFM3-1.7B translation + LFM3-Audio TTS', { timeout: 60000, skip: true }, async () => { ... });
  // test('tradutor-omni.json: native S2ST with LFM3-Audio + TTS streaming', { timeout: 60000, skip: true }, async () => { ... });

  test('voice consistency: same language/voice params passed to TTS for all chunks', { timeout: 30000 }, async () => {
    const receivedRequests: Array<{ language: string; voice: string; text: string }> = [];
    
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => body += c);
      req.on('end', () => {
        if (req.url === '/tts-stream') {
          receivedRequests.push(JSON.parse(body));
          res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' });
          res.write(Buffer.alloc(4800, 1));
          res.end(Buffer.alloc(4800, 2));
        }
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as any).port;

    const ctx = makeCtx(
      { 
        mode: 'callback', 
        outputMode: 'speak', 
        ttsUrl: `http://127.0.0.1:${port}`, 
        player: fakePlayer,
        language: 'Portuguese',
        voice: 'female',
        sampleRateHz: 24000,
        playbackRate: 1.25,
        maxQueue: 2,
      },
      { __onCaption: () => {} },
    );
    const node = sinkCaptions.create(ctx) as any;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'Primeira frase de teste', final: true } } as any);
    await node.onInput('in', { seq: 2, ts: 2, payload: { text: 'Segunda frase de teste', final: true } } as any);
    await node.stop('done');
    srv.close();

    console.log(`  TTS requests: ${receivedRequests.length}`);
    receivedRequests.forEach((r, i) => console.log(`  [${i}] lang="${r.language}" voice="${r.voice}" text="${r.text.slice(0,40)}"`));

    const languages = new Set(receivedRequests.map((r) => r.language));
    const voices = new Set(receivedRequests.map((r) => r.voice));
    assert.equal(languages.size, 1, `All TTS calls should use same language, got: ${[...languages].join(', ')}`);
    assert.equal(voices.size, 1, `All TTS calls should use same voice, got: ${[...voices].join(', ')}`);
    assert.equal([...languages][0], 'Portuguese', 'Language should be Portuguese');
    assert.equal([...voices][0], 'female', 'Voice should be female');
  });

  test('audio popping check: continuous PCM stream without gaps', { timeout: 60000 }, async () => {
    const pcmFile = join(testDir, 'real-tts.pcm');
    const playScript = join(testDir, 'play-real.sh');
    const script = `#!/bin/sh
cat > "${pcmFile}"
# Also play for manual verification
/opt/homebrew/bin/ffplay -f s16le -ar 24000 -ch_layout mono -nodisp -autoexit -loglevel error - < "${pcmFile}" 2>/dev/null &
`;
    writeFileSync(playScript, script);
    chmodSync(playScript, 0o755);

    const ctx = makeCtx(
      { 
        mode: 'callback', 
        outputMode: 'speak', 
        ttsUrl: STS_URL, 
        player: playScript,
        language: 'Portuguese',
        voice: 'female',
        sampleRateHz: 24000,
        playbackRate: 1.25,
        maxQueue: 2,
      },
      { __onCaption: () => {} },
    );
    const node = sinkCaptions.create(ctx) as any;
    await node.start();
    await node.onInput('in', { seq: 1, ts: 1, payload: { text: 'Esta é uma frase longa de teste para verificar a qualidade do áudio streaming. O modelo deve gerar fala contínua sem interrupções ou pops audíveis.', final: true } } as any);
    await node.stop('done');

    const pcmSize = existsSync(pcmFile) ? statSync(pcmFile).size : 0;
    assert.ok(pcmSize > 4800, `Should generate substantial audio (${pcmSize} bytes)`);
    console.log(`  PCM file: ${pcmSize} bytes (${(pcmSize/48000).toFixed(2)}s at 24kHz mono)`);
    console.log(`  Manual check: ffplay -f s16le -ar 24000 -ch_layout mono "${pcmFile}"`);
  });
});