// falador web host — servidor local ZERO-DEP que amarra a UI ao runner oficial (run-flow.mjs).
//   GET  /api/catalog                → catálogo JSON (spawn run-flow --catalog)
//   GET  /api/flows                  → lista de flows salvos (apps/tui/flows/*.json)
//   GET  /api/flows/<name>           → JSON do flow
//   POST /api/flows                  → { name, flow } salva
//   POST /api/run                    → { flow, flowName?, runSeconds? } ; eventos do runner como SSE (text/event-stream)
//   POST /api/run/reset-history      → { nodeId? } limpa histórico conversacional do llm.omlx em runtime
//   POST /api/gate                   → { nodeId, text|null } aprovação/edição/rejeição do human.approve
//   POST /api/stop                   → mata o run corrente
//   POST /api/session/export         → { saveMarkdown?, webhookUrl?, flowName? } exporta ata .md e/ou envia webhook
//   GET  /api/sessions              → { items: [{ name, size, updatedAt, preview }] } (sessions/*.md)
//   GET  /api/sessions/<name>       → { name, content } (ata .md de sessão antiga)
//   GET  /api/context                → lista docs RAG (tags, chunksCount, points, chars)
//   POST /api/context/doc            → indexa .md/.txt/.pdf/.yaml/.yml/.json com chunks BM25
//   estático: serve apps/web/dist (build) — um único processo para tudo.
// Executa APENAS local (127.0.0.1). Nada de rede externa (exceto webhook opt-in explícito).
import { spawn, spawnSync } from 'node:child_process';
import { createServer, get as httpGet, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { appendFileSync, readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync, lstatSync } from 'node:fs';
import { join, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { chunkDocument } from '../packages/falador-nodes/src/context-store.ts';
import { findLocalModelSnapshot } from '../packages/falador-nodes/src/asr-transcript.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'packages/falador-cli/run-flow.mjs');
const PTY_BRIDGE = join(ROOT, 'services/pty-bridge.py');
const MODEL_CAPS = join(ROOT, 'services/model-caps.py');
const VENV_PY = join(ROOT, '.venv', 'bin', 'python');

// Capacidade "faz streaming" por modelo, lida da própria classe no mlx-audio
// (implementa create_streaming_session). Cacheado: o script é Python e não roda a cada poll.
let modelCapsCache = { at: 0, data: {} };
function readModelCaps() {
  if (Date.now() - modelCapsCache.at < 10 * 60 * 1000) return modelCapsCache.data;
  try {
    const out = spawnSync(VENV_PY, [MODEL_CAPS], { encoding: 'utf8', timeout: 60_000 });
    const data = JSON.parse(out.stdout || '{}');
    modelCapsCache = { at: Date.now(), data: typeof data === 'object' && data ? data : {} };
  } catch {
    modelCapsCache = { at: Date.now(), data: {} };
  }
  return modelCapsCache.data;
}

const TRANSLATION_NAME_RE = /translategemma|hy-mt|nllb|seamless|madlad|tower/i;
let translationCapsCache = { at: 0, ids: [] };
function readTranslationModels(omlxIds, cacheIds) {
  if (Date.now() - translationCapsCache.at >= 10 * 60 * 1000) {
    const detected = new Set();
    const hubDir = join(process.env.HOME ?? '', '.cache', 'huggingface', 'hub');
    if (existsSync(hubDir)) {
      for (const dir of readdirSync(hubDir)) {
        if (!dir.startsWith('models--')) continue;
        const id = dir.replace(/^models--/, '').replace(/--/g, '/');
        if (TRANSLATION_NAME_RE.test(id)) {
          detected.add(id);
          continue;
        }
        const snapsDir = join(hubDir, dir, 'snapshots');
        if (!existsSync(snapsDir)) continue;
        try {
          for (const snap of readdirSync(snapsDir)) {
            const sp = join(snapsDir, snap);
            const readme = join(sp, 'README.md');
            if (existsSync(readme)) {
              const head = readFileSync(readme, 'utf8').slice(0, 2000);
              if (/pipeline_tag:\s*translation\b/i.test(head) || /^\s*-\s*translation\s*$/im.test(head)) {
                detected.add(id);
                break;
              }
            }
            const jinja = join(sp, 'chat_template.jinja');
            if (existsSync(jinja) && /source_lang_code/.test(readFileSync(jinja, 'utf8'))) {
              detected.add(id);
              break;
            }
            const cfgPath = join(sp, 'config.json');
            if (existsSync(cfgPath)) {
              const cfg = readFileSync(cfgPath, 'utf8');
              if (/M2M100|Nllb|SeamlessM4T/i.test(cfg)) {
                detected.add(id);
                break;
              }
            }
          }
        } catch { /* ignora snapshot inacessível */ }
      }
    }
    translationCapsCache = { at: Date.now(), ids: [...detected] };
  }
  const byShort = new Set(translationCapsCache.ids.map((id) => id.split('/').pop()?.toLowerCase()));
  const out = new Set();
  for (const id of [...omlxIds, ...cacheIds]) {
    const tail = id.split('/').pop()?.split('--').pop()?.toLowerCase() ?? '';
    if (TRANSLATION_NAME_RE.test(id) || translationCapsCache.ids.includes(id) || (tail && byShort.has(tail))) {
      out.add(id);
    }
  }
  return [...out];
}
const PTY_BUFFER_MAX_BYTES = 64 * 1024;
const FLOWS_DIR = process.env.FALADOR_FLOWS_DIR || join(ROOT, 'apps/tui/flows');
const DIST = join(ROOT, 'apps/web/dist');
const LOG_FILES = { omlx: 'omlx.log', asr: 'asr.log', tts: 'tts.log', omni: 'omni.log', web: 'web.log', splash: 'splash.log' };
const PORT = Number(process.env.FALADOR_WEB_PORT ?? 8787);

// Carrega chaves do `.env.falador` quando o host não está via faladorctl (que sourcing
// faz na inicialização). Sem isso os nós OMLX respondem 401 "API key required".
// Procura em mais de um lugar: um worktree/branch NÃO tem `.env.falador` (é gitignored),
// então caímos para o checkout principal ($HOME/ml/falador) e, por fim, FALADOR_ENV_FILE.
{
  const candidates = [
    process.env.FALADOR_ENV_FILE,
    join(ROOT, '.env.falador'),
    join(process.env.HOME ?? '', 'ml', 'falador', '.env.falador'),
  ].filter((p) => typeof p === 'string' && p.length > 0);
  for (const file of candidates) {
    try {
      const text = readFileSync(file, 'utf8');
      for (const line of text.split('\n')) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/);
        if (!m || process.env[m[1]]) continue;
        const v = m[2].replace(/^['"]|['"]$/g, '').trim();
        if (v) process.env[m[1]] = v;
      }
    } catch { /* arquivo ausente nesta candidata — tenta a próxima */ }
  }
  // Fallback: lê auth.api_key de ~/.omlx/settings.json se FALADOR_OMLX_API_KEY não estiver no env
  if (!process.env.FALADOR_OMLX_API_KEY) {
    try {
      const omlxSettings = JSON.parse(readFileSync(join(process.env.HOME ?? '', '.omlx', 'settings.json'), 'utf8'));
      const k = typeof omlxSettings?.auth?.api_key === 'string' ? omlxSettings.auth.api_key.trim() : '';
      if (k) process.env.FALADOR_OMLX_API_KEY = k;
    } catch { /* sem settings.json local */ }
  }
}

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const ALLOWED_DOC_EXTS = new Set(['.md', '.markdown', '.txt', '.pdf', '.yaml', '.yml', '.json']);

function getOmlxUrl() {
  return process.env.FALADOR_OMLX_URL || 'http://127.0.0.1:8080';
}
// omlx >= 0.8 exige Bearer. Injeta a key (já no ambiente do host) em TODA
// chamada ao :8080 — sem isso o health/model probe gera 401 "API key required".
function omlxGet(url, opts, cb) {
  let sameHost = false;
  try { sameHost = new URL(url).host === new URL(getOmlxUrl()).host; } catch { /* URL relativa */ }
  const key = sameHost ? process.env.FALADOR_OMLX_API_KEY?.trim() : '';
  return httpGet(url, key ? { ...opts, headers: { ...(opts?.headers), authorization: `Bearer ${key}` } } : opts, cb);
}
function getAsrUrl() {
  return process.env.FALADOR_ASR_URL || 'http://127.0.0.1:8090';
}
function getTtsUrl() {
  return process.env.FALADOR_TTS_URL || 'http://127.0.0.1:8091';
}
function getOmniUrl() {
  return process.env.FALADOR_OMNI_URL || 'http://127.0.0.1:8092';
}
function getSplashUrl() {
  return process.env.FALADOR_SPLASH_URL || 'http://127.0.0.1:8000';
}
const TEXT_MODEL = 'LFM3-1.7B-MLX-4bit';

function probeHttpOk(url, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = omlxGet(url, { timeout: timeoutMs }, (r) => {
      r.resume();
      resolve(typeof r.statusCode === 'number' && r.statusCode >= 200 && r.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

function probeTcpOk(urlStr, timeoutMs = 1200) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
      const socket = netConnect({ host: u.hostname, port });
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    } catch {
      resolve(false);
    }
  });
}

function getContextDir() {
  return process.env.FALADOR_CONTEXT_DIR || join(ROOT, 'context');
}
function getContextFile() {
  return join(getContextDir(), 'docs.json');
}
function getSessionsDir() {
  return process.env.FALADOR_SESSIONS_DIR || join(ROOT, 'sessions');
}
function getLogsDir() {
  return process.env.FALADOR_LOGS_DIR || join(ROOT, 'logs');
}

let currentRun = null; // { child, clients:Set<res>, stopRequested }
let windowAudioMuted = false;
const ptySessions = new Map(); // id -> { id, proc, shell, cwd, cols, rows, buffer, bufferBytes, clients, alive, exitCode }

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function killPtySession(id) {
  const session = ptySessions.get(id);
  if (!session) return false;
  ptySessions.delete(id);
  session.alive = false;
  try {
    if (session.proc.exitCode === null) session.proc.kill('SIGTERM');
  } catch { /* já morto */ }
  const killTimer = setTimeout(() => {
    try {
      if (session.proc.exitCode === null) session.proc.kill('SIGKILL');
    } catch { /* já morto */ }
  }, 500);
  killTimer.unref?.();
  for (const clientRes of session.clients) {
    try { clientRes.end(); } catch { /* já fechado */ }
  }
  session.clients.clear();
  return true;
}

function killAllPtySessions() {
  for (const id of [...ptySessions.keys()]) {
    killPtySession(id);
  }
}

function createPtySession({ cols, rows, cwd } = {}) {
  const id = randomUUID();
  const shell = process.env.SHELL || '/bin/zsh';
  const resolvedCwd = (typeof cwd === 'string' && cwd.trim() && existsSync(cwd.trim())) ? cwd.trim() : ROOT;
  const c = clampInt(cols, 80, 1, 500);
  const r = clampInt(rows, 24, 1, 200);

  const proc = spawn(
    'python3',
    [PTY_BRIDGE, '--cols', String(c), '--rows', String(r), '--cwd', resolvedCwd, '--shell', shell],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  const session = {
    id,
    proc,
    shell,
    cwd: resolvedCwd,
    cols: c,
    rows: r,
    buffer: [],
    bufferBytes: 0,
    clients: new Set(),
    alive: true,
    exitCode: null,
  };
  ptySessions.set(id, session);

  let outBuf = '';
  proc.stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
    let idx;
    while ((idx = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, idx).trim();
      outBuf = outBuf.slice(idx + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'output' && typeof ev.data === 'string') {
        session.buffer.push(ev.data);
        session.bufferBytes += Buffer.byteLength(ev.data, 'utf8');
        while (session.bufferBytes > PTY_BUFFER_MAX_BYTES && session.buffer.length > 0) {
          const dropped = session.buffer.shift();
          session.bufferBytes -= Buffer.byteLength(dropped, 'utf8');
        }
        const payload = `event: output\ndata: ${JSON.stringify({ data: ev.data })}\n\n`;
        for (const clientRes of session.clients) {
          try { clientRes.write(payload); } catch { /* cliente fechado */ }
        }
      } else if (ev.type === 'exit') {
        session.alive = false;
        session.exitCode = typeof ev.code === 'number' ? ev.code : 0;
        const payload = `event: exit\ndata: ${JSON.stringify({ code: session.exitCode })}\n\n`;
        for (const clientRes of session.clients) {
          try {
            clientRes.write(payload);
            clientRes.end();
          } catch { /* já fechado */ }
        }
        session.clients.clear();
      }
    }
  });

  proc.stderr.on('data', (d) => {
    const raw = d.toString('utf8').trim();
    if (raw) appendWebLog(`[pty_stderr] ${raw.slice(0, 500)}`);
  });

  proc.on('error', (err) => {
    appendWebLog(`[pty] spawn_error: ${String(err?.message ?? err).slice(0, 500)}`);
    session.alive = false;
    session.exitCode = -1;
    const payload = `event: exit\ndata: ${JSON.stringify({ code: -1 })}\n\n`;
    for (const clientRes of session.clients) {
      try {
        clientRes.write(payload);
        clientRes.end();
      } catch { /* já fechado */ }
    }
    session.clients.clear();
  });

  proc.on('exit', (code) => {
    if (session.alive) {
      session.alive = false;
      session.exitCode = typeof code === 'number' ? code : -1;
      const payload = `event: exit\ndata: ${JSON.stringify({ code: session.exitCode })}\n\n`;
      for (const clientRes of session.clients) {
        try {
          clientRes.write(payload);
          clientRes.end();
        } catch { /* já fechado */ }
      }
      session.clients.clear();
    }
    setTimeout(() => ptySessions.delete(id), 60_000).unref?.();
  });

  return session;
}

// Carência antes de parar um run cujo ÚLTIMO cliente SSE desconectou (reload/troca de
// view). Se um cliente reconectar dentro dela, o stop é cancelado. Assim um reload não
// deixa run zumbi e o próximo run não leva 409.
function clientStopGraceMs() {
  const v = Number(process.env.FALADOR_RUN_IDLE_STOP_MS ?? 5000);
  return Number.isFinite(v) && v >= 0 ? v : 5000;
}

function createEmptySession(flowName = 'sessao') {
  return {
    startedAt: new Date().toISOString(),
    endedAt: null,
    flowName,
    captions: [], // { ts, nodeId, kind, text, trace? }
    approved: [], // { ts, nodeId, text }
    agentSteps: [], // { ts, nodeId, step, phase, tool, args?, ok?, durationMs?, dryRun? }
    execucoes: [], // { id, ts, nodeId, step, tool, host, transport, command, output, exitCode, durationMs, dryRun, ok, truncated, timedOut? }
    topics: [],
    traces: [],
    audit: [], // ADR-012: trilha de auditoria estruturada { runId, seq, ts, op, nodeId, ... }
  };
}

let sessionBuffer = createEmptySession();

// ---- Contexto & RAG genérico (100% on-device) ----

function loadDocs() {
  try {
    const parsed = JSON.parse(readFileSync(getContextFile(), 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveDocs(docs) {
  const dir = getContextDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(getContextFile(), JSON.stringify(docs, null, 2));
}

// chamada síncrona (stream:false) ao omlx — enable_thinking:false OBRIGATÓRIO (LFM3)
function omlxChat(messages, maxTokens = 256) {
  return new Promise((resolve) => {
    const body = JSON.stringify({
      model: TEXT_MODEL,
      messages,
      temperature: 0.2,
      max_tokens: maxTokens,
      stream: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    const key = process.env.FALADOR_OMLX_API_KEY?.trim();
    const req = httpRequest(
      `${getOmlxUrl()}/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        timeout: 10000,
      },
      (r) => {
        let out = '';
        r.on('data', (d) => (out += d));
        r.on('end', () => {
          try {
            resolve(JSON.parse(out).choices?.[0]?.message?.content ?? '');
          } catch {
            resolve('');
          }
        });
      },
    );
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
    req.end(body);
  });
}

// LFM3 pode devolver JSON ou linhas — extrai lista de strings defensivamente
function parseList(raw) {
  if (!raw || !raw.trim()) return [];
  const m = raw.match(/\[[\s\S]*\]/);
  if (m) {
    try {
      const a = JSON.parse(m[0]);
      if (Array.isArray(a)) return a.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 6);
    } catch { /* cai p/ linhas */ }
  }
  return raw
    .split('\n')
    .map((s) => s.replace(/^[-*\d.\s]+/, '').trim())
    .filter((s) => s.length > 1 && s.length < 120)
    .slice(0, 6);
}

async function extractPoints(text) {
  try {
    const raw = await omlxChat([
      {
        role: 'system',
        content: 'Você extrai pontos-chave objetivos de documentos técnicos e runbooks. Responda APENAS com um array JSON de até 3 strings curtas em português.',
      },
      {
        role: 'user',
        content: 'Extraia até 3 pontos-chave objetivos deste documento:\n\n' + text.slice(0, 6000),
      },
    ], 200);
    return parseList(raw);
  } catch {
    return [];
  }
}

// PDF → texto via pdftotext (poppler, já instalado) — zero dependência nova
function pdfToText(buf) {
  return new Promise((resolve) => {
    const tmp = join(tmpdir(), `falador-doc-${randomUUID()}.pdf`);
    writeFileSync(tmp, buf);
    const child = spawn('pdftotext', [tmp, '-'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const done = (txt) => {
      try { unlinkSync(tmp); } catch { /* já removido */ }
      resolve(txt);
    };
    child.on('exit', () => done(out));
    child.on('error', () => done(''));
  });
}

// ---- Sessão & Exportação (ADR-006 Fase 6) ----

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function summarizeTraces(traces) {
  const asr = [];
  const turn = [];
  const llmTtft = [];
  const decision = [];
  const total = [];

  for (const t of traces) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.tAsrFinalMs === 'number' && typeof t.tAsrFirstMs === 'number') {
      asr.push(Math.max(0, t.tAsrFinalMs - t.tAsrFirstMs));
    }
    if (typeof t.tTurnMs === 'number' && typeof t.tAsrFinalMs === 'number') {
      turn.push(Math.max(0, t.tTurnMs - t.tAsrFinalMs));
    }
    const baseLlm = typeof t.tTurnMs === 'number' ? t.tTurnMs : t.tAsrFinalMs;
    if (typeof t.tLlmTtftMs === 'number' && typeof baseLlm === 'number') {
      llmTtft.push(Math.max(0, t.tLlmTtftMs - baseLlm));
    }
    if (typeof t.tDecisionMs === 'number' && typeof t.tLlmFinalMs === 'number') {
      decision.push(Math.max(0, t.tDecisionMs - t.tLlmFinalMs));
    }
    const endTotal = typeof t.tDecisionMs === 'number' ? t.tDecisionMs : t.tLlmTtftMs;
    if (typeof endTotal === 'number' && typeof t.tAsrFinalMs === 'number') {
      total.push(Math.max(0, endTotal - t.tAsrFinalMs));
    }
  }

  return {
    samples: traces.length,
    asrMs: { p50: percentile(asr, 50), p95: percentile(asr, 95) },
    turnMs: { p50: percentile(turn, 50), p95: percentile(turn, 95) },
    llmTtftMs: { p50: percentile(llmTtft, 50), p95: percentile(llmTtft, 95) },
    decisionMs: { p50: percentile(decision, 50), p95: percentile(decision, 95) },
    totalMs: { p50: percentile(total, 50), p95: percentile(total, 95) },
  };
}

function formatSessionMarkdown(session, latencySummary) {
  const lines = [];
  lines.push(`# Sessão Falador — ${session.flowName}`);
  lines.push('');
  lines.push(`- **Início:** ${session.startedAt}`);
  lines.push(`- **Fim:** ${session.endedAt ?? new Date().toISOString()}`);
  lines.push(`- **Fluxo:** \`${session.flowName}\``);
  if (session.topics.length > 0) {
    lines.push(`- **Tópicos:** ${session.topics.join(', ')}`);
  }
  lines.push('');

  const transcriptions = session.captions.filter((c) => c.kind === 'transcription');
  const suggestions = session.captions.filter((c) => c.kind !== 'transcription');

  lines.push('## Transcrições');
  lines.push('');
  if (transcriptions.length === 0) {
    lines.push('_Nenhuma transcrição registrada._');
  } else {
    for (const c of transcriptions) {
      lines.push(`- [${c.ts}] (${c.nodeId}) ${c.text}`);
    }
  }
  lines.push('');

  lines.push('## Sugestões e Diagnósticos');
  lines.push('');
  if (suggestions.length === 0) {
    lines.push('_Nenhuma sugestão ou diagnóstico registrado._');
  } else {
    for (const c of suggestions) {
      lines.push(`- [${c.ts}] (${c.nodeId}) ${c.text}`);
    }
  }
  lines.push('');

  lines.push('## Aprovações e Comandos');
  lines.push('');
  if (session.approved.length === 0) {
    lines.push('_Nenhuma aprovação manual registrada._');
  } else {
    for (const a of session.approved) {
      lines.push(`- [${a.ts}] (${a.nodeId}) \`${a.text}\``);
    }
  }
  lines.push('');

  if (Array.isArray(session.audit) && session.audit.length > 0) {
    lines.push('## Auditoria (trilha estruturada)');
    lines.push('');
    for (const a of session.audit) {
      const when = new Date(a.ts).toISOString();
      const parts = [`[${when}]`, `#${a.seq}`, a.op];
      if (a.tool) parts.push(`\`${a.tool}\``);
      if (a.risk) parts.push(`risco=${a.risk}`);
      if (a.gate) parts.push(`gate=${a.gate}`);
      if (typeof a.ok === 'boolean') parts.push(a.ok ? 'ok' : 'FALHOU');
      if (typeof a.exitCode === 'number') parts.push(`exit=${a.exitCode}`);
      if (typeof a.durationMs === 'number') parts.push(`${a.durationMs}ms`);
      if (a.op === 'goal_validation' && a.validation) parts.push(`achieved=${a.validation.achieved} conf=${a.validation.confidence}`);
      if (a.op === 'agent_final') parts.push(`goalAchieved=${a.goalAchieved === true}`);
      lines.push(`- ${parts.join(' · ')}`);
    }
    lines.push('');
  }

  if (Array.isArray(session.agentSteps) && session.agentSteps.length > 0) {
    lines.push('## Passos do Agente (Tools)');
    lines.push('');
    for (const s of session.agentSteps) {
      const status =
        s.phase === 'calling'
          ? 'chamando'
          : s.phase === 'rejected'
            ? 'rejeitado'
            : s.phase === 'repeated'
              ? 'repetido'
              : s.dryRun
                ? 'dry-run'
                : s.ok === false
                  ? 'erro'
                  : 'ok';
      const dur = typeof s.durationMs === 'number' ? ` (${s.durationMs}ms)` : '';
      lines.push(`- [${s.ts}] (${s.nodeId}) Passo ${s.step}: \`${s.tool}\` — ${status}${dur}`);
    }
    lines.push('');
  }

  if (Array.isArray(session.execucoes) && session.execucoes.length > 0) {
    lines.push('## Execuções');
    lines.push('');
    for (const e of session.execucoes) {
      const dur = typeof e.durationMs === 'number' ? ` (${e.durationMs}ms)` : '';
      lines.push(`### ${e.tool} · ${e.host} · exit=${e.exitCode ?? 'null'}${dur}`);
      lines.push('');
      lines.push('```sh');
      lines.push(String(e.command ?? ''));
      lines.push('```');
      lines.push('');
      if (e.output) {
        lines.push('```');
        lines.push(String(e.output).trimEnd());
        lines.push('```');
        lines.push('');
      }
    }
  }

  lines.push('## Resumo de Latência');
  lines.push('');
  const fmt = (stat) => (stat.p50 == null ? '—' : `p50=${stat.p50}ms / p95=${stat.p95}ms`);
  lines.push(`- **Amostras de trace:** ${latencySummary.samples}`);
  lines.push(`- **ASR:** ${fmt(latencySummary.asrMs)}`);
  lines.push(`- **Turn Detector:** ${fmt(latencySummary.turnMs)}`);
  lines.push(`- **LLM TTFT:** ${fmt(latencySummary.llmTtftMs)}`);
  lines.push(`- **Decisão d1:** ${fmt(latencySummary.decisionMs)}`);
  lines.push(`- **Total:** ${fmt(latencySummary.totalMs)}`);
  lines.push('');

  return lines.join('\n');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function buildMarkdownFilename(flowName) {
  const now = new Date();
  const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}_${pad2(now.getHours())}-${pad2(now.getMinutes())}`;
  const slug = String(flowName || 'sessao')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'sessao';
  return `${stamp}-${slug}.md`;
}

function classifyFlowTranscriptionSinks(flow) {
  const asrIds = new Set((flow?.nodes ?? []).filter((n) => String(n.type ?? '').startsWith('asr')).map((n) => n.id));
  const transcription = new Set();
  for (const n of flow?.nodes ?? []) {
    if (n.type !== 'out.speech') continue;
    const edge = (flow?.edges ?? []).find((e) => String(e.to ?? '').split('.')[0] === n.id);
    const src = edge ? String(edge.from ?? '').split('.')[0] : '';
    if (asrIds.has(src)) transcription.add(n.id);
  }
  return transcription;
}

function formatLogTimestamp(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function appendWebLog(msg) {
  try {
    const dir = getLogsDir();
    mkdirSync(dir, { recursive: true });
    const clean = String(msg ?? '').replace(/\r?\n/g, ' ').trim();
    if (!clean) return;
    appendFileSync(join(dir, LOG_FILES.web), `[${formatLogTimestamp()}] ${clean}\n`, 'utf-8');
  } catch { /* nunca falha o servidor por erro de escrita no log */ }
}

// Nome de flow é usado como nome de arquivo: nunca pode escapar de FLOWS_DIR.
// Aceita letras/números/._- (sem começar com '.'), resolve e confirma o diretório.
function safeFlowPath(rawName) {
  const name = String(rawName ?? '').replace(/\.json$/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
  const dir = resolve(FLOWS_DIR);
  const p = resolve(join(dir, name + '.json'));
  if (!p.startsWith(dir + '/')) return null;
  return { name, path: p };
}

// Mesma blindagem de safeFlowPath, aplicada a sessions/*.md: nome sem barras,
// resolve() + checagem do diretório raiz. Symlink é rejeitado no handler via lstat.
function safeSessionPath(rawName) {
  const name = String(rawName ?? '').replace(/\.md$/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
  const dir = resolve(getSessionsDir());
  const p = resolve(join(dir, name + '.md'));
  if (!p.startsWith(dir + '/')) return null;
  return { name: name + '.md', path: p };
}

function json(res, code, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(data);
}

const MAX_BODY_BYTES = 32 * 1024 * 1024;

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      total += c.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error(`corpo excede o limite de ${maxBytes} bytes`);
        err.statusCode = 413;
        req.destroy();
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')); }
      catch (e) {
        // JSON inválido é erro do CLIENTE (400), não do servidor (500)
        e.statusCode = 400;
        reject(e);
      }
    });
    req.on('error', (e) => { if (!aborted) reject(e); });
  });
}

function broadcast(event, data) {
  if (!currentRun) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  if (Array.isArray(currentRun.history)) {
    currentRun.history.push(payload);
    if (currentRun.history.length > 500) currentRun.history.shift();
  }
  for (const res of [...currentRun.clients]) {
    try {
      if (!res.destroyed && !res.writableEnded) res.write(payload);
      else currentRun.clients.delete(res);
    } catch {
      currentRun.clients.delete(res);
    }
  }
}

function writeRunStdin(obj) {
  const run = currentRun;
  if (!run || run.stopRequested) return false;
  const stdin = run.child?.stdin;
  if (!stdin || stdin.destroyed || stdin.writableEnded || !stdin.writable || run.child.exitCode !== null) {
    return false;
  }
  try {
    stdin.write(JSON.stringify(obj) + '\n', () => {});
    return true;
  } catch {
    return false;
  }
}

function startRun(flow, runSeconds, flowName, testMode) {
  if (currentRun) return { error: 'run já em andamento (POST /api/stop antes)' };
  // O retrato do run vai para o tmp do SISTEMA (nunca em apps/tui/flows): é lixo de runtime,
  // não é workflow, e não deve aparecer na lista de flows nem sujar o repositório.
  const tmp = join(tmpdir(), `falador-run-${process.pid}-${Date.now()}.json`);
  writeFileSync(tmp, JSON.stringify(flow));
  const args = [CLI, tmp];
  if (runSeconds) args.push('--run-seconds', String(runSeconds));
  if (testMode) args.push('--test-mode');
  const child = spawn('node', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, FALADOR_AUDIO_MUTED: windowAudioMuted ? '1' : '0' },
  });
  // Evita Unhandled 'error' event (write EPIPE) quando o child fecha o stdin durante stop/SIGTERM
  child.stdin?.on('error', () => {});
  const clients = new Set();
  const history = [];
  const transcriptionSinks = classifyFlowTranscriptionSinks(flow);
  sessionBuffer = createEmptySession(flowName || flow?.name || 'sessao');
  let resolveExit;
  const exitPromise = new Promise((r) => { resolveExit = r; });
  const runEntry = { child, clients, history, stopRequested: false, exitPromise, testMode: !!testMode, runId: null, sse: null };
  currentRun = runEntry;
  let clientStopTimer = null;
  const sses = (res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.on('error', () => { clients.delete(res); });
    res.write(`event: attached\ndata: {}\n\n`);
    for (const item of history) res.write(item);
    clients.add(res);
    // um cliente (re)conectou: cancela a parada agendada por desconexão
    if (clientStopTimer) { clearTimeout(clientStopTimer); clientStopTimer = null; }
    res.on('close', () => {
      clients.delete(res);
      if (clients.size !== 0) return;
      if (!currentRun || currentRun.child !== child) return;
      if (clientStopTimer) return; // já existe um stop agendado para este run
      clientStopTimer = setTimeout(() => {
        clientStopTimer = null;
        // revalida no disparo: run trocado, cliente reconectado ou child já morto
        if (!currentRun || currentRun.child !== child || clients.size !== 0 || child.exitCode !== null) return;
        currentRun.stopRequested = true;
        try { child.kill('SIGTERM'); } catch { /* já morto */ }
      }, clientStopGraceMs());
      clientStopTimer.unref?.();
    });
  };
  runEntry.sse = sses;
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'caption' && ev.final && typeof ev.text === 'string' && ev.text.trim()) {
        sessionBuffer.captions.push({
          ts: new Date().toISOString(),
          nodeId: String(ev.nodeId ?? ''),
          kind: ev.kind === 'stt' || transcriptionSinks.has(String(ev.nodeId ?? '')) ? 'transcription' : 'suggestion',
          text: ev.text.trim(),
          ...(ev.trace ? { trace: ev.trace } : {}),
        });
        if (sessionBuffer.captions.length > 500) sessionBuffer.captions.shift();
        if (ev.trace && typeof ev.trace === 'object') {
          sessionBuffer.traces.push(ev.trace);
          if (sessionBuffer.traces.length > 500) sessionBuffer.traces.shift();
        }
      }
      if (ev.type === 'audit') {
        sessionBuffer.audit.push(ev);
        if (sessionBuffer.audit.length > 1000) sessionBuffer.audit.shift();
      }
      if (ev.type === 'agent_step') {
        sessionBuffer.agentSteps.push({
          ts: new Date().toISOString(),
          nodeId: String(ev.nodeId ?? ''),
          step: typeof ev.step === 'number' ? ev.step : 0,
          phase: String(ev.phase ?? ''),
          tool: String(ev.tool ?? ''),
          ...(ev.args && typeof ev.args === 'object' ? { args: ev.args } : {}),
          ...(typeof ev.ok === 'boolean' ? { ok: ev.ok } : {}),
          ...(typeof ev.durationMs === 'number' ? { durationMs: ev.durationMs } : {}),
          ...(typeof ev.dryRun === 'boolean' ? { dryRun: ev.dryRun } : {}),
          ...(typeof ev.output === 'string' ? { output: ev.output } : {}),
          ...(typeof ev.exitCode === 'number' ? { exitCode: ev.exitCode } : {}),
          ...(typeof ev.host === 'string' ? { host: ev.host } : {}),
          ...(typeof ev.transport === 'string' ? { transport: ev.transport } : {}),
          ...(typeof ev.truncated === 'boolean' ? { truncated: ev.truncated } : {}),
          ...(typeof ev.timedOut === 'boolean' ? { timedOut: ev.timedOut } : {}),
        });
        if (sessionBuffer.agentSteps.length > 500) sessionBuffer.agentSteps.shift();

        const isExecTool =
          String(ev.tool ?? '').startsWith('exec_') ||
          (typeof ev.transport === 'string' && ev.transport.startsWith('mcp'));
        if (String(ev.phase ?? '') === 'result' && isExecTool) {
          const cmd =
            ev.args && typeof ev.args === 'object' && typeof ev.args.command === 'string'
              ? String(ev.args.command)
              : '';
          const idx = sessionBuffer.execucoes.findIndex((item) => item.id === `${String(ev.nodeId ?? '')}:${typeof ev.step === 'number' ? ev.step : 0}`);
          const entry = {
            id: `${String(ev.nodeId ?? '')}:${typeof ev.step === 'number' ? ev.step : 0}`,
            ts: new Date().toISOString(),
            nodeId: String(ev.nodeId ?? ''),
            step: typeof ev.step === 'number' ? ev.step : 0,
            tool: String(ev.tool ?? ''),
            host: typeof ev.host === 'string' ? ev.host : 'local',
            transport: typeof ev.transport === 'string' ? ev.transport : 'local',
            command: cmd,
            output: typeof ev.output === 'string' ? ev.output : '',
            exitCode: typeof ev.exitCode === 'number' ? ev.exitCode : null,
            status: 'done',
            ...(typeof ev.durationMs === 'number' ? { durationMs: ev.durationMs } : {}),
            ...(typeof ev.dryRun === 'boolean' ? { dryRun: ev.dryRun } : {}),
            ...(typeof ev.ok === 'boolean' ? { ok: ev.ok } : {}),
            ...(typeof ev.truncated === 'boolean' ? { truncated: ev.truncated } : {}),
          };
          if (idx >= 0) sessionBuffer.execucoes[idx] = { ...sessionBuffer.execucoes[idx], ...entry };
          else sessionBuffer.execucoes.push(entry);
          if (sessionBuffer.execucoes.length > 500) sessionBuffer.execucoes.shift();
        }
      }
      if (ev.type === 'exec_start') {
        const id = String(ev.id ?? `${ev.nodeId ?? ''}:${ev.ts ?? Date.now()}`);
        const entry = {
          id,
          ts: new Date(typeof ev.ts === 'number' ? ev.ts : Date.now()).toISOString(),
          nodeId: String(ev.nodeId ?? ''),
          step: 0,
          tool: ev.transport === 'ssh' ? 'exec_ssh' : 'exec_local',
          host: typeof ev.host === 'string' ? ev.host : 'local',
          ...(typeof ev.bastion === 'string' && ev.bastion ? { bastion: ev.bastion } : {}),
          transport: typeof ev.transport === 'string' ? ev.transport : 'local',
          command: String(ev.command ?? ''),
          output: '',
          stdout: '',
          stderr: '',
          exitCode: null,
          dryRun: ev.dryRun === true,
          status: 'running',
        };
        const idx = sessionBuffer.execucoes.findIndex((item) => item.id === id);
        if (idx >= 0) sessionBuffer.execucoes[idx] = { ...sessionBuffer.execucoes[idx], ...entry };
        else sessionBuffer.execucoes.push(entry);
        if (sessionBuffer.execucoes.length > 500) sessionBuffer.execucoes.shift();
      }
      if (ev.type === 'exec_chunk') {
        const id = String(ev.id ?? '');
        const target = sessionBuffer.execucoes.find((item) => item.id === id);
        if (target && typeof ev.text === 'string') {
          const stream = ev.stream === 'stderr' ? 'stderr' : 'stdout';
          target[stream] = `${target[stream] ?? ''}${ev.text}`;
          const prefix = stream === 'stderr' ? '[stderr] ' : '';
          target.output = `${target.output ?? ''}${prefix}${ev.text}`;
        }
      }
      if (ev.type === 'exec_end') {
        const id = String(ev.id ?? '');
        const target = sessionBuffer.execucoes.find((item) => item.id === id);
        if (target) {
          target.status = 'done';
          target.exitCode = typeof ev.exitCode === 'number' ? ev.exitCode : null;
          if (typeof ev.durationMs === 'number') target.durationMs = ev.durationMs;
          if (typeof ev.ok === 'boolean') target.ok = ev.ok;
          if (typeof ev.truncated === 'boolean') target.truncated = ev.truncated;
        }
      }
      if (ev.type === 'execution') {
        const id = String(ev.id ?? `${ev.nodeId ?? ''}:exec:${ev.ts ?? Date.now()}`);
        const idx = sessionBuffer.execucoes.findIndex((item) => item.id === id);
        const entry = {
          id,
          ts: new Date(typeof ev.ts === 'number' ? ev.ts : Date.now()).toISOString(),
          nodeId: String(ev.nodeId ?? ''),
          step: typeof ev.step === 'number' ? ev.step : 0,
          tool: String(ev.tool ?? 'exec.command'),
          host: typeof ev.host === 'string' ? ev.host : 'local',
          ...(typeof ev.bastion === 'string' && ev.bastion ? { bastion: ev.bastion } : {}),
          transport: typeof ev.transport === 'string' ? ev.transport : 'local',
          command: String(ev.command ?? ''),
          output: typeof ev.output === 'string' ? ev.output : '',
          exitCode: typeof ev.exitCode === 'number' ? ev.exitCode : null,
          status: 'done',
          ...(typeof ev.durationMs === 'number' ? { durationMs: ev.durationMs } : {}),
          ...(typeof ev.dryRun === 'boolean' ? { dryRun: ev.dryRun } : {}),
          ...(typeof ev.ok === 'boolean' ? { ok: ev.ok } : {}),
          ...(typeof ev.truncated === 'boolean' ? { truncated: ev.truncated } : {}),
          ...(ev.sshTransportError === true ? { sshTransportError: true } : {}),
        };
        if (idx >= 0) sessionBuffer.execucoes[idx] = { ...sessionBuffer.execucoes[idx], ...entry };
        else sessionBuffer.execucoes.push(entry);
        if (sessionBuffer.execucoes.length > 500) sessionBuffer.execucoes.shift();
      }
      // undici keep-alive: o child do runner pode não sair sozinho no fim do run
      // (lição §4) — emitido run_stopped/summary, encerra o child e libera o next run.
      if (ev.type === 'summary' || ev.type === 'run_stopped') {
        runEntry.stopRequested = true;
        if (ev.type === 'summary' && currentRun && currentRun.testMode) {
          try {
            const dir = join(ROOT, 'logs', 'test-runs');
            mkdirSync(dir, { recursive: true });
            const rid = currentRun.runId || `run-${Date.now()}`;
            writeFileSync(join(dir, `${rid}.json`), JSON.stringify({ runId: rid, flow: flowName || flow?.name, testMode: true, summary: ev.summary, results: ev.results, ts: Date.now() }, null, 2));
          } catch (e) { appendWebLog(`[test-runs] falha ao gravar: ${String(e?.message ?? e)}`); }
        }
        setTimeout(() => {
          try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* race de exit */ }
        }, 300);
      }
      if (ev.type === 'run_started') {
        if (currentRun) currentRun.runId = ev.runId ?? currentRun.runId;
        appendWebLog(`[runner] run_started flow=${flowName || flow?.name || 'sessao'} runId=${ev.runId ?? ''}`.trim());
      } else if (ev.type === 'node_error') {
        if (ev.code === 'log_info') {
          appendWebLog(`[runner] info [${ev.nodeId ?? '?'}]: ${String(ev.message ?? '').slice(0, 500)}`);
        } else {
          appendWebLog(`[runner] node_error [${ev.nodeId ?? '?'}] (${ev.code ?? 'error'}): ${String(ev.message ?? '').slice(0, 500)}`);
        }
      } else if (ev.type === 'flow_invalid') {
        appendWebLog(`[runner] flow_invalid: ${String(ev.error ?? JSON.stringify(ev)).slice(0, 500)}`);
      } else if (ev.type === 'edge_overflow') {
        appendWebLog(`[runner] edge_overflow: ${JSON.stringify(ev).slice(0, 500)}`);
      } else if (ev.type === 'run_stopped') {
        appendWebLog(`[runner] run_stopped runId=${ev.runId ?? ''} reason=${ev.reason ?? ''}`.trim());
      }
      broadcast('runner', ev);
    }
  });
  child.stderr.on('data', (d) => {
    const raw = d.toString();
    for (const l of raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      appendWebLog(`[runner_stderr] ${l.slice(0, 500)}`);
    }
    const line = raw.trim();
    broadcast('runner_stderr', { line });
  });
  child.on('error', (err) => {
    appendWebLog(`[runner] spawn_error: ${String(err?.message ?? err).slice(0, 500)}`);
  });
  child.on('exit', (code) => {
    try { unlinkSync(tmp); } catch { /* já removido */ }
    if (code && code !== 0) {
      appendWebLog(`[runner] exit code=${code}`);
    }
    sessionBuffer.endedAt = new Date().toISOString();
    broadcast('ended', { code });
    for (const res of clients) {
      try { res.end(); } catch { /* já fechado */ }
    }
    if (currentRun === runEntry) currentRun = null;
    resolveExit();
  });
  return { sse: sses, pid: child.pid };
}

async function handleApi(req, res, pathname, opts = {}) {
  const spawnSvc = opts.spawnFn ?? spawn;
  if (pathname === '/api/catalog') {
    const child = spawn('node', [CLI, '--catalog'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('exit', () => { try { json(res, 200, JSON.parse(out)); } catch { json(res, 500, { error: 'catálogo inválido' }); } });
    return true;
  }
  if (pathname === '/api/flows' && req.method === 'GET') {
    if (!existsSync(FLOWS_DIR)) mkdirSync(FLOWS_DIR, { recursive: true });
    const files = readdirSync(FLOWS_DIR).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
    const flows = files.map((f) => {
      let description = '';
      try { description = JSON.parse(readFileSync(join(FLOWS_DIR, f), 'utf-8')).description ?? ''; } catch { /* corrompido */ }
      return { name: f.replace(/\.json$/, ''), description };
    });
    return json(res, 200, { flows }), true;
  }
  if (pathname === '/api/services/status' && req.method === 'GET') {
    const fetchJsonQuick = (url) => new Promise((resolve) => {
      const req2 = httpGet(url, { timeout: 1500 }, (r) => {
        let out = '';
        r.on('data', (d) => (out += d));
        r.on('end', () => {
          try { resolve(r.statusCode && r.statusCode < 400 ? JSON.parse(out) : null); }
          catch { resolve(null); }
        });
      });
      req2.on('error', () => resolve(null));
      req2.on('timeout', () => { req2.destroy(); resolve(null); });
    });
    const [asr, omlx, ttsHealth, omniHealth, splash] = await Promise.all([
      probeTcpOk(getAsrUrl()),
      probeHttpOk(`${getOmlxUrl()}/v1/models`),
      fetchJsonQuick(`${getTtsUrl()}/health`),
      fetchJsonQuick(`${getOmniUrl()}/health`),
      probeTcpOk(getSplashUrl()),
    ]);
    const tts = ttsHealth !== null && ttsHealth?.ready !== false;
    const omni = omniHealth !== null && omniHealth?.ready !== false;
    return json(
      res,
      200,
      {
        services: { web: true, asr, omlx, tts, omni, splash },
        loadedModels: {
          tts: typeof ttsHealth?.model === 'string' ? ttsHealth.model : null,
          omni: typeof omniHealth?.model === 'string' ? omniHealth.model : null,
        },
        ts: Date.now(),
      },
      { 'Cache-Control': 'no-store' },
    ), true;
  }
const ALLOWED_SERVICES = new Set(['omlx', 'asr', 'tts', 'omni', 'splash']);

function parseServiceNames(raw) {
  if (!Array.isArray(raw)) return { names: [], invalid: [] };
  const filtered = raw.filter((s) => typeof s === 'string' && s !== 'web');
  const invalid = filtered.filter((s) => !ALLOWED_SERVICES.has(s));
  return { names: filtered, invalid };
}

  if (pathname === '/api/services/start' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      // NUNCA chamar faladorctl sem nomes: "stop" sem args mata TODOS (incl. o próprio web :8787).
      // 'web' é o host — nunca é gerenciado por aqui.
      const { names, invalid } = parseServiceNames(body?.services);
      if (invalid.length > 0) {
        return json(res, 400, { ok: false, error: `serviço inválido: ${invalid.join(', ')}` }), true;
      }
      if (!names.length) return json(res, 200, { ok: true, started: false, services: [] }), true;

      const requestedModels = body?.models && typeof body.models === 'object' ? body.models : {};
      const resolvedEnv = { ...process.env };
      const resolvedModels = {};
      const toRestart = [];

      const fetchJsonQuick = (url) => new Promise((resolve) => {
        const req2 = httpGet(url, { timeout: 1500 }, (r) => {
          let out = '';
          r.on('data', (d) => (out += d));
          r.on('end', () => {
            try { resolve(r.statusCode && r.statusCode < 400 ? JSON.parse(out) : null); }
            catch { resolve(null); }
          });
        });
        req2.on('error', () => resolve(null));
        req2.on('timeout', () => { req2.destroy(); resolve(null); });
      });

      const envKeyBySvc = { asr: 'FALADOR_ASR_MODEL', tts: 'FALADOR_TTS_MODEL', omni: 'FALADOR_OMNI_MODEL' };
      for (const svc of ['asr', 'tts', 'omni']) {
        if (!names.includes(svc)) continue;
        const reqModel = typeof requestedModels[svc] === 'string' ? requestedModels[svc].trim() : '';
        if (!reqModel) continue;
        const resolved = findLocalModelSnapshot(reqModel);
        if (!resolved) {
          return json(res, 400, {
            ok: false,
            error: `Modelo '${reqModel}' selecionado na tela para '${svc}' não foi encontrado localmente (sem fallback).`,
          }), true;
        }
        resolvedEnv[envKeyBySvc[svc]] = resolved;
        resolvedModels[svc] = resolved;
        if (svc === 'tts' || svc === 'omni') {
          const base = svc === 'tts' ? getTtsUrl() : getOmniUrl();
          const h = await fetchJsonQuick(`${base}/health`);
          if (h && typeof h.model === 'string' && h.model !== resolved) {
            toRestart.push(svc);
          }
        } else if (svc === 'asr') {
          const asrHttp = getAsrUrl().replace(/^ws:/, 'http:').replace(/\/v1\/realtime\/?$/, '');
          const m = await fetchJsonQuick(`${asrHttp}/v1/models`);
          const loadedIds = Array.isArray(m?.data) ? m.data.map((x) => x.id).filter(Boolean) : [];
          if (loadedIds.length > 0 && !loadedIds.some((id) => id === resolved || id === reqModel || id.endsWith(`/${reqModel}`) || resolved.endsWith(`/${id}`))) {
            toRestart.push('asr');
          }
        }
      }

      if (toRestart.length > 0) {
        const stopChild = spawnSvc('./faladorctl', ['stop', ...toRestart], {
          cwd: ROOT, detached: true, stdio: 'ignore', env: resolvedEnv,
        });
        stopChild.on('exit', () => {
          const startChild = spawnSvc('./faladorctl', ['start', ...names], {
            cwd: ROOT, detached: true, stdio: 'ignore', env: { ...resolvedEnv, FALADOR_SKIP_BUILD: '1' },
          });
          startChild.unref?.();
        });
        stopChild.unref?.();
      } else {
        const child = spawnSvc('./faladorctl', ['start', ...names], {
          cwd: ROOT, detached: true, stdio: 'ignore', env: { ...resolvedEnv, FALADOR_SKIP_BUILD: '1' },
        });
        child.unref?.();
      }
      return json(res, 200, { ok: true, started: true, services: names, restarted: toRestart, resolvedModels }), true;
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e) }), true;
    }
  }
  if (pathname === '/api/services/stop' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const { names, invalid } = parseServiceNames(body?.services);
      if (invalid.length > 0) {
        return json(res, 400, { ok: false, error: `serviço inválido: ${invalid.join(', ')}` }), true;
      }
      if (!names.length) return json(res, 200, { ok: true, stopped: false, services: [] }), true;
      const child = spawn('./faladorctl', ['stop', ...names], {
        cwd: ROOT, detached: true, stdio: 'ignore',
      });
      child.unref();
      return json(res, 200, { ok: true, stopped: true, services: names }), true;
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e) }), true;
    }
  }
  if (pathname === '/api/models' && req.method === 'GET') {
    // Fonte única: GET /v1/models do omlx (:8080) com model_type de cada modelo.
    const omlxData = await new Promise((resolve) => {
      let out = '';
      const h = omlxGet(`${getOmlxUrl()}/v1/models`, { timeout: 2500 }, (r) => {
        r.on('data', (d) => (out += d));
        r.on('end', () => {
          try {
            const parsed = JSON.parse(out);
            resolve(Array.isArray(parsed?.data) ? parsed.data : []);
          } catch { resolve([]); }
        });
      });
      h.on('error', () => resolve([]));
      h.on('timeout', () => { h.destroy(); resolve([]); });
    });
    const omlx = omlxData.map((m) => m.id).filter(Boolean);
    const details = omlxData
      .filter((m) => m && typeof m.id === 'string')
      .map((m) => ({
        id: m.id,
        model_type: typeof m.model_type === 'string' ? m.model_type : 'llm',
        max_model_len: typeof m.max_model_len === 'number' ? m.max_model_len : null,
      }));
    const cacheDir = join(process.env.HOME ?? '', '.cache', 'huggingface', 'hub');
    const cache = existsSync(cacheDir)
      ? readdirSync(cacheDir)
          .filter((d) => {
            if (!d.startsWith('models--')) return false;
            const snapsDir = join(cacheDir, d, 'snapshots');
            if (!existsSync(snapsDir)) return false;
            try {
              for (const snap of readdirSync(snapsDir)) {
                const snapPath = join(snapsDir, snap);
                const files = readdirSync(snapPath);
                if (files.some((f) => f.endsWith('.safetensors') || f.endsWith('.gguf') || f.endsWith('.npz'))) {
                  return true;
                }
              }
            } catch { /* snapshot inacessível */ }
            return false;
          })
          .map((d) => d.replace(/^models--/, '').replace(/--/g, '/'))
      : [];
    const caps = readModelCaps();
    const streaming = cache.filter((id) => caps[id] === true);
    const translation = readTranslationModels(omlx, cache);
    return json(res, 200, { omlx, cache, details, streaming, translation }, { 'Cache-Control': 'no-store' }), true;
  }
  if (pathname === '/api/omlx/voices' && req.method === 'GET') {
    const noStore = { 'Cache-Control': 'no-store' };
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const model = String(u.searchParams.get('model') ?? '').trim();
    if (!model || model === '—' || model === '-') {
      return json(res, 200, { model: '', voices: [] }, noStore), true;
    }
    const voices = await new Promise((resolve) => {
      let out = '';
      const h = omlxGet(`${getOmlxUrl()}/v1/audio/voices?model=${encodeURIComponent(model)}`, { timeout: 2500 }, (r) => {
        r.on('data', (d) => (out += d));
        r.on('end', () => {
          try {
            const parsed = JSON.parse(out);
            resolve(Array.isArray(parsed?.voices) ? parsed.voices : []);
          } catch { resolve([]); }
        });
      });
      h.on('error', () => resolve([]));
      h.on('timeout', () => { h.destroy(); resolve([]); });
    });
    return json(res, 200, { model, voices }, noStore), true;
  }
  if (pathname === '/api/sidecar/voices' && req.method === 'GET') {
    // Speakers nativos do modelo TTS carregado no sidecar (:8091/:8092).
    // A UI usa obrigatoriamente esta lista no dropdown de voz (nunca vazia).
    const noStore = { 'Cache-Control': 'no-store' };
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const raw = String(u.searchParams.get('url') ?? '').trim() || getTtsUrl();
    let base;
    try {
      base = new URL(raw);
    } catch {
      return json(res, 400, { error: 'url inválida' }, noStore), true;
    }
    // Só loopback: o host web nunca fala com máquina de fora.
    if (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(base.hostname)) {
      return json(res, 400, { error: 'url deve ser loopback (http://127.0.0.1:porta)' }, noStore), true;
    }
    const voices = await new Promise((resolve) => {
      let out = '';
      const h = httpGet(`${base.origin}/voices`, { timeout: 2500 }, (r) => {
        r.on('data', (d) => (out += d));
        r.on('end', () => {
          try {
            const parsed = JSON.parse(out);
            resolve({
              voices: Array.isArray(parsed?.voices) ? parsed.voices : [],
              languages: Array.isArray(parsed?.languages) ? parsed.languages : [],
            });
          } catch { resolve({ voices: [], languages: [] }); }
        });
      });
      h.on('error', () => resolve({ voices: [], languages: [] }));
      h.on('timeout', () => { h.destroy(); resolve({ voices: [], languages: [] }); });
    });
    return json(res, 200, { url: base.origin, ...voices }, noStore), true;
  }
  if (pathname === '/api/apps' && req.method === 'GET') {
    // apps rodando via ScreenCaptureKit (--list) — picker de captura por app (W10)
    const bin = join(ROOT, 'services/capture-sck');
    if (!existsSync(bin)) return json(res, 200, { apps: [], note: 'capture-sck ainda não compilado (rode um flow sck primeiro)' }), true;
    const child = spawn(bin, ['--list'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let settled = false;
    const reply = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(to);
      json(res, 200, payload);
    };
    const to = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* já morto */ }
      reply({ apps: [], note: 'timeout ao listar apps' });
    }, 6000);
    child.on('error', (err) => reply({ apps: [], note: `erro ao listar apps: ${err.message}` }));
    child.stdout.on('data', (d) => (out += d));
    child.on('exit', () => {
      try {
        const raw = JSON.parse(out).map((a) => ({
          ...a,
          name: String(a.name ?? '').replace(/[\u200e\u200f]/g, '').trim(),
        }));
        // Mantém SOMENTE apps reais de voz / chamadas / browsers (Meet/Teams web) / mídia.
        // Exclui helpers/xpc do macOS (ex: Preencher Automaticamente, Open and Save Panel) e utilitários sem voz.
        const APPLE_AUDIO_BUNDLES = new Set(['com.apple.Safari', 'com.apple.FaceTime', 'com.apple.QuickTimePlayerX', 'com.apple.Music', 'com.apple.TV']);
        const VOICE_APP_RE = /\b(teams|zoom|meet|chrome|safari|firefox|arc|brave|edge|opera|vivaldi|whatsapp|discord|slack|telegram|facetime|webex|skype|signal|quicktime|spotify|music|vlc|iina|loom|krisp|obs|gather|around|tuple|pop|huddle|phone)\b/i;
        const SKIP_HELPER_RE = /(helper|xpc|service|agent|daemon|preencher|open and save)/i;
        const apps = raw.filter((a) => {
          if (!a.bundleId || !a.name) return false;
          if (SKIP_HELPER_RE.test(a.bundleId) || SKIP_HELPER_RE.test(a.name)) return false;
          if (a.bundleId.startsWith('com.apple.') && !APPLE_AUDIO_BUNDLES.has(a.bundleId)) return false;
          return VOICE_APP_RE.test(a.name) || VOICE_APP_RE.test(a.bundleId);
        });
        reply({ apps });
      } catch { reply({ apps: [] }); }
    });
    return true;
  }
  if (pathname === '/api/mics' && req.method === 'GET') {
    // Microfones/dispositivos de entrada via capture-sidecar --list (PortAudio).
    // Indices PortAudio ≠ avfoundation; por isso a UI lista daqui, não do ffmpeg.
    const pythonPath = join(ROOT, '.venv', 'bin', 'python');
    const sidecar = join(ROOT, 'services', 'capture-sidecar.py');
    if (!existsSync(sidecar)) {
      return json(res, 200, { mics: [], note: 'capture-sidecar.py ausente' }), true;
    }
    const child = spawn(existsSync(pythonPath) ? pythonPath : 'python3', [sidecar, '--list'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    let settled = false;
    const reply = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(to);
      res.setHeader('Cache-Control', 'no-store');
      json(res, 200, payload);
    };
    const to = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* já morto */ }
      reply({ mics: [], note: 'timeout ao listar microfones' });
    }, 6000);
    child.on('error', (err) => reply({ mics: [], note: `erro ao listar microfones: ${err.message}` }));
    child.stdout.on('data', (d) => (out += d));
    child.on('exit', () => {
      try {
        const mics = JSON.parse(out);
        reply({ mics: Array.isArray(mics) ? mics : [] });
      } catch {
        reply({ mics: [], note: 'saída do capture-sidecar inválida' });
      }
    });
    return true;
  }
  if (pathname === '/api/logs' && req.method === 'GET') {
    // Logs dos 4 serviços residentes (omlx/asr/tts via faladorctl e web via appendWebLog/host).
    // Allowlist fixa de nomes: nunca lê caminho arbitrário.
    const noStore = { 'Cache-Control': 'no-store' };
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const name = String(u.searchParams.get('name') ?? 'web').trim().toLowerCase();
    const file = Object.hasOwn(LOG_FILES, name) ? LOG_FILES[name] : null;
    if (!file) return json(res, 400, { error: `nome inválido (use: ${Object.keys(LOG_FILES).join(', ')})` }, noStore), true;
    const maxLines = Math.min(Math.max(Number(u.searchParams.get('lines')) || 200, 1), 2000);
    const p = join(getLogsDir(), file);
    if (!existsSync(p)) {
      return json(res, 200, { name, path: p, lines: [], total: 0, truncated: false, note: 'log ainda não existe — suba os serviços com ./faladorctl start' }, noStore), true;
    }
    // Remove eventuais bytes NUL esparsos caso um log aberto via `>` (sem O_APPEND) tenha sido truncado.
    const raw = readFileSync(p, 'utf-8').replace(/\0+/g, '');
    const all = raw ? raw.split(/\r?\n/) : [];
    while (all.length && all[all.length - 1] === '') all.pop();
    const tail = all.slice(-maxLines);
    return json(res, 200, { name, path: p, lines: tail, total: all.length, truncated: all.length > tail.length }, noStore), true;
  }
  if (pathname === '/api/logs/clear' && req.method === 'POST') {
    const body = await readBody(req);
    const noStore = { 'Cache-Control': 'no-store' };
    let targets;
    if (body.names === undefined) {
      targets = Object.keys(LOG_FILES);
    } else {
      if (!Array.isArray(body.names)) {
        return json(res, 400, { error: `names deve ser array (use: ${Object.keys(LOG_FILES).join(', ')})` }, noStore), true;
      }
      const normalized = body.names.map((n) => String(n ?? '').trim().toLowerCase());
      const invalid = normalized.filter((n) => !Object.hasOwn(LOG_FILES, n));
      if (invalid.length > 0) {
        return json(res, 400, { error: `nome inválido (${invalid.join(', ')}); use: ${Object.keys(LOG_FILES).join(', ')}` }, noStore), true;
      }
      targets = [...new Set(normalized)];
    }
    const dir = getLogsDir();
    if (targets.length > 0) mkdirSync(dir, { recursive: true });
    for (const name of targets) {
      writeFileSync(join(dir, LOG_FILES[name]), '', 'utf-8');
    }
    return json(res, 200, { ok: true, cleared: targets }, noStore), true;
  }
  if (pathname.startsWith('/api/flows/') && req.method === 'GET') {
    const safe = safeFlowPath(decodeURIComponent(pathname.slice('/api/flows/'.length)));
    if (!safe || !existsSync(safe.path)) { res.writeHead(404); return res.end('not found'), true; }
    const flow = JSON.parse(readFileSync(safe.path, 'utf-8'));
    return json(res, 200, { name: safe.name, flow }), true;
  }
  if (pathname.startsWith('/api/flows/') && req.method === 'DELETE') {
    const safe = safeFlowPath(decodeURIComponent(pathname.slice('/api/flows/'.length)));
    if (!safe || !existsSync(safe.path)) { res.writeHead(404); return res.end('not found'), true; }
    unlinkSync(safe.path);
    return json(res, 200, { ok: true, deleted: safe.name }), true;
  }
  if (pathname === '/api/flows' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.name || !body.flow) return json(res, 400, { error: 'name e flow obrigatórios' }), true;
    const safe = safeFlowPath(body.name);
    if (!safe) return json(res, 400, { error: 'nome de flow inválido (use letras/números/._-, sem barras)' }), true;
    if (!existsSync(FLOWS_DIR)) mkdirSync(FLOWS_DIR, { recursive: true });
    // descrição vai DENTRO do flow (um arquivo, uma verdade); rename apaga o antigo
    const flow = { ...body.flow, description: body.flow.description ?? '' };
    writeFileSync(safe.path, JSON.stringify(flow, null, 2));
    if (body.renameFrom && body.renameFrom !== body.name) {
      const old = safeFlowPath(body.renameFrom);
      if (old && existsSync(old.path)) { try { unlinkSync(old.path); } catch { /* busy */ } }
    }
    return json(res, 200, { ok: true, name: safe.name }), true;
  }
  if (pathname === '/api/events' && req.method === 'GET') {
    // janela do console ANEXA ao run atual; nunca inicia um novo run
    if (!currentRun || typeof currentRun.sse !== 'function') {
      return json(res, 409, { error: 'nenhum run em andamento' }), true;
    }
    currentRun.sse(res);
    return true;
  }
  if (pathname === '/api/audio-mute' && req.method === 'GET') {
    return json(res, 200, { muted: windowAudioMuted }, { 'Cache-Control': 'no-store' }), true;
  }
  if (pathname === '/api/audio-mute' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.muted !== 'boolean') {
      return json(res, 400, { error: 'muted boolean obrigatório' }), true;
    }
    windowAudioMuted = body.muted;
    writeRunStdin({ type: 'audio_mute', muted: windowAudioMuted });
    return json(res, 200, { ok: true, muted: windowAudioMuted }), true;
  }
  if (pathname === '/api/run' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.flow) {
      appendWebLog('[api/run] 400 flow obrigatório');
      return json(res, 400, { error: 'flow obrigatório' }), true;
    }
    if (typeof body.muted === 'boolean') {
      windowAudioMuted = body.muted;
    }
    const r = startRun(body.flow, body.runSeconds ?? 0, body.flowName, body.testMode === true);
    if (r.error) {
      appendWebLog(`[api/run] 409 ${r.error}`);
      return json(res, 409, r), true;
    }
    r.sse(res);
    return true;
  }
  if (pathname === '/api/run/reset-history' && req.method === 'POST') {
    const body = await readBody(req);
    const nodeId = typeof body.nodeId === 'string' && body.nodeId.trim() ? body.nodeId.trim() : '*';
    if (!currentRun) {
      return json(res, 200, { ok: true, sent: false, nodeId, note: 'nenhum run em andamento' }), true;
    }
    const sent = writeRunStdin({ type: 'reset_history', nodeId });
    return json(res, 200, { ok: true, sent, nodeId }), true;
  }
  if (pathname === '/api/run/chat' && req.method === 'POST') {
    const body = await readBody(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return json(res, 400, { error: 'text obrigatório' }), true;
    const nodeId = typeof body.nodeId === 'string' && body.nodeId.trim() ? body.nodeId.trim() : '*';
    if (!currentRun) {
      return json(res, 409, { error: 'nenhum run em andamento' }), true;
    }
    const sent = writeRunStdin({ type: 'chat_input', nodeId, text });
    if (sent && sessionBuffer) {
      sessionBuffer.captions.push({ ts: new Date().toISOString(), nodeId, kind: 'transcription', text });
    }
    return json(res, 200, { ok: true, sent, nodeId }), true;
  }
  if (pathname === '/api/gate' && req.method === 'POST') {
    // aprovação/edição/rejeição do human.approve: {"nodeId","text"|null}
    if (!currentRun) return json(res, 409, { error: 'nenhum run' }), true;
    const body = await readBody(req);
    if (!body.nodeId) return json(res, 400, { error: 'nodeId obrigatório' }), true;
    if (typeof body.text === 'string' && body.text.trim()) {
      sessionBuffer.approved.push({
        ts: new Date().toISOString(),
        nodeId: String(body.nodeId),
        text: body.text.trim(),
      });
    }
    writeRunStdin({
      type: 'gate_action', nodeId: body.nodeId, text: body.text ?? null,
      ...(typeof body.rejectionText === 'string' && body.rejectionText.trim() ? { rejectionText: body.rejectionText.trim() } : {}),
    });
    // todas as janelas (aba + console) removem o card do gate ao ser respondido
    broadcast('runner', { type: 'gate_cancelled', nodeId: String(body.nodeId), reason: 'answered' });
    return json(res, 200, { ok: true }), true;
  }
  if (pathname === '/api/stop' && req.method === 'POST') {
    const run = currentRun;
    if (!run) return json(res, 200, { ok: 'nenhum run' }), true;
    run.stopRequested = true;
    try { run.child.kill('SIGTERM'); } catch { /* já morto */ }
    const killTimer = setTimeout(() => {
      try { if (run.child.exitCode === null) run.child.kill('SIGKILL'); } catch { /* já morto */ }
    }, 2800);
    killTimer.unref?.();
    await Promise.race([run.exitPromise, new Promise((r) => setTimeout(r, 3300))]);
    clearTimeout(killTimer);
    if (currentRun === run) currentRun = null;
    return json(res, 200, { ok: true }), true;
  }
  if (pathname === '/api/sessions' && req.method === 'GET') {
    const noStore = { 'Cache-Control': 'no-store' };
    const dir = getSessionsDir();
    if (!existsSync(dir)) return json(res, 200, { items: [] }, noStore), true;
    const items = readdirSync(dir)
      .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
      .map((f) => {
        try {
          const p = join(dir, f);
          const st = lstatSync(p);
          if (!st.isFile() || st.isSymbolicLink()) return null;
          const content = readFileSync(p, 'utf8');
          return {
            name: f,
            size: st.size,
            updatedAt: new Date(st.mtimeMs).toISOString(),
            preview: content.replace(/\s+/g, ' ').trim().slice(0, 180),
            _mtimeMs: st.mtimeMs,
          };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b._mtimeMs - a._mtimeMs)
      .map(({ _mtimeMs, ...item }) => item);
    return json(res, 200, { items }, noStore), true;
  }
  if (pathname.startsWith('/api/sessions/') && req.method === 'GET') {
    const noStore = { 'Cache-Control': 'no-store' };
    let raw;
    try { raw = decodeURIComponent(pathname.slice('/api/sessions/'.length)); }
    catch { return json(res, 400, { error: 'nome de sessão inválido' }, noStore), true; }
    const safe = safeSessionPath(raw);
    if (!safe) return json(res, 400, { error: 'nome de sessão inválido (use letras/números/._-, sem barras)' }, noStore), true;
    let st;
    try { st = lstatSync(safe.path); }
    catch (e) {
      if (e?.code === 'ENOENT') return json(res, 404, { error: 'sessão não encontrada' }, noStore), true;
      return json(res, 400, { error: 'nome de sessão inválido' }, noStore), true;
    }
    if (!st.isFile() || st.isSymbolicLink()) return json(res, 400, { error: 'nome de sessão inválido' }, noStore), true;
    return json(res, 200, { name: safe.name, content: readFileSync(safe.path, 'utf8') }, noStore), true;
  }
  if (pathname === '/api/session/export' && req.method === 'POST') {
    const body = await readBody(req);
    const flowName = (typeof body.flowName === 'string' && body.flowName.trim())
      ? body.flowName.trim()
      : (sessionBuffer.flowName || 'sessao');
    const sessionSnapshot = {
      ...sessionBuffer,
      flowName,
      endedAt: sessionBuffer.endedAt ?? new Date().toISOString(),
    };
    const latencySummary = summarizeTraces(sessionSnapshot.traces);
    const result = { ok: true };

    if (body.saveMarkdown !== false) {
      const sessionsDir = getSessionsDir();
      if (!existsSync(sessionsDir)) mkdirSync(sessionsDir, { recursive: true });
      const fileName = buildMarkdownFilename(flowName);
      const mdPath = join(sessionsDir, fileName);
      writeFileSync(mdPath, formatSessionMarkdown(sessionSnapshot, latencySummary), 'utf-8');
      result.markdownPath = mdPath;
    }

    const rawWebhook = typeof body.webhookUrl === 'string' && body.webhookUrl.trim()
      ? body.webhookUrl.trim()
      : (body.useEnvWebhook === true && process.env.FALADOR_WEBHOOK_URL ? process.env.FALADOR_WEBHOOK_URL.trim() : '');

    if (rawWebhook) {
      try {
        const resp = await fetch(rawWebhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...sessionSnapshot,
            latencySummary,
          }),
          signal: AbortSignal.timeout(5000),
        });
        result.webhookStatus = resp.status;
      } catch (err) {
        result.webhookError = String(err?.message ?? err);
      }
    }

    return json(res, 200, result), true;
  }
  if (pathname === '/api/context' && req.method === 'GET') {
    const docs = loadDocs().map((d) => ({
      id: d.id ?? d.name,
      name: d.name,
      tags: Array.isArray(d.tags) ? d.tags : [],
      addedAt: d.addedAt ?? null,
      points: Array.isArray(d.points) ? d.points : [],
      chunksCount: Array.isArray(d.chunks) ? d.chunks.length : 0,
      chars: typeof d.text === 'string' ? d.text.length : 0,
    }));
    return json(res, 200, { docs }), true;
  }
  if (pathname === '/api/context/doc' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.name || typeof body.name !== 'string') return json(res, 400, { error: 'name obrigatório' }), true;
    const ext = extname(body.name).toLowerCase();
    if (ext && !ALLOWED_DOC_EXTS.has(ext)) {
      return json(res, 400, { error: `extensão não suportada (${ext}); use .md, .txt, .pdf, .yaml, .yml ou .json` }), true;
    }
    const text = body.pdfB64 ? await pdfToText(Buffer.from(body.pdfB64, 'base64')) : String(body.text ?? '');
    if (!text.trim()) return json(res, 400, { error: 'documento vazio (PDF sem camada de texto ou arquivo vazio)' }), true;
    const tags = Array.isArray(body.tags)
      ? body.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const chunks = chunkDocument(body.name, text, { tags });
    const points = await extractPoints(text);
    const addedAt = new Date().toISOString();
    const id = randomUUID();
    const docs = loadDocs().filter((d) => d.name !== body.name);
    docs.push({ id, name: body.name, tags, addedAt, points, chunks, text });
    saveDocs(docs);
    return json(res, 200, { id, name: body.name, tags, addedAt, points, chunksCount: chunks.length, chars: text.length }), true;
  }
  if (pathname === '/api/context/remove' && req.method === 'POST') {
    const body = await readBody(req);
    saveDocs(loadDocs().filter((d) => d.name !== body.name));
    return json(res, 200, { ok: true }), true;
  }
  if (pathname === '/api/context/topics' && req.method === 'POST') {
    const body = await readBody(req);
    const raw = await omlxChat([
      { role: 'system', content: 'Você detecta tópicos técnicos numa conversa. Responda APENAS com um array JSON de 3 a 5 strings curtas (1-2 palavras).' },
      { role: 'user', content: 'Detecte os tópicos técnicos desta fala:\n\n' + String(body.text ?? '').slice(0, 2000) },
    ], 120);
    const topics = parseList(raw);
    for (const t of topics) {
      if (!sessionBuffer.topics.includes(t)) sessionBuffer.topics.push(t);
    }
    return json(res, 200, { topics }), true;
  }
  if (pathname === '/api/terminal/session' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.id === 'string' && body.id.trim()) {
      const existing = ptySessions.get(body.id.trim());
      if (existing && existing.alive) {
        return json(res, 200, { id: existing.id, shell: existing.shell, cwd: existing.cwd, alive: true }), true;
      }
    }
    const s = createPtySession({ cols: body.cols, rows: body.rows, cwd: body.cwd });
    return json(res, 200, { id: s.id, shell: s.shell, cwd: s.cwd, alive: true }), true;
  }
  if (pathname === '/api/terminal/stream' && req.method === 'GET') {
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const id = u.searchParams.get('id') || '';
    const session = id ? ptySessions.get(id) : null;
    if (!session) return json(res, 404, { error: 'sessão de terminal não encontrada' }), true;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const chunk of session.buffer) {
      res.write(`event: output\ndata: ${JSON.stringify({ data: chunk })}\n\n`);
    }
    if (!session.alive) {
      res.write(`event: exit\ndata: ${JSON.stringify({ code: session.exitCode ?? 0 })}\n\n`);
      res.end();
      return true;
    }
    session.clients.add(res);
    res.on('close', () => { session.clients.delete(res); });
    return true;
  }
  if (pathname === '/api/terminal/input' && req.method === 'POST') {
    const body = await readBody(req);
    const session = typeof body.id === 'string' ? ptySessions.get(body.id) : null;
    if (!session || !session.alive) {
      return json(res, 404, { error: 'sessão de terminal não encontrada ou encerrada' }), true;
    }
    if (typeof body.data !== 'string') {
      return json(res, 400, { error: 'data obrigatório' }), true;
    }
    try {
      session.proc.stdin?.write(JSON.stringify({ type: 'input', data: body.data }) + '\n');
    } catch {
      return json(res, 404, { error: 'sessão de terminal encerrada' }), true;
    }
    return json(res, 200, { ok: true }), true;
  }
  if (pathname === '/api/terminal/resize' && req.method === 'POST') {
    const body = await readBody(req);
    const session = typeof body.id === 'string' ? ptySessions.get(body.id) : null;
    if (!session || !session.alive) {
      return json(res, 404, { error: 'sessão de terminal não encontrada ou encerrada' }), true;
    }
    const cols = clampInt(body.cols, session.cols, 1, 500);
    const rows = clampInt(body.rows, session.rows, 1, 200);
    session.cols = cols;
    session.rows = rows;
    try {
      session.proc.stdin?.write(JSON.stringify({ type: 'resize', cols, rows }) + '\n');
    } catch {
      return json(res, 404, { error: 'sessão de terminal encerrada' }), true;
    }
    return json(res, 200, { ok: true }), true;
  }
  if (pathname === '/api/terminal/session' && req.method === 'DELETE') {
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const id = u.searchParams.get('id') || '';
    if (id) killPtySession(id);
    return json(res, 200, { ok: true }), true;
  }
  return false;
}

export function createWebServer(opts = {}) {
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url, `http://127.0.0.1:${PORT}`).pathname;
    try {
      if (await handleApi(req, res, pathname, opts)) return;
      // rota /api/ desconhecida nunca cai no fallback estático (senão devolveria HTML 200)
      if (pathname.startsWith('/api/')) return json(res, 404, { error: `rota desconhecida: ${req.method} ${pathname}` });
      // estático do build
      let file = join(DIST, pathname === '/' ? 'index.html' : pathname);
      if (!existsSync(file) || !lstatSync(file).isFile()) file = join(DIST, 'index.html');
      res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream' });
      res.end(readFileSync(file));
    } catch (e) {
      const code = e?.statusCode === 400 || e?.statusCode === 413 ? e.statusCode : 500;
      appendWebLog(`[http] ${code} ${req.method} ${pathname}: ${String(e?.message ?? e).slice(0, 500)}`);
      json(res, code, { error: String(e?.message ?? e) });
    }
  });
  server.on('close', () => {
    killAllPtySessions();
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createWebServer();
  const shutdown = () => {
    killAllPtySessions();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref?.();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.on('error', (err) => {
    console.error(`[falador-web] falha ao escutar 127.0.0.1:${PORT}: ${err?.code ?? err?.message ?? err}`);
    process.exit(1);
  });
  server.listen(PORT, '127.0.0.1', () => {
    const addr = server.address();
    const boundPort = typeof addr === 'object' && addr ? addr.port : PORT;
    console.log(`falador host http://127.0.0.1:${boundPort}`);
  });
}
