import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRegistry, runGraph, validateFlow, type FlowSpec } from '../../falador-graph/src/index.ts';
import { captureInput, resolveSounddeviceInput } from '../src/capture.ts';
import { registerFaladorNodes, type ChatSendFn } from '../src/index.ts';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

test('capture exporta node type', () => {
  assert.equal(captureInput.type, 'capture');
});

test('sounddevice: input vazio = device padrão do sistema; nome explícito é preservado', () => {
  assert.equal(resolveSounddeviceInput(''), '');
  assert.equal(resolveSounddeviceInput('   '), '');
  assert.equal(resolveSounddeviceInput('Microfone (MacBook Pro)'), 'Microfone (MacBook Pro)');
  assert.equal(resolveSounddeviceInput(':0'), '0');
});

test('capture-sidecar --list devolve JSON de devices de entrada', () => {
  const repoPython = join(REPO_ROOT, '.venv/bin/python');
  const pythonBin = existsSync(repoPython) ? repoPython : '/Users/otaviolemos/ml/falador/.venv/bin/python';
  const sidecarPath = join(REPO_ROOT, 'services/capture-sidecar.py');
  const out = execFileSync(
    pythonBin,
    [sidecarPath, '--list'],
    { encoding: 'utf8', timeout: 10000 },
  );
  const devices = JSON.parse(out) as { id: number; name: string; sampleRate: number }[];
  assert.ok(Array.isArray(devices));
  for (const d of devices) {
    assert.equal(typeof d.id, 'number');
    assert.ok(d.name.trim().length > 0);
    assert.ok(d.sampleRate > 0);
  }
});

test('capture valida backend (3 modos) e rejeita o ffmpeg removido', () => {
  // uma porta só; o tipo segue o backend (áudio → pcm16k, chat → phrase)
  assert.deepEqual(captureInput.outputs.map((o) => o.name), ['out_wav', 'out_txt']);
  assert.equal(captureInput.outputs[0].type, 'pcm16k');
  assert.equal(captureInput.outputs[1].type, 'phrase');
  for (const backend of ['sck', 'sounddevice', 'chat'] as const) {
    assert.equal(captureInput.validateParams!({ backend }).length, 0);
  }
  assert.ok(
    captureInput.validateParams!({ backend: 'ffmpeg' }).some((e) => e.path === 'params.backend'),
    'backend ffmpeg foi removido',
  );
  assert.deepEqual(captureInput.paramNames, ['backend', 'input', 'isDefault']);

  const badBackend = captureInput.validateParams!({ backend: 'invalido' });
  assert.ok(badBackend.some((e) => e.path === 'params.backend' && e.code === 'INVALID_PARAM'));

  const badInput = captureInput.validateParams!({ input: 123 });
  assert.ok(badInput.some((e) => e.path === 'params.input' && e.code === 'INVALID_PARAM'));
});

test('capture com backend chat não spawna binário, registra __registerChatInput e emite phrase em out', async () => {
  const reg = registerFaladorNodes(createRegistry());
  let sendChat: ChatSendFn | null = null;
  const phrases: Array<{ text: string; final: boolean; trace?: { turnId?: string; tCaptureMs?: number } }> = [];

  const rg = await runGraph(
    {
      version: 1,
      stopWhenSourcesDone: false,
      nodes: [
        {
          id: 'inp',
          type: 'capture',
          params: {
            backend: 'chat',
          },
        },
        { id: 'cap_p', type: 'out.speech', params: {} },
      ],
      edges: [
        { from: 'inp.out_txt', to: 'cap_p.in_txt', capacity: 8, overflow: 'block' },
      ],
      bindings: {
        inp: { __registerChatInput: (fn: ChatSendFn) => { sendChat = fn; } },
        cap_p: { __isAudioMuted: () => true, __onCaption: (c: { text: string; final: boolean; trace?: { turnId?: string; tCaptureMs?: number } }) => phrases.push(c) },
      },
    },
    reg,
  );

  for (let i = 0; i < 30 && !sendChat; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(sendChat, 'esperava __registerChatInput registrado');

  await sendChat!('Primeira pergunta');
  await sendChat!('   ');
  await sendChat!('');
  await sendChat!('Segunda pergunta');

  for (let i = 0; i < 50 && phrases.length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(rg.snapshot().nodes.inp.counters['input.chat.messages'], 2);
  await rg.stop('teste');
  await rg.done;

  assert.deepEqual(
    phrases.map((c) => c.text),
    ['Primeira pergunta', 'Segunda pergunta'],
  );
  for (const c of phrases) {
    assert.equal(typeof c.trace?.turnId, 'string');
    assert.ok((c.trace?.turnId?.length ?? 0) > 0);
    assert.equal(typeof c.trace?.tCaptureMs, 'number');
  }

  await sendChat!('após stop');
  assert.equal(phrases.length, 2);
});

test('porta única `out`: pcm16k em Apps/Mic, phrase em Chat', () => {
  const reg = registerFaladorNodes(createRegistry());
  for (const backend of ['sck', 'sounddevice'] as const) {
    const validated = validateFlow(
      {
        version: 1,
        nodes: [
          { id: 'inp', type: 'capture', params: { backend, input: '' } },
          { id: 'asr', type: 'asr.transcript', params: {} },
        ],
        edges: [{ from: 'inp.out_wav', to: 'asr.in_wav' }],
      },
      reg.asMap(),
    );
    assert.equal(validated.edges.length, 1);
  }
  validateFlow(
    {
      version: 1,
      nodes: [
        { id: 'inp', type: 'capture', params: { backend: 'chat' } },
        { id: 'snk', type: 'out.speech', params: {} },
      ],
      edges: [{ from: 'inp.out_txt', to: 'snk.in_txt' }],
    },
    reg.asMap(),
  );
  // Portas fixas: chat só EMITE em out_txt (out_wav fica mudo) — a validação aceita,
  // pois quem garante o comportamento é o create() por backend.
  validateFlow(
    {
      version: 1,
      nodes: [
        { id: 'inp', type: 'capture', params: { backend: 'chat' } },
        { id: 'asr', type: 'asr.transcript', params: {} },
      ],
      edges: [{ from: 'inp.out_wav', to: 'asr.in_wav' }],
    },
    reg.asMap(),
  );
});
