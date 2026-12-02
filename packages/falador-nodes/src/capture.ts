// falador-nodes — capture: canal de entrada (macOS), PCM16 mono 16k ou texto.
// SAÍDA: out (pcm16k) chunks crus de 80 ms ⇒ 2560 bytes @16k; no modo chat, out_text/parcs.
//
// Modos (params.backend) — 3, nada mais:
//   'sck' (Apps): ScreenCaptureKit (services/capture-sck.swift) — captura o áudio
//     RENDERIZADO pelos apps, SEM Multi-Output/BlackHole/routing. input = nome do app
//     ('Google Chrome', 'WhatsApp'); vazio = TODAS as apps menos o áudio do próprio
//     Falador (afplay/ffplay/omlx) → sem eco. Requer TCC de Gravação de Tela.
//   'sounddevice' (Mic): services/capture-sidecar.py (PortAudio) — captura 100%
//     (ffmpeg/avfoundation perde ~75% nesta máquina, AGENTS §4). input = nome do device
//     de entrada; vazio = device PADRÃO do sistema.
//   'chat' (default): texto via __registerChatInput (sem áudio; emite out_text e parcs).
//
// Rate e chunk são contrato fixo (16 kHz / 80 ms): todo consumidor de áudio é 16 kHz.
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { NodeCtx, NodeRuntime, NodeTypeDef } from '../../falador-graph/src/index.ts';
import { inheritTrace } from './trace.ts';

// defaults de caminho ancorados NO REPO (não no cwd do runner — testes rodam de
// packages/falador-nodes, o host da raiz; ambos precisam achar o sidecar).
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const SAMPLE_RATE = 16000;
const CHUNK_MS = 80;

// vazio = device PADRÃO do sistema (capture-sidecar resolve via PortAudio).
export function resolveSounddeviceInput(rawInput: string): string {
  return rawInput.trim().replace(/^:/, '').trim();
}

/** PIDs dos nossos serviços de áudio e do player da fala, para o SCK ignorar no modo "todos". */
async function ownAudioPids(explicit?: string): Promise<number[]> {
  if (explicit !== undefined) {
    return explicit.split(/[\s,]+/).map((n: string): number => Number(n)).filter((n: number) => Number.isFinite(n) && n > 0);
  }
  try {
    const { stdout } = await promisify(execFile)('pgrep', [
      '-f', 'services/(sts-sidecar|omni-sidecar)\\.py|mlx_audio/server\\.py|omlx serve|/afplay |/ffplay |/play-pcm ',
    ]);
    return stdout.split(/[\s,]+/).map((n: string): number => Number(n)).filter((n: number) => Number.isFinite(n) && n > 0);
  } catch {
    return []; // pgrep exit 1 = nenhum processo nosso rodando
  }
}

export const captureInput: NodeTypeDef = {
  type: 'capture',
  sourceOnly: true,
  paramNames: [
    'backend',
    'input',
    'isDefault',
  ],
  bindingNames: ['__registerChatInput'],
  inputs: [],
  // DUAS saídas fixas: áudio cru (Apps/Mic) e texto (Chat). Cada consumidor se liga na sua.
  outputs: [
    { name: 'out_wav', type: 'pcm16k', required: false },
    { name: 'out_txt', type: 'phrase', required: false },
  ],
  validateParams: (p) => {
    const errs: { path: string; code: string; message: string }[] = [];
    if (p.input !== undefined && typeof p.input !== 'string') {
      errs.push({ path: 'params.input', code: 'INVALID_PARAM', message: 'input deve ser string (nome do app ou do device; vazio = padrão)' });
    }
    if (p.isDefault !== undefined && typeof p.isDefault !== 'boolean') {
      errs.push({ path: 'params.isDefault', code: 'INVALID_PARAM', message: 'isDefault deve ser boolean' });
    }
    if (
      p.backend !== undefined &&
      p.backend !== 'sounddevice' &&
      p.backend !== 'sck' &&
      p.backend !== 'chat'
    ) {
      errs.push({ path: 'params.backend', code: 'INVALID_PARAM', message: "backend deve ser 'sck' (Apps) | 'sounddevice' (Mic) | 'chat'" });
    }
    return errs;
  },
  create: (ctx: NodeCtx): NodeRuntime => {
    const backend = (ctx.params.backend as string | undefined) ?? 'chat';
    const input = typeof ctx.params.input === 'string' ? ctx.params.input : '';
    const pythonPath = (ctx.params.pythonPath as string | undefined) ?? join(REPO_ROOT, '.venv/bin/python');
    const sidecarPath = (ctx.params.sidecarPath as string | undefined) ?? join(REPO_ROOT, 'services/capture-sidecar.py');
    const sckPath = (ctx.params.sckPath as string | undefined) ?? join(REPO_ROOT, 'services/capture-sck');

    const bytesPerChunk = Math.round((SAMPLE_RATE * CHUNK_MS) / 1000) * 2; // s16le mono
    let child: ChildProcessWithoutNullStreams | null = null;
    let stopped = false;
    let rest = Buffer.alloc(0);

    const emitText = async (raw: string): Promise<void> => {
      if (stopped || ctx.signal.aborted) return;
      const text = raw.trim();
      if (!text) return;
      const meta = inheritTrace(undefined, { tCaptureMs: Date.now() });
      ctx.metrics.counter('input.chat.messages', 1);
      await ctx.emit('out_txt', text, { meta });
    };

    // rede de segurança: QUALQUER process.exit() (normal ou via handler de sinal)
    // executa handlers 'exit' SÍNCRONOS — matar o child aqui garante que o
    // capture-sck/ffmpeg/sidecar não vira órfão capturando para sempre, mesmo
    // que stop() nunca rode (ex.: runner morto por sinal do host).
    const killChildOnExit = () => {
      const c = child;
      child = null;
      if (!c || c.killed || c.exitCode !== null) return;
      try {
        c.kill('SIGKILL');
      } catch { /* já morto */ }
    };
    process.on('exit', killChildOnExit);

    return {
      async start() {
        const register = ctx.bindings?.__registerChatInput as
          | ((fn: (t: string) => Promise<void>) => void)
          | undefined;
        if (register) register(emitText);
        if (backend === 'chat') {
          ctx.log('info', 'input: modo chat (sem áudio)');
          return;
        }
        // sck: ScreenCaptureKit por app (sem routing). Binário recompilado se ausente ou stale.
        const swiftPath = `${sckPath}.swift`;
        const needsBuild =
          backend === 'sck' &&
          (!existsSync(sckPath) || (existsSync(swiftPath) && statSync(swiftPath).mtimeMs > statSync(sckPath).mtimeMs));
        if (needsBuild) {
          ctx.log('info', 'compilando capture-sck.swift…');
          const infoPlistPath = `${sckPath}-info.plist`;
          const swiftArgs = existsSync(infoPlistPath)
            ? ['-O', swiftPath, '-o', sckPath, '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', infoPlistPath]
            : ['-O', swiftPath, '-o', sckPath];
          await promisify(execFile)('swiftc', swiftArgs);
        }
        const rawInput = input.trim();
        const sckApp = rawInput.replace(/^:/, '').trim();
        const isLegacyIndex = /^:\d+$/.test(rawInput);
        // Mic: vazio ⇒ device padrão do sistema (resolvido pelo PortAudio no sidecar).
        const sdDevice = resolveSounddeviceInput(input);
        // Nomes são resolvidos DENTRO do SCK, no momento do filtro — pega processo que subir depois.
        // Sem "python" genérico: PIDs vêm dos argumentos exatos dos nossos serviços;
        // afplay/ffplay são efêmeros e são resolvidos por nome dentro do SCK.
        const excludeNames = String(ctx.params.excludeNames ?? 'afplay,ffplay,play-pcm,omlx')
          .split(/[\s,]+/).map((s: string) => s.trim().toLowerCase()).filter(Boolean);
        const excludeArgs = backend === 'sck'
          ? [
              ...(await ownAudioPids(ctx.params.excludePids as string | undefined))
                .flatMap((p) => ['--exclude-pid', String(p)]),
              ...excludeNames.flatMap((n) => ['--exclude-name', n]),
            ]
          : [];
        const args = backend === 'sounddevice'
          ? [sidecarPath, '--device', sdDevice, '--rate', String(SAMPLE_RATE), '--chunk-ms', String(CHUNK_MS)]
          : (sckApp && sckApp !== 'auto' && !isLegacyIndex
            ? ['--app', sckApp, '--rate', String(SAMPLE_RATE), ...excludeArgs]
            : ['--rate', String(SAMPLE_RATE), ...excludeArgs]);
        const cmd = backend === 'sounddevice' ? pythonPath : sckPath;
        await new Promise<void>((resolve, reject) => {
          child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
          child.stderr.on('data', (d: Buffer) => {
            const s = d.toString().trim();
            if (!s) return;
            const isStartupInfo = /\[(capture-sck|capture-sidecar)\]\s+(PRONTO|aguardando)\b/i.test(s);
            ctx.log(isStartupInfo ? 'info' : 'warn', `capture: ${s.slice(0, 300)}`);
          });
          child.on('error', reject);
          child.on('spawn', () => resolve());
          child.on('exit', (code) => {
            if (!stopped) {
              ctx.log(code && code !== 0 ? 'error' : 'warn', `capture (${backend}) encerrou (code=${code})`);
            }
          });
          child.stdout.on('data', (buf: Buffer) => {
            if (stopped || ctx.signal.aborted) return;
            let acc = rest.length ? Buffer.concat([rest, buf]) : buf;
            while (acc.length >= bytesPerChunk) {
              const chunk = acc.subarray(0, bytesPerChunk);
              acc = acc.subarray(bytesPerChunk);
              void ctx.emit('out_wav', new Uint8Array(chunk)).catch(() => {
                /* edge fechada no stop: ignora */
              });
              ctx.metrics.counter('capture.chunks', 1);
              ctx.metrics.counter('capture.bytes', bytesPerChunk);
            }
            rest = Buffer.from(acc); // resto para o próximo chunk
          });
        });
      },
      async onInput() {},
      async stop() {
        stopped = true;
        process.off('exit', killChildOnExit);
        if (child) {
          try {
            child.kill('SIGTERM');
          } catch { /* já morto */ }
          child = null;
        }
      },
    };
  },
};
