// Deriva as ETAPAS do workflow (dropdowns por etapa da tela de execução) e
// classifica os sinks de legenda em transcrição (alimentado pelo ASR) vs sugestão.
import type { Flow, ContextDoc } from './api';
import { accentOf, isOmniModel, runtimePortOfNode, shortNodeName } from './data';
import { voiceOptionsForTtsModel } from '../../../packages/falador-nodes/src/tts-dictionary';

export interface Stage {
  key: string;
  label: string;
  accent: string;
  nodeId: string;
  nodeType: string;
  param: string;
  kind:
    | 'app'
    | 'model-asr'
    | 'static'
    | 'model-llm'
    | 'model-translate'
    | 'model-decision'
    | 'model-tts'
    | 'approve-mode'
    | 'voice'
    | 'output-mode'
    | 'exec-mode'
    | 'conector-rag'
    | 'conector-web'
    | 'conector-crawler'
    | 'conector-mcp'
    | 'conector-workflow'
    | 'asr-mode';
  value: string;
  isDefault?: boolean;
  options?: string[];
  secondaryParam?: string;
  secondaryKind?: 'language-optional' | 'language-required' | 'transport' | 'app' | 'mic' | 'chat' | 'asr-model' | 'voice';
  secondaryValue?: string;
  tertiaryParam?: string;
  tertiaryKind?: 'task-mode' | 'language-optional' | 'language-required' | 'playback-rate' | 'voice';
  tertiaryValue?: string;
  quaternaryParam?: string;
  quaternaryKind?: 'playback-rate';
  quaternaryValue?: string;
  quaternaryLabel?: string;
  secondaryLabel?: string;
  /** URL do sidecar de voz cujos speakers reais devem popular o dropdown de voz. */
  voiceUrl?: string;
  /** Modo do nó asr.transcript (stream/full), quando o stage representa o modelo dele. */
  mode?: string;
}

export const DEFAULT_LLM_MODEL = 'LiquidAI--LFM3-1.7B-MLX-4bit';
export const DEFAULT_DECISION_MODEL = 'd1-2B-MLX-4bit';

// ---------------------------------------------------------------------------
// Nó unificado full.translate.omlx: 1 nó, 3 COMPONENTES VISÍVEIS (STT → Translate → TTS).
// Nome e cor de cada estágio são os MESMOS dos nós separados em qualquer outro pipeline:
// STT = asr.transcript, Translate = translate.llm, TTS = out.speech.
// ---------------------------------------------------------------------------
export type FullStage = 'stt' | 'translate' | 'tts';
export const FULL_TRANSLATE_TYPE = 'full.translate.omlx';
export const FULL_STAGE_LABEL: Record<FullStage, string> = {
  stt: 'STT',
  translate: 'Translate',
  tts: 'TTS',
};
export const FULL_STAGE_ACCENT: Record<FullStage, string> = {
  stt: accentOf('asr.transcript'),
  translate: accentOf('translate.llm'),
  tts: accentOf('out.speech'),
};
export const FULL_STAGE_ORDER: FullStage[] = ['stt', 'translate', 'tts'];

/** Nome legível (PT) de um idioma — aceita 'portuguese' ou 'Portuguese'. */
export function labelForLanguage(id: string): string {
  const key = Object.keys(LANG_OPTION_LABELS).find((k) => k.toLowerCase() === (id ?? '').toLowerCase());
  if (key) return LANG_OPTION_LABELS[key];
  const clean = (id ?? '').trim();
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : clean;
}

/** Id canônico usado nos params ('Portuguese') a partir da chave do modelo ('portuguese'). */
export function canonicalLanguageId(id: string): string {
  const key = Object.keys(LANG_OPTION_LABELS).find((k) => k.toLowerCase() === (id ?? '').toLowerCase());
  if (key) return key;
  const clean = (id ?? '').trim();
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : clean;
}

/** Idiomas do modelo TTS do sidecar → itens de dropdown ('Portuguese' / 'Português'). */
export function sidecarLanguageItems(languages: string[]): { id: string; label: string }[] {
  const seen = new Set<string>();
  const out: { id: string; label: string }[] = [];
  for (const l of languages) {
    const id = canonicalLanguageId(l);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label: labelForLanguage(l) });
  }
  return out;
}

/** Nome exibido do estágio com o número da instância do nó (ex.: 'STT 1', 'Translate 1', 'TTS 1'). */
export function fullStageLabel(stage: FullStage, number: number): string {
  return `${FULL_STAGE_LABEL[stage]} ${number}`;
}

const LANG_OPTION_LABELS: Record<string, string> = {
  Portuguese: 'Português',
  English: 'Inglês',
  Spanish: 'Espanhol',
  French: 'Francês',
  German: 'Alemão',
  Italian: 'Italiano',
  Dutch: 'Holandês',
  Polish: 'Polonês',
  Russian: 'Russo',
  Chinese: 'Chinês',
  Japanese: 'Japonês',
  Korean: 'Coreano',
  Arabic: 'Árabe',
  Hindi: 'Hindi',
  Turkish: 'Turco',
  Vietnamese: 'Vietnamita',
  Ukrainian: 'Ucraniano',
  Czech: 'Tcheco',
  Swedish: 'Sueco',
  Norwegian: 'Norueguês',
  Danish: 'Dinamarquês',
  Finnish: 'Finlandês',
  Greek: 'Grego',
  Hebrew: 'Hebraico',
  Thai: 'Tailandês',
  Indonesian: 'Indonésio',
  Malay: 'Malaio',
  Romanian: 'Romeno',
  Hungarian: 'Húngaro',
  Bulgarian: 'Búlgaro',
  Croatian: 'Croata',
  Slovak: 'Eslovaco',
  Slovenian: 'Esloveno',
  Serbian: 'Sérvio',
  Catalan: 'Catalão',
  Galician: 'Galego',
  Basque: 'Basco',
  Irish: 'Irlandês',
  Icelandic: 'Islandês',
  Estonian: 'Estoniano',
  Latvian: 'Letão',
  Lithuanian: 'Lituano',
  Persian: 'Persa',
  Urdu: 'Urdu',
  Bengali: 'Bengali',
  Tamil: 'Tamil',
  Telugu: 'Telugu',
  Marathi: 'Marathi',
  Gujarati: 'Gujarati',
  Kannada: 'Kannada',
  Malayalam: 'Malayalam',
  Punjabi: 'Punjabi',
  Swahili: 'Suaíli',
  Tagalog: 'Tagalog',
  Afrikaans: 'Africâner',
};

// Idiomas de FALA aceitos pelo LFM3-Audio/LFM3-Omni (oMLX `engine/lfm3_speech.py`).
// Fora desta lista o servidor responde 500 — por isso a UI só oferece estes.
const AUDIO_LANG_IDS = [
  'Portuguese', 'English', 'Spanish', 'French', 'German', 'Italian', 'Dutch', 'Polish',
  'Danish', 'Finnish', 'Swedish', 'Turkish', 'Arabic', 'Greek', 'Hebrew', 'Japanese',
  'Korean', 'Chinese',
];
const LFM_TEXT_LANG_IDS = [
  'Portuguese', 'English', 'Spanish', 'French', 'German', 'Italian', 'Dutch', 'Polish',
  'Russian', 'Chinese', 'Japanese', 'Korean', 'Arabic', 'Hindi', 'Turkish', 'Vietnamese',
];
const TRANSLATE_LANG_IDS = Object.keys(LANG_OPTION_LABELS);
const GENERAL_LLM_LANG_IDS = TRANSLATE_LANG_IDS;

export function supportedLanguagesForModel(modelId: string, includeDisable = true): { id: string; label: string }[] {
  const s = norm(modelId || '');
  let ids: string[];
  if (/lfm.*audio/i.test(s)) {
    ids = AUDIO_LANG_IDS;
  } else if (/lfm3|lfm2\.?5/i.test(s)) {
    ids = LFM_TEXT_LANG_IDS;
  } else if (/translategemma|hy-mt|nllb|seamless|madlad|tower/i.test(s)) {
    ids = TRANSLATE_LANG_IDS;
  } else {
    ids = GENERAL_LLM_LANG_IDS;
  }
  const list = ids.map((id) => ({ id, label: LANG_OPTION_LABELS[id] ?? id }));
  return includeDisable ? [{ id: '', label: '— (desabilitado)' }, ...list] : list;
}

// Opções de voz do MESMO dicionário do nó (tts-dictionary.ts): Kokoro mantém a
// lista curada; Qwen3-TTS ganha os 9 speakers reais; o resto fica em female/male.
export function voiceOptionsForModel(modelId: string): { id: string; label: string }[] {
  if (/kokoro/i.test(modelId || '')) {
    return [
      { id: 'pf_dora', label: 'pf_dora (PT-BR F)' },
      { id: 'pm_alex', label: 'pm_alex (PT-BR M)' },
      { id: 'pm_santa', label: 'pm_santa (PT-BR M2)' },
      { id: 'af_heart', label: 'af_heart (EN-US F)' },
      { id: 'af_bella', label: 'af_bella (EN-US F2)' },
      { id: 'af_nova', label: 'af_nova (EN-US F3)' },
      { id: 'am_adam', label: 'am_adam (EN-US M)' },
      { id: 'am_michael', label: 'am_michael (EN-US M2)' },
      { id: 'female', label: 'Female' },
      { id: 'male', label: 'Male' },
    ];
  }
  if (/qwen.*tts/i.test(modelId || '')) {
    return voiceOptionsForTtsModel(modelId);
  }
  return [
    { id: 'female', label: 'Female' },
    { id: 'male', label: 'Male' },
  ];
}

function normalizeOptionalLang(raw: unknown): string {
  const s = String(raw ?? '').trim();
  return s === '-' || s === '—' ? '' : s;
}

function topoRank(flow: Pick<Flow, 'nodes' | 'edges'>): Map<string, number> {
  const rank = new Map<string, number>();
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const ids = new Set(flow.nodes.map((n) => n.id));
  for (const n of flow.nodes) {
    indeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of flow.edges) {
    const u = e.from.split('.')[0];
    const v = e.to.split('.')[0];
    if (ids.has(u) && ids.has(v) && u !== v) {
      adj.get(u)!.push(v);
      indeg.set(v, (indeg.get(v) ?? 0) + 1);
    }
  }
  const q: string[] = [];
  for (const n of flow.nodes) if ((indeg.get(n.id) ?? 0) === 0) q.push(n.id);
  let idx = 0;
  while (q.length) {
    const u = q.shift()!;
    rank.set(u, idx++);
    for (const v of adj.get(u) ?? []) {
      const next = (indeg.get(v) ?? 1) - 1;
      indeg.set(v, next);
      if (next === 0) q.push(v);
    }
  }
  for (const n of flow.nodes) if (!rank.has(n.id)) rank.set(n.id, idx++);
  return rank;
}

export interface NodeDisplayName { label: string; number: number }

// Nome exibido de cada componente: nome curto + número da instância na ordem
// topológica (Input 1, Transcrição 1, Output 1, Output 2…). É a ÚNICA fonte do
// nome mostrado no canvas, no mini-mapa, na conversa e na barra de etapas.
export function nodeDisplayNames(
  nodes: Flow['nodes'],
  edges: Flow['edges'],
): Map<string, NodeDisplayName> {
  const rank = topoRank({ nodes, edges });
  const ordered = [...nodes].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  const count = new Map<string, number>();
  const out = new Map<string, NodeDisplayName>();
  for (const n of ordered) {
    const base = shortNodeName(n.type, n.id, n.params);
    const number = (count.get(base) ?? 0) + 1;
    count.set(base, number);
    out.set(n.id, { label: `${base} ${number}`, number });
  }
  return out;
}

export function deriveStages(flow: Flow): Stage[] {
  const rank = topoRank(flow);
  const out: Stage[] = [];
  for (const n of flow.nodes) {
    if (n.enabled === false) continue;
    const p = n.params as Record<string, unknown>;
    if (n.type === 'capture') {
      const backend = String(p.backend ?? 'chat');
      const mode: 'apps' | 'mic' | 'chat' =
        backend === 'chat' || p.muted === true
          ? 'chat'
          : backend === 'sounddevice'
            ? 'mic'
            : 'apps';
      out.push({
        key: `input-${n.id}`,
        label: 'Input',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'backend',
        kind: 'app',
        value: mode,
        isDefault: p.isDefault === true,
        // segundo dropdown: qual app (Apps) ou qual entrada (Mic); chat não tem origem
        ...(mode === 'chat'
          ? {}
          : {
              secondaryParam: 'input',
              secondaryKind: mode === 'mic' ? 'mic' : 'app',
              secondaryValue: String(p.input ?? ''),
            }),
      });
    } else if (n.type === 'out.speech') {
      const resolvedModel =
        typeof p.model === 'string' && p.model.trim() !== '' && p.model !== '-' && p.model !== '—'
          ? p.model
          : String(p.ttsUrl ?? '').includes(':8092')
            ? 'LFM3-Omni-2B-MLX-8bit'
            : 'LiquidAI--LFM3-Audio-2B-MLX-8bit';
      const speechLang =
        typeof p.targetLanguage === 'string' &&
        p.targetLanguage.trim() &&
        p.targetLanguage.trim() !== '-' &&
        p.targetLanguage.trim() !== '—'
          ? p.targetLanguage.trim()
          : 'Portuguese';
      const isKokoroModel = resolvedModel.toLowerCase().includes('kokoro');
      const speechRate = isKokoroModel
        ? (p.ttsSpeed ?? (p.playbackRate !== undefined && p.playbackRate !== 1 ? p.playbackRate : 1.25))
        : (p.playbackRate ?? 1.25);
      out.push({
        key: `speech-${n.id}`,
        label: FULL_STAGE_LABEL.tts,
        accent: FULL_STAGE_ACCENT.tts,
        nodeId: n.id,
        nodeType: n.type,
        param: 'model',
        kind: 'model-tts',
        value: resolvedModel,
        secondaryParam: 'targetLanguage',
        secondaryKind: 'language-required',
        secondaryValue: speechLang,
        secondaryLabel: 'Idioma',
        tertiaryParam: 'voice',
        tertiaryKind: 'voice',
        tertiaryValue: String(p.voice ?? 'female'),
        quaternaryParam: isKokoroModel ? 'ttsSpeed' : 'playbackRate',
        quaternaryKind: 'playback-rate',
        quaternaryValue: String(speechRate),
        quaternaryLabel: 'Velocidade',
        // Sidecar de voz (:8091/:8092): os speakers reais vêm de GET /voices.
        voiceUrl: String(p.ttsUrl ?? '').trim() || undefined,
      });
    } else if (n.type === 'sink.playback') {
      out.push({
        key: `playback-${n.id}`,
        label: 'Playback',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'player',
        kind: 'static',
        value: 'Playback',
      });
    } else if (n.type === 'asr.transcript') {
      out.push({
        key: `asr-${n.id}`,
        label: FULL_STAGE_LABEL.stt,
        accent: FULL_STAGE_ACCENT.stt,
        nodeId: n.id,
        nodeType: n.type,
        param: 'mode',
        kind: 'asr-mode',
        value: String(p.mode ?? 'stream'),
        secondaryParam: 'model',
        secondaryKind: 'asr-model',
        secondaryLabel: 'Modelo',
        secondaryValue: String(p.model ?? ''),
      });
    } else if (n.type === 'full.translate.omlx') {
      const ftoTargetLang =
        typeof p.targetLanguage === 'string' &&
        p.targetLanguage.trim() &&
        p.targetLanguage.trim() !== '-' &&
        p.targetLanguage.trim() !== '—'
          ? p.targetLanguage.trim()
          : 'Portuguese';
      const rawTts = typeof p.ttsModel === 'string' ? p.ttsModel.trim() : '';
      const ftoTtsModel = !rawTts || rawTts === '-' || rawTts === '—' ? '—' : rawTts;
      out.push(
        {
          key: `fto-stt-${n.id}`,
          label: FULL_STAGE_LABEL.stt,
          accent: FULL_STAGE_ACCENT.stt,
          nodeId: n.id,
          nodeType: n.type,
          param: 'sttModel',
          kind: 'model-asr',
          value: String(p.sttModel ?? 'mlx-community--nemotron-3.5-asr-streaming-0.6b'),
          secondaryParam: 'sourceLanguage',
          secondaryKind: 'language-optional',
          secondaryValue: normalizeOptionalLang(p.sourceLanguage),
          secondaryLabel: 'Lang in',
        },
        {
          key: `fto-tr-${n.id}`,
          label: FULL_STAGE_LABEL.translate,
          accent: FULL_STAGE_ACCENT.translate,
          nodeId: n.id,
          nodeType: n.type,
          param: 'translateModel',
          kind: 'model-translate',
          value: String(p.translateModel ?? 'Hy-MT3-1.8B-MLX-4bit'),
          secondaryParam: 'targetLanguage',
          secondaryKind: 'language-required',
          secondaryValue: ftoTargetLang,
          secondaryLabel: 'Idioma',
        },
        {
          key: `fto-tts-${n.id}`,
          label: FULL_STAGE_LABEL.tts,
          accent: FULL_STAGE_ACCENT.tts,
          nodeId: n.id,
          nodeType: n.type,
          param: 'ttsModel',
          kind: 'model-tts',
          value: ftoTtsModel,
          // Idioma da fala: escolha direta na hora (vazio = herda targetLanguage).
          secondaryParam: 'ttsLanguage',
          secondaryKind: 'language-required',
          secondaryValue:
            typeof p.ttsLanguage === 'string' && p.ttsLanguage.trim()
              ? p.ttsLanguage.trim()
              : ftoTargetLang,
          secondaryLabel: 'Idioma',
          tertiaryParam: 'voice',
          tertiaryKind: 'voice',
          tertiaryValue: String(p.voice ?? 'female'),
          quaternaryParam: 'ttsSpeed',
          quaternaryKind: 'playback-rate',
          quaternaryValue: String(p.ttsSpeed ?? 1.25),
          quaternaryLabel: 'Velocidade',
        },
      );
    } else if (n.type === 'translate.llm') {
      out.push({
        key: `translate-${n.id}`,
        label: 'Translate',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'model',
        kind: 'model-translate',
        value: p.model !== undefined ? String(p.model) : 'Hy-MT2-1.8B-8bit',
        secondaryParam: 'sourceLanguage',
        secondaryKind: 'language-optional',
        secondaryValue: normalizeOptionalLang(p.sourceLanguage),
        secondaryLabel: 'Lang in',
        tertiaryParam: 'targetLanguage',
        tertiaryKind: 'language-required',
        tertiaryValue: p.targetLanguage && String(p.targetLanguage).trim() && String(p.targetLanguage).trim() !== '-' && String(p.targetLanguage).trim() !== '—'
          ? String(p.targetLanguage).trim()
          : 'Portuguese',
      });
    } else if (n.type === 'llm.omlx') {
      if (p.targetLanguage !== undefined) {
        out.push({
          key: `llm-${n.id}`,
          label: 'Translate',
          accent: accentOf(n.type),
          nodeId: n.id,
          nodeType: n.type,
          param: 'model',
          kind: 'model-llm',
          value: String(p.model ?? DEFAULT_LLM_MODEL),
          secondaryParam: 'targetLanguage',
          secondaryKind: 'language-optional',
          secondaryValue: normalizeOptionalLang(p.targetLanguage),
          secondaryLabel: 'Idioma',
        });
      } else {
        out.push({
          key: `llm-${n.id}`,
          label: 'LLM',
          accent: accentOf(n.type),
          nodeId: n.id,
          nodeType: n.type,
          param: 'model',
          kind: 'model-llm',
          value: String(p.model ?? DEFAULT_LLM_MODEL),
        });
      }
    } else if (n.type === 'agent.tools') {
      out.push({
        key: `agent-${n.id}`,
        label: 'Agent',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'model',
        kind: 'model-llm',
        value: String(p.model ?? DEFAULT_LLM_MODEL),
      });
    } else if (n.type === 'turn.detector') {
      out.push({
        key: `turn-${n.id}`,
        label: 'Turn Detector',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'model',
        kind: 'model-decision',
        value: String(p.model ?? DEFAULT_DECISION_MODEL),
      });
    } else if (n.type === 'decision.llm') {
      out.push({
        key: `decision-${n.id}`,
        label: 'Decision',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'model',
        kind: 'model-decision',
        value: String(p.model ?? (p.mode === 'systemone' ? DEFAULT_DECISION_MODEL : DEFAULT_LLM_MODEL)),
      });
    } else if (n.type === 'human.approve') {
      out.push({
        key: `approve-${n.id}`,
        label: 'Approval',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'mode',
        kind: 'approve-mode',
        value: String(p.mode ?? 'non_readonly'),
      });
    } else if (n.type === 'goal.validator') {
      out.push({
        key: `validator-${n.id}`,
        label: 'Validator',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'model',
        kind: 'model-llm',
        value: String(p.model ?? DEFAULT_LLM_MODEL),
      });
    } else if (n.type === 'exec.command') {
      out.push({
        key: `exec-${n.id}`,
        label: 'Exec/SSH',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'dryRun',
        kind: 'exec-mode',
        value: p.dryRun === false ? 'ativo' : 'dry-run',
        secondaryParam: 'transport',
        secondaryKind: 'transport',
        secondaryValue: String(p.transport ?? 'local'),
        secondaryLabel: 'Transport',
      });
    } else if (n.type === 'rag.search') {
      out.push({
        key: `rag-${n.id}`,
        label: 'RAG',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'topK',
        kind: 'conector-rag',
        value: String(p.topK ?? '3'),
      });
    } else if (n.type === 'tool.web_search') {
      out.push({
        key: `websearch-${n.id}`,
        label: 'WebSearch',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'maxResults',
        kind: 'conector-web',
        value: String(p.maxResults ?? '5'),
      });
    } else if (n.type === 'tool.crawler') {
      out.push({
        key: `crawler-${n.id}`,
        label: 'Crawler',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'maxPages',
        kind: 'conector-crawler',
        value: String(p.maxPages ?? '5'),
      });
    } else if (n.type === 'tool.mcp') {
      out.push({
        key: `mcp-${n.id}`,
        label: 'MCP',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'transport',
        kind: 'conector-mcp',
        value: String(p.transport ?? 'stdio'),
      });
    } else if (n.type === 'tool.workflow') {
      out.push({
        key: `workflow-${n.id}`,
        label: 'Workflows',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'dryRun',
        kind: 'conector-workflow',
        value: p.dryRun === false ? 'ativo' : 'dry-run',
      });
    } else if (n.type === 'tts.sts') {
      out.push({
        key: `voz-${n.id}`,
        label: 'TTS',
        accent: accentOf(n.type),
        nodeId: n.id,
        nodeType: n.type,
        param: 'voice',
        kind: 'voice',
        value: String(p.voice ?? 'female'),
        secondaryParam: 'language',
        secondaryKind: 'language-required',
        secondaryValue: String(p.language ?? 'English'),
        secondaryLabel: 'Idioma',
      });
    }
  }

  // Se o flow contém agent.tools mas não possui nós dedicados de Decision, Approval ou Validator,
  // expõe essas etapas a partir dos parâmetros de capability do próprio agente.
  const agentNode = flow.nodes.find((n) => n.enabled !== false && n.type === 'agent.tools');
  if (agentNode) {
    const ap = agentNode.params as Record<string, unknown>;
    if (!out.some((s) => s.label === 'Decision')) {
      out.push({
        key: `decision-${agentNode.id}`,
        label: 'Decision',
        accent: '#f59e0b',
        nodeId: agentNode.id,
        nodeType: 'decision.llm',
        param: 'd1Model',
        kind: 'model-decision',
        value: String(ap.d1Model ?? DEFAULT_DECISION_MODEL),
      });
    }
    if (!out.some((s) => s.label === 'Approval')) {
      const rawPolicy = String(ap.approvalPolicy ?? 'non_readonly');
      const mappedMode =
        rawPolicy === 'always' || rawPolicy === 'ask_all'
          ? 'ask_all'
          : rawPolicy === 'never' || rawPolicy === 'approve_all'
            ? 'approve_all'
            : 'non_readonly';
      out.push({
        key: `approve-${agentNode.id}`,
        label: 'Approval',
        accent: '#f59e0b',
        nodeId: agentNode.id,
        nodeType: 'human.approve',
        param: 'approvalPolicy',
        kind: 'approve-mode',
        value: mappedMode,
      });
    }
    if (!out.some((s) => s.label === 'Validator')) {
      out.push({
        key: `validator-${agentNode.id}`,
        label: 'Validator',
        accent: accentOf('goal.validator'),
        nodeId: agentNode.id,
        nodeType: 'goal.validator',
        param: 'validatorModel',
        kind: 'model-llm',
        value: String(ap.validatorModel ?? DEFAULT_LLM_MODEL),
      });
    }
  }

  const STAGE_ORDER: Record<string, number> = {
    'Input': 10,
    'STT': 22,
    'Speech Translation': 25,
    'Agent': 30,
    'LLM': 32,
    'Translate': 35,
    'Turn Detector': 40,
    'Decision': 45,
    'Approval': 50,
    'Validator': 55,
    'Exec/SSH': 60,
    'RAG': 70,
    'WebSearch': 72,
    'Crawler': 74,
    'MCP': 76,
    'Workflows': 78,
    'Output': 90,
    'TTS': 92,
  };

  return out.sort((a, b) => {
    const orderA = STAGE_ORDER[a.label] ?? 80;
    const orderB = STAGE_ORDER[b.label] ?? 80;
    if (orderA !== orderB) return orderA - orderB;
    const ra = rank.get(a.nodeId) ?? 999;
    const rb = rank.get(b.nodeId) ?? 999;
    if (ra !== rb) return ra - rb;
    return a.key.localeCompare(b.key);
  });
}

export interface StageInstance extends Stage {
  number: number;
  isDefault: boolean;
}

export interface StageGroup {
  key: string;
  label: string;
  accent: string;
  solution: string | null;
  instances: StageInstance[];
  defaultNodeId: string;
}

export function deriveStageGroups(flow: Flow): StageGroup[] {
  const stages = deriveStages(flow);
  const names = nodeDisplayNames(flow.nodes, flow.edges);
  const groupsMap = new Map<string, Stage[]>();
  for (const s of stages) {
    const arr = groupsMap.get(s.label) ?? [];
    arr.push(s);
    groupsMap.set(s.label, arr);
  }
  const out: StageGroup[] = [];
  for (const [label, list] of groupsMap) {
    const instances: StageInstance[] = list.map((s) => ({
      ...s,
      number: names.get(s.nodeId)?.number ?? 1,
      isDefault: Boolean(s.isDefault),
    }));
    const def = instances.find((i) => i.isDefault) ?? instances[0];
    out.push({
      key: `grp-${list[0].key}`,
      label,
      accent: list[0].accent,
      solution: runtimePortOfNode(
        list[0].nodeType,
        flow.nodes.find((n) => n.id === list[0].nodeId)?.params,
      ),
      instances,
      defaultNodeId: def.nodeId,
    });
  }
  return out;
}

export function resolveDefaultNodeId(flow: Flow, nodeType: string): string | null {
  const matching = flow.nodes.filter((n) => n.enabled !== false && n.type === nodeType);
  if (matching.length === 0) return null;
  const def = matching.find((n) => n.params?.isDefault === true);
  return (def ?? matching[0]).id;
}

export function inferOutputLanguage(flow: Flow, outputNodeId: string): string {
  const byId = new Map(flow.nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, string[]>();
  for (const e of flow.edges) {
    const to = e.to.split('.')[0];
    const from = e.from.split('.')[0];
    const list = incoming.get(to) ?? [];
    list.push(from);
    incoming.set(to, list);
  }
  const seen = new Set<string>([outputNodeId]);
  const queue = [...(incoming.get(outputNodeId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const n = byId.get(id);
    if (!n) continue;
    if ((n.type === 'translate.llm' || n.type === 'llm.omlx' || n.type === 'full.translate.omlx') && typeof n.params?.targetLanguage === 'string') {
      const lang = n.params.targetLanguage.trim();
      if (lang && lang !== '-' && lang !== '—') return lang;
    }
    for (const prev of incoming.get(id) ?? []) {
      if (!seen.has(prev)) queue.push(prev);
    }
  }
  return 'Portuguese';
}

// sinks de legenda alimentados DIRETO pelo ASR (ou ASR → Traduzir → Exibir) = transcrição do entrevistador;
// os demais = sugestão do assistente (o que o dono lê pra falar).
export function classifySinks(flow: Flow): { transcription: Set<string>; suggestion: Set<string> } {
  const asrIds = new Set(flow.nodes.filter((n) => n.type.startsWith('asr')).map((n) => n.id));
  const translateIds = new Set(flow.nodes.filter((n) => n.type === 'translate.llm').map((n) => n.id));
  const directParent = new Map<string, string>();
  for (const e of flow.edges) {
    const toId = e.to.split('.')[0];
    if (!directParent.has(toId)) directParent.set(toId, e.from.split('.')[0]);
  }
  const transcription = new Set<string>();
  const suggestion = new Set<string>();
  for (const n of flow.nodes) {
    if (n.type === 'full.translate.omlx') {
      suggestion.add(n.id);
      continue;
    }
    if (n.type !== 'out.speech') continue;
    const src = directParent.get(n.id) ?? '';
    if (asrIds.has(src)) {
      transcription.add(n.id);
    } else {
      suggestion.add(n.id);
    }
  }
  return { transcription, suggestion };
}

export function shortModel(id: string): string {
  if (!id) return '—';
  // path do cache HF: .../models--org--nome/snapshots/hash → org/nome (legível)
  const m = id.match(/models--([^/]+)/);
  if (m) return m[1].replace(/--/g, '/');
  const base = id.split('/').pop() ?? id;
  return base.replace(/^models--/, '').replace(/--/g, '/');
}

// ── Classificação de modelos por capacidade ──────────────────────────────────
// Prioriza o `model_type` retornado diretamente por `GET /v1/models` do omlx
// ("llm" | "vlm" | "decision" | "audio_stt" | "audio_tts" | "audio_sts" | "embedding" | "reranker")
// e usa o nome do modelo apenas quando o model_type não está presente ou para
// distinguir modelos multimodais de áudio (LFM3-Audio / silero-vad) que rodam na engine vlm/llm.
function norm(id: string): string {
  return id.replace(/--|[/_]/g, ' ').toLowerCase();
}

export function isVadModel(id: string): boolean {
  const s = norm(id);
  return /silero|vad\b|diar |sortformer/i.test(s);
}

// STT / ASR — reconhecimento de fala (exclui GGUF pois o server mlx-audio exige MLX StreamingSession)
export function isAsrModel(id: string, modelType?: string): boolean {
  if (/\.gguf$|gguf/i.test(id)) return false;
  if (modelType === 'audio_stt') return true;
  if (modelType && modelType !== 'vlm') return false;
  const s = norm(id);
  return /whisper|voxtral(?!.*tts)|nemotron.*(asr|speech|transcribe)|qwen.*(asr|forced.align)|parakeet|moonshine|canary|granite.*speech|distil.*whisper|mimo.*asr|phonon.*(asr|\d)|vibevoice|medasr|moss.*transcribe|ming.*asr|sov.*transcribe|lfm3.*audio|lfm2.?5.*audio|fluid.*speech|mega.*asr/i.test(s);
}

// TTS — síntese de voz
export function isTtsModel(id: string, modelType?: string): boolean {
  if (modelType === 'audio_tts') return true;
  if (modelType && modelType !== 'vlm') return false;
  const s = norm(id);
  return /kokoro|qwen.*tts|voxtral.*tts|fish.*audio.*drama|csm.1b|miso.*tts|\bdia\b.*1\.|outetts|spark.*tts|higgs.*audio|chatterbox|melo.*tts|moss.*tts|ming.*tts|ming.*omni.*tts|rumik|voxcpm|kugelaudio|lfm3.*audio|lfm2.?5.*audio|maya.*native|soprano|reverb.*tts|longcat.*audio|omnivoice|zonos|audio8.*tts/i.test(s);
}

// STS — speech-to-speech
export function isStsModel(id: string, modelType?: string): boolean {
  if (modelType === 'audio_sts') return true;
  if (modelType && modelType !== 'vlm') return false;
  const s = norm(id);
  return /lfm3.*audio|lfm2.?5.*audio|dialogue.*sidon|fastdialogue|haru.*4b|nemotronlabs.*voice|mimo.*audio|ming.*audio|mossformer|deepfilter|sam.*audio|re.*use/i.test(s);
}

// Modelos de síntese de voz para Output (sink.captions / tts.sts) — exclui STT puro (ex.: Voxtral-Realtime / Nemotron-ASR)
export function isVoiceOutputModel(id: string, modelType?: string): boolean {
  if (/\.gguf$|gguf/i.test(id)) return false;
  if (modelType === 'audio_stt') return false;
  return isTtsModel(id, modelType) || isStsModel(id, modelType) || isOmniModel(id);
}

// Decisão (System-1, d1, Laya): roteamento calibrado (/v1/systemone), NÃO gera texto via chat.
export function isDecisionModel(id: string, modelType?: string): boolean {
  if (modelType === 'decision') return true;
  if (modelType) return false;
  const s = norm(id);
  return /\bd1\b|\bd1 |\bd1-|laya/i.test(s);
}

// Modelo de CHAT / TEXTO / MoE / VLM (chat/completions). Exclui áudio/ASR/TTS/STS/decisão/VAD/embedding/reranker.
export function isTranslationModel(id: string, translationList?: string[]): boolean {
  if (!id) return false;
  if (Array.isArray(translationList) && translationList.length > 0) {
    const norm = (s: string) => s.split('/').pop()?.split('--').pop()?.toLowerCase() ?? s.toLowerCase();
    const target = norm(id);
    if (translationList.some((t) => t === id || norm(t) === target)) return true;
  }
  return /translategemma|hy-mt|nllb|seamless|madlad|tower/i.test(id);
}

export function isTextModel(id: string, modelType?: string): boolean {
  if (modelType && modelType !== 'llm' && modelType !== 'vlm') return false;
  if (isVadModel(id)) return false;
  return !isAsrModel(id, modelType) && !isTtsModel(id, modelType) && !isStsModel(id, modelType) && !isDecisionModel(id, modelType);
}

// Mantém exatamente os modelos e configurações selecionados na tela (sem fallback silencioso),
// normalizando apenas o formato de ID quando o mesmo modelo já existe no /v1/models do omlx
// e sincronizando a URL padrão do Speech Translation (:8091 Audio vs :8092 Omni).
export function sanitizeFlow(
  flow: Flow,
  models?: { omlx: string[]; cache: string[]; details?: { id: string; model_type: string }[] },
): Flow {
  const omlxList = models?.omlx ?? [];
  const resolveExactId = (val: unknown): string | undefined => {
    if (typeof val !== 'string' || !val) return undefined;
    if (omlxList.length === 0 || omlxList.includes(val)) return val;
    const shortVal = shortModel(val);
    const match = omlxList.find((m) => (
      shortModel(m) === shortVal ||
      m.endsWith(`--${val}`) ||
      m.endsWith(`/${val}`) ||
      val.endsWith(`--${m}`) ||
      val.endsWith(`/${m}`)
    ));
    return match ?? val;
  };
  return {
    ...flow,
    nodes: flow.nodes.map((n) => {
      if (
        n.type === 'translate.llm' ||
        n.type === 'llm.omlx' ||
        n.type === 'agent.tools' ||
        n.type === 'goal.validator' ||
        n.type === 'decision.llm' ||
        n.type === 'turn.detector'
      ) {
        const cur = typeof n.params.model === 'string' ? n.params.model.trim() : '';
        if (cur) {
          const resolved = resolveExactId(cur);
          if (resolved && resolved !== n.params.model) {
            return { ...n, params: { ...n.params, model: resolved } };
          }
        }
        return n;
      }
      if (n.type === 'full.translate.omlx') {
        const nextParams = { ...n.params };
        let changed = false;
        for (const key of ['sttModel', 'translateModel', 'ttsModel'] as const) {
          const cur = typeof n.params[key] === 'string' ? (n.params[key] as string).trim() : '';
          if (cur && cur !== '-' && cur !== '—') {
            const resolved = resolveExactId(cur);
            if (resolved && resolved !== n.params[key]) {
              nextParams[key] = resolved;
              changed = true;
            }
          }
        }
        return changed ? { ...n, params: nextParams } : n;
      }
      return n;
    }),
  };
}

// RAG legado: injeta pontos-chave dos documentos no system prompt apenas quando o nó
// llm.omlx não usa o retriever BM25 nativo (useContext: true) e não é um tradutor puro.
export function applyContext(flow: Flow, docs: ContextDoc[]): Flow {
  if (!docs.length) return flow;
  const points = docs.flatMap((d) => d.points.map((p) => `- ${p}`));
  if (!points.length) return flow;
  const ctx = `Contexto dos documentos carregados:\n${points.join('\n')}`;
  return {
    ...flow,
    nodes: flow.nodes.map((n) => {
      if (n.type !== 'llm.omlx') return n;
      if (n.params.useContext === true || n.params.useContext === false || n.params.targetLanguage) return n;
      return { ...n, params: { ...n.params, system: [ctx, n.params.system].filter(Boolean).join('\n\n') } };
    }),
  };
}