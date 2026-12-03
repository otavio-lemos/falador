// Dados da UI: categorias da paleta (cores/emoji do layout do dono), metadados
// humanos por nó, e documentação + DEFAULT REAL de cada param (extraído do código
// dos nós). Os IDs de nó e paramNames vêm do catálogo real (/api/catalog).

export interface Category {
  id: string;
  label: string;
  emoji: string;
  accent: string; // cor de destaque (header do nó + stripe da paleta)
  nodes: string[];
  collapsible?: boolean;
}

export const CATEGORIES: Category[] = [
  { id: 'input', label: 'Input', emoji: '🎙️', accent: '#22d3ee', nodes: ['capture'] },
  { id: 'transcricao', label: 'STT', emoji: '💡', accent: '#14b8a6', nodes: ['asr.transcript'] },
  // Nó unificado no oMLX (:8080): STT + Translate + TTS sobre um único EnginePool.
  { id: 'omni', label: 'Speech Translation', emoji: '🌐', accent: '#3b82f6', nodes: ['full.translate.omlx'] },
  { id: 'pensar', label: 'Reasoning', emoji: '🧠', accent: '#8b5cf6', nodes: ['llm.omlx', 'translate.llm', 'llm.splash'] },
  { id: 'decidir', label: 'Routing', emoji: '🔀', accent: '#f59e0b', nodes: ['turn.detector', 'decision.llm', 'human.approve', 'goal.validator'] },
  { id: 'acoes', label: 'Actions / Connectors', emoji: '⚡', accent: '#f97316', nodes: ['exec.command', 'rag.search', 'tool.mcp', 'tool.workflow', 'tool.web_search', 'tool.crawler', 'agent.tools'] },
  { id: 'output', label: 'TTS', emoji: '🗣️', accent: '#ec4899', nodes: ['out.speech'] },
  { id: 'teste', label: 'Testing', emoji: '🔧', accent: '#9ca3af', nodes: ['source.tone', 'pipe.delay', 'pipe.parcs', 'sink.collect'], collapsible: true },
];

export interface NodeMeta {
  title: string; // nome humano (hero do card)
  subtitle: string;
  desc: string; // descrição curta pra paleta
}

export const NODE_META: Record<string, NodeMeta> = {
  'capture': { title: 'Input', subtitle: 'Aplicações · Microfone · Chat', desc: 'Única entrada: Aplicações, Microfone ou Chat' },
  'input.chat':    { title: 'Chat Input', subtitle: 'Entrada escrita interativa', desc: 'Campo de prompt para escrever e ligar em nós de texto' },
  'asr.transcript':  { title: 'Speech to Text (STT)', subtitle: 'Automatic Speech Recognition', desc: 'Converte fala em texto enquanto o outro fala' },
  'full.translate.omlx': { title: 'Full Translate (oMLX)', subtitle: 'STT + Translate + TTS · oMLX :8080', desc: 'Transcrição, tradução e fala em um único servidor oMLX' },
  'llm.omlx':      { title: 'LLM', subtitle: 'Sugestão · Tradução · Resposta', desc: 'Recebe texto e gera resposta, tradução ou sugestão' },
  'translate.llm': { title: 'Translate', subtitle: 'LLM Translate', desc: 'Traduz texto em stream ou completo; selecione — para passthrough' },
  'llm.splash':    { title: 'LLM (Splash)', subtitle: 'Modelo GGUF via Splash', desc: 'LLM genérico via engine externo Splash (GGUF)' },
  'agent.tools':   { title: 'Tool-calling Agent', subtitle: 'Loop multi-step · OpenAI tools', desc: 'Chama ferramentas conectadas em múltiplos passos até diagnosticar' },
  'turn.detector': { title: 'Turn Detection', subtitle: 'd1-2B semântico', desc: 'Distingue pausa de fim real de pergunta ou solicitação' },
  'decision.llm':  { title: 'Decision / Router', subtitle: 'Escolhe o próximo passo', desc: 'Roteia o fluxo sem precisar de você' },
  'human.approve': { title: 'Human Approval (HITL)', subtitle: 'Revisar antes de continuar', desc: 'Pausa para você editar ou aprovar' },
  'goal.validator': { title: 'Goal Validator', subtitle: 'Avaliador independente', desc: 'Juiz independente: confirma se o objetivo foi atingido com evidência real' },
  'exec.command':  { title: 'Execute Command', subtitle: 'Local · SSH (guardrails)', desc: 'Executa comandos aprovados com validação e audit log' },
  'rag.search':    { title: 'RAG Search', subtitle: 'BM25 local · Runbooks', desc: 'Expõe documentos e runbooks locais como ferramenta sob demanda' },
  'tool.mcp':      { title: 'MCP Connector', subtitle: 'stdio · Streamable HTTP', desc: 'Conecta servidores MCP externos com allowlist e dry-run' },
  'tool.workflow': { title: 'Workflow Tools', subtitle: 'flows/*.json · AGENTS.md', desc: 'Lista, lê, valida, salva workflows e atualiza o AGENTS.md' },
  'tool.web_search': { title: 'Web Search', subtitle: 'DuckDuckGo · anti-SSRF', desc: 'Pesquisa externa e leitura de documentação pública com proteção anti-SSRF' },
  'tool.crawler':  { title: 'Crawler', subtitle: 'HTML · BFS · anti-SSRF', desc: 'Raspa páginas ou faz crawl em sites com limite e proteção anti-SSRF' },
  'tts.sts':       { title: 'Text to Speech', subtitle: 'EN / PT', desc: 'Converte texto em fala sintetizada' },
  'out.speech':   { title: 'TTS', subtitle: 'Text to Speech', desc: 'Converte o texto recebido em voz sintetizada em tempo real' },
  'sink.playback': { title: 'Audio Playback', subtitle: 'Áudio sintetizado', desc: 'Toca o áudio no seu dispositivo' },
  'source.tone':   { title: 'Test Source', subtitle: 'Gera texto sintético', desc: 'Fonte de dados para testar o fluxo' },
  'pipe.delay':    { title: 'Delay', subtitle: 'Atrasa mensagens', desc: 'Introduz um delay configurável' },
  'pipe.parcs':    { title: 'Partials', subtitle: 'Quebra em streaming', desc: 'Converte texto completo em parciais' },
  'sink.collect':  { title: 'Collector', subtitle: 'Junta a saída (teste)', desc: 'Acumula tudo para verificar o resultado' },
};

export function categoryOf(type: string): Category {
  if (type === 'input.chat') return CATEGORIES[0];
  if (type === 'tts.sts' || type === 'sink.playback') return CATEGORIES.find((c) => c.id === 'output') ?? CATEGORIES[CATEGORIES.length - 1];
  return CATEGORIES.find((c) => c.nodes.includes(type)) ?? CATEGORIES[CATEGORIES.length - 1];
}
export function accentOf(type: string): string {
  return categoryOf(type).accent;
}

export const SHORT_NAMES: Record<string, string> = {
  'capture': 'Input',
  'input.chat': 'Chat',
  'asr.transcript': 'STT',
  // Um nó, três componentes visíveis (STT → Translate → TTS): o nome do nó é composto.
  'full.translate.omlx': 'STT + Translate + TTS',
  'llm.omlx': 'LLM',
  'translate.llm': 'Translate',
  'llm.splash': 'LLM (Splash)',
  'agent.tools': 'Agent',
  'turn.detector': 'Turn Detector',
  'decision.llm': 'Decision',
  'human.approve': 'Approval',
  'goal.validator': 'Validator',
  'exec.command': 'Command',
  'rag.search': 'RAG',
  'tool.mcp': 'MCP',
  'tool.workflow': 'Workflows',
  'tool.web_search': 'Web',
  'tool.crawler': 'Crawler',
  'tts.sts': 'TTS',
  'out.speech': 'TTS',
  'sink.playback': 'Playback',
  'source.tone': 'Test Source',
  'pipe.delay': 'Delay',
  'pipe.parcs': 'Partials',
  'sink.collect': 'Collector',
};

export function shortNodeName(type: string, id: string, params?: Record<string, unknown>): string {
  if (type === 'llm.omlx' && params && params.targetLanguage !== undefined) return 'Translate';
  if (type === 'translate.llm') return 'Translate';
  return SHORT_NAMES[type] ?? NODE_META[type]?.title?.split(' ')[0] ?? id;
}

export function serviceOfNode(type: string, params?: Record<string, unknown>): 'web' | 'asr' | 'omlx' | 'tts' | 'omni' | 'splash' {
  if (type === 'asr.transcript') return 'asr';
  if (type === 'full.translate.omlx') return 'omlx';
  if (
    type === 'llm.omlx' ||
    type === 'translate.llm' ||
    type === 'agent.tools' ||
    type === 'turn.detector' ||
    type === 'decision.llm' ||
    type === 'goal.validator'
  ) {
    return String(params?.model ?? '').toLowerCase().endsWith('.gguf') ? 'splash' : 'omlx';
  }
  if (type === 'llm.splash') {
    return 'splash';
  }
  if (type === 'tts.sts') {
    return String(params?.url ?? '').includes(':8092') || isOmniModel(String(params?.model ?? '')) ? 'omni' : 'tts';
  }
  if (type === 'out.speech') {
    return String(params?.ttsUrl ?? '').includes(':8092') || isOmniModel(String(params?.model ?? '')) ? 'omni' : 'tts';
  }
  return 'web';
}

export function isOmniModel(id: string): boolean {
  return /lfm.*omni/i.test(id);
}

/** Runtime + porta REAL do serviço usado pelo nó, para exibir no Runner bar e nos logs.
 *  `params` é necessário: tts.sts/out.speech podem apontar para :8092 (mlx-vlm/Omni)
 *  em vez de :8091 (mlx-audio) — sem isso o Omni aparecia como mlx-audio. */
export function runtimePortOfNode(type: string, params?: Record<string, unknown>): string {
  const svc = serviceOfNode(type, params);
  if (svc === 'omni') return 'MLX-VLM:8092';
  if (svc === 'tts') return 'MLX-AUDIO:8091';
  if (svc === 'asr') return 'MLX-AUDIO:8090';
  if (svc === 'omlx') return 'OMLX:8080';
  if (svc === 'splash') return 'SPLASH:8000';
  return 'NODE.JS:8787';
}

/** Cor única por serviço — usada no título dos blocos de log e nas pílulas da barra de etapas.
 * Qualquer `nome:porta` tem sempre a mesma cor em qualquer lugar da UI (painel superior
 * e título do log), para o dono identificar o serviço de relance. */
export const SERVICE_COLOR: Record<string, string> = {
  web: '#0369a1',        // NODE.JS:8787 — azul escuro
  asr: '#14b8a6',        // MLX-AUDIO:8090 — teal
  omlx: '#f59e0b',       // OMLX:8080 — âmbar
  tts: '#ec4899',        // MLX-AUDIO:8091 — rosa
  omni: '#3b82f6',       // MLX-VLM:8092 — azul
  splash: '#6366f1',     // SPLASH:8000 — índigo
};

export function serviceColor(svc: string | undefined): string {
  return svc ? (SERVICE_COLOR[svc] ?? '#94a3b8') : '#94a3b8';
}

export interface ParamDoc {
  help: string;
  def?: string;
  // tipo de controle sugerido (além da heurística por nome/valor)
  control?: 'dropdown' | 'slider' | 'toggle' | 'textarea' | 'json' | 'model' | 'text' | 'source';
  options?: { val: string; label: string }[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}

const BACKENDS = [
  { val: 'sck', label: 'Apps — áudio dos aplicativos (ScreenCaptureKit)' },
  { val: 'sounddevice', label: 'Mic — microfone / entrada de áudio' },
  { val: 'chat', label: 'Chat — entrada de texto' },
];
export const LANGS = [
  { val: 'Portuguese', label: 'Portuguese (português) ★' },
  { val: 'English', label: 'English (inglês) ★' },
  { val: 'Spanish', label: 'Spanish (espanhol)' },
  { val: 'French', label: 'French (francês)' },
  { val: 'German', label: 'German (alemão)' },
  { val: 'Italian', label: 'Italian (italiano)' },
  { val: 'Dutch', label: 'Dutch (holandês)' },
  { val: 'Polish', label: 'Polish (polonês)' },
  { val: 'Russian', label: 'Russian (russo)' },
  { val: 'Chinese', label: 'Chinese (chinês)' },
  { val: 'Japanese', label: 'Japanese (japonês)' },
  { val: 'Korean', label: 'Korean (coreano)' },
  { val: 'Arabic', label: 'Arabic (árabe)' },
  { val: 'Turkish', label: 'Turkish (turco)' },
  { val: 'Hindi', label: 'Hindi' },
  { val: 'Ukrainian', label: 'Ukrainian (ucraniano)' },
  { val: 'Czech', label: 'Czech (tcheco)' },
  { val: 'Swedish', label: 'Swedish (sueco)' },
  { val: 'Norwegian', label: 'Norwegian (norueguês)' },
  { val: 'Danish', label: 'Danish (dinamarquês)' },
  { val: 'Finnish', label: 'Finnish (finlandês)' },
  { val: 'Greek', label: 'Greek (grego)' },
  { val: 'Hebrew', label: 'Hebrew (hebraico)' },
  { val: 'Thai', label: 'Thai (tailandês)' },
  { val: 'Vietnamese', label: 'Vietnamese (vietnamita)' },
  { val: 'Indonesian', label: 'Indonesian (indonésio)' },
  { val: 'Malay', label: 'Malay (malaio)' },
  { val: 'Romanian', label: 'Romanian (romeno)' },
  { val: 'Hungarian', label: 'Hungarian (húngaro)' },
  { val: 'Bulgarian', label: 'Bulgarian (búlgaro)' },
  { val: 'Croatian', label: 'Croatian (croata)' },
  { val: 'Slovak', label: 'Slovak (eslovaco)' },
  { val: 'Slovenian', label: 'Slovenian (esloveno)' },
  { val: 'Serbian', label: 'Serbian (sérvio)' },
  { val: 'Catalan', label: 'Catalan (catalão)' },
  { val: 'Galician', label: 'Galician (galego)' },
  { val: 'Basque', label: 'Basque (basco)' },
  { val: 'Irish', label: 'Irish (irlandês)' },
  { val: 'Icelandic', label: 'Icelandic (islandês)' },
  { val: 'Estonian', label: 'Estonian (estoniano)' },
  { val: 'Latvian', label: 'Latvian (letão)' },
  { val: 'Lithuanian', label: 'Lithuanian (lituano)' },
  { val: 'Persian', label: 'Persian (persa)' },
  { val: 'Urdu', label: 'Urdu' },
  { val: 'Bengali', label: 'Bengali' },
  { val: 'Tamil', label: 'Tamil' },
  { val: 'Telugu', label: 'Telugu' },
  { val: 'Marathi', label: 'Marathi' },
  { val: 'Gujarati', label: 'Gujarati' },
  { val: 'Kannada', label: 'Kannada' },
  { val: 'Malayalam', label: 'Malayalam' },
  { val: 'Punjabi', label: 'Punjabi' },
  { val: 'Swahili', label: 'Swahili (suaíli)' },
  { val: 'Tagalog', label: 'Tagalog' },
  { val: 'Afrikaans', label: 'Afrikaans (africâner)' },
];

export const PARAM_HELP: Record<string, Record<string, ParamDoc>> = {
  'capture': {
    backend: { help: 'Apps: áudio dos aplicativos · Mic: microfone/entrada · Chat: texto', def: 'chat', control: 'dropdown', options: BACKENDS },
    input: { help: 'Apps: qual aplicativo (Todas = todos, menos o áudio do próprio Falador) · Mic: qual entrada (Padrão do sistema)', def: '', control: 'source' },
    isDefault: { help: 'marca este Input como padrão (botão Microfone/Voz na topbar)', def: 'false', control: 'toggle' },
  },
  'input.chat': {
    placeholder: { help: 'texto exibido no campo de prompt da interface', def: 'Digite sua mensagem ou comando…', control: 'text' },
    initialMessage: { help: 'mensagem inicial opcional enviada automaticamente ao iniciar o fluxo', def: '', control: 'textarea' },
  },
  'asr.transcript': {
    mode: { help: 'Stream: ao vivo pelo WS (parciais; só Nemotron e Voxtral) · Full: frase inteira por janela (qualquer modelo)', def: 'stream', control: 'dropdown', options: [
      { val: 'stream', label: 'Stream — ao vivo (WS)' },
      { val: 'full', label: 'Full — frase inteira (POST)' },
    ] },
    model: { help: 'modelo de transcrição (a lista muda com o modo)', def: 'nemotron-3.5-asr-streaming-0.6b', control: 'model' },
    flushSec: { help: 'modo Full: duração da janela antes de transcrever (s). Curta = menor latência, corta frases', def: '10', control: 'slider', min: 2, max: 60, step: 1, unit: 's' },
    minSilenceMs: { help: 'modo Full: fecha a frase após silêncio de N ms (VAD por energia). 500 ms é o padrão de mercado', def: '500', control: 'slider', min: 200, max: 2000, step: 100, unit: 'ms' },
    rmsGate: { help: 'modo Full: nível de energia (RMS 0..1) abaixo do qual conta silêncio', def: '0.00015', control: 'text' },
    minSpeechMs: { help: 'modo Full: fala mínima (ms) na janela para enviar ao modelo. Janelas só de silêncio são descartadas (evita “Thank you”)', def: '300', control: 'slider', min: 0, max: 2000, step: 50, unit: 'ms' },
    url: { help: 'WebSocket do server mlx-audio (modo Stream)', def: 'ws://127.0.0.1:8090/v1/realtime' },
    inputRate: { help: 'sample rate do PCM que entra (Hz)', def: '16000', control: 'slider', min: 8000, max: 48000, step: 8000, unit: 'Hz' },
    serverVad: { help: 'VAD do servidor detecta fim de fala', def: 'true', control: 'toggle' },
    commitEveryMs: { help: 'sem serverVad: força transcrição a cada N ms', def: '900', control: 'slider', min: 200, max: 3000, step: 100, unit: 'ms' },
    silenceThresholdMs: { help: 'sem serverVad: silêncio de N ms = fim de turno', def: '800', control: 'slider', min: 200, max: 3000, step: 100, unit: 'ms' },
    maxPendingMs: { help: 'teto em ms de áudio retido antes de conectar/reconectar (anti-drift)', def: '2000', control: 'slider', min: 200, max: 10000, step: 200, unit: 'ms' },
    emitInterruptOnSpeech: { help: 'emite barge-in (interrupt) quando fala recomeça para abortar geração obsoleta', def: 'false', control: 'toggle' },
    bargeInDebounceMs: { help: 'duração mínima de fala sustentada (ms) para disparar interrupt (filtra ruído)', def: '300', control: 'slider', min: 50, max: 1500, step: 50, unit: 'ms' },
    outputRequired: { help: 'exige conexão na porta de saída out (OFF = funciona sem nó Output)', def: 'false', control: 'toggle' },
  },
  'full.translate.omlx': {
    sttModel: { help: 'modelo STT realtime no oMLX (WS /v1/audio/transcriptions/realtime)', def: 'mlx-community--nemotron-3.5-asr-streaming-0.6b', control: 'model' },
    translateModel: { help: 'modelo de tradução/LLM no oMLX (/v1/chat/completions)', def: 'Hy-MT3-1.8B-MLX-4bit', control: 'model' },
    ttsModel: { help: 'modelo TTS no oMLX (/v1/audio/speech) ou — para só legenda', def: 'mlx-community--Kokoro-82M-bf16', control: 'model' },
    sourceLanguage: { help: 'idioma de entrada (vazio = auto-detect na origem)', def: '', control: 'dropdown', options: [{ val: '', label: '— (auto-detect)' }, ...LANGS] },
    targetLanguage: { help: 'idioma de saída da tradução (sem auto-detect)', def: 'Portuguese', control: 'dropdown', options: LANGS },
    ttsLanguage: { help: 'idioma da FALA (escolha direta na hora; vazio = segue targetLanguage). A lista é a do modelo TTS: LFM3-Audio fala 18 idiomas', def: 'Portuguese', control: 'dropdown', options: LANGS },
    voice: { help: 'voz do modelo TTS (dinâmica via /api/omlx/voices)', def: 'female', control: 'dropdown', options: [{ val: 'female', label: 'female' }, { val: 'male', label: 'male' }] },
    ttsSpeed: { help: 'velocidade da fala (1.0 = normal; >1 reduz atraso)', def: '1.25', control: 'slider', min: 0.75, max: 2, step: 0.05 },
    waitK: { help: 'palavras mínimas antes de iniciar tradução streaming (Wait-k). Mais alto = commit maior (frase inteira) e menos fala picotada', def: '6', control: 'slider', min: 1, max: 12, step: 1 },
    minIntervalMs: { help: 'intervalo mínimo entre traduções parciais (ms)', def: '200', control: 'slider', min: 50, max: 2000, step: 50, unit: 'ms' },
    silenceFlushMs: { help: 'tempo de inatividade de delta para fechar segmento STT (ms). Mais alto = turno maior, menos caudas de 1 palavra', def: '1000', control: 'slider', min: 200, max: 3000, step: 100, unit: 'ms' },
    maxQueue: { help: 'máximo de falas pendentes na fila TTS', def: '3', control: 'slider', min: 1, max: 8, step: 1 },
    temperature: { help: 'criatividade da tradução (0 = determinístico)', def: '0', control: 'slider', min: 0, max: 1, step: 0.05 },
    maxTokens: { help: 'máximo de tokens gerados por tradução', def: '256', control: 'slider', min: 32, max: 1024, step: 32 },
    logprobThreshold: { help: 'limiar mínimo de confiança/logprob para aceitar segmento STT', def: '0.45', control: 'slider', min: 0, max: 1, step: 0.05 },
    baseUrl: { help: 'servidor oMLX unificado (STT + Translate + TTS)', def: 'http://127.0.0.1:8080', control: 'text' },
  },
  'translate.llm': {
    model: { help: 'modelo tradutor (MLX safetensors ou GGUF)', def: 'Hy-MT2-1.8B-8bit', control: 'model' },
    sourceLanguage: { help: 'idioma de entrada (vazio = auto-detect)', def: '', control: 'dropdown', options: [{ val: '', label: '— (auto-detect)' }, ...LANGS] },
    targetLanguage: { help: 'idioma de saída', def: 'Portuguese', control: 'dropdown', options: LANGS },
  },
  'llm.omlx': {
    baseUrl: { help: 'servidor OpenAI-compat (omlx)', def: 'http://127.0.0.1:8080' },
    model: { help: 'modelo de texto no omlx', def: 'LiquidAI--LFM3-1.7B-MLX-4bit', control: 'model' },
    targetLanguage: { help: 'idioma da tradução (usado quando template está vazio)', def: '', control: 'dropdown', options: [
      { val: 'Portuguese', label: 'Português' },
      { val: 'English', label: 'Inglês' },
      { val: 'Spanish', label: 'Espanhol' },
      { val: 'French', label: 'Francês' },
      { val: 'German', label: 'Alemão' },
    ] },
    system: { help: 'system prompt: papel e idioma da resposta', def: '(sem system)', control: 'textarea' },
    template: { help: 'JSON array de strings: instrução ANTES do texto recebido. Vazio = só o texto', def: '[]', control: 'json' },
    temperature: { help: 'criatividade (0 = determinístico)', def: '0.2', control: 'slider', min: 0, max: 1, step: 0.1 },
    maxTokens: { help: 'máximo de tokens gerados', def: '256', control: 'slider', min: 16, max: 2048, step: 16 },
    enableThinking: { help: 'false OBRIGATÓRIO no LFM3 (senão conteúdo vem vazio)', def: 'false', control: 'toggle' },
    historyMax: { help: 'pares user/assistant no contexto (0 = sem memória)', def: '0', control: 'slider', min: 0, max: 20, step: 1 },
    historyCharBudget: { help: 'orçamento máximo de caracteres no histórico antes de podar pares antigos', def: '4000', control: 'slider', min: 500, max: 16000, step: 500, unit: 'chars' },
    useContext: { help: 'consulta documentos/runbooks locais via RAG BM25 e injeta trechos relevantes no system', def: 'false', control: 'toggle' },
    contextTopK: { help: 'número máximo de chunks recuperados via BM25', def: '3', control: 'slider', min: 1, max: 10, step: 1 },
    contextTags: { help: 'JSON array opcional de tags para filtrar documentos (ex.: ["nginx","ops"])', def: '[]', control: 'json' },
    contextMaxChars: { help: 'limite máximo de caracteres do bloco RAG injetado no system', def: '2400', control: 'slider', min: 400, max: 8000, step: 200, unit: 'chars' },
  },
  'llm.splash': {
    url: { help: 'servidor Splash (OpenAI-compat)', def: 'http://127.0.0.1:8000' },
    model: { help: 'modelo GGUF no Splash (ex: unsloth/Qwen3.8-27B-GGUF)', def: '', control: 'model' },
    temperature: { help: 'criatividade', def: '0.1', control: 'slider', min: 0, max: 1, step: 0.1 },
    maxTokens: { help: 'máximo de tokens gerados', def: '512', control: 'slider', min: 16, max: 2048, step: 16 },
    topP: { help: 'nucleus sampling', def: '0.9', control: 'slider', min: 0, max: 1, step: 0.05 },
    system: { help: 'system prompt opcional', def: '', control: 'textarea' },
    enableThinking: { help: 'ativar thinking se modelo suportar', def: 'false', control: 'toggle' },
    timeoutMs: { help: 'timeout da requisição (ms)', def: '60000', control: 'slider', min: 5000, max: 300000, step: 5000 },
  },
  'agent.tools': {
    baseUrl: { help: 'servidor OpenAI-compat (omlx)', def: 'http://127.0.0.1:8080' },
    model: { help: 'modelo de texto com suporte a tool_calls no omlx', def: 'LiquidAI--LFM3-1.7B-MLX-4bit', control: 'model' },
    system: { help: 'system prompt: papel do agente e instruções de investigação', def: '(sem system)', control: 'textarea' },
    maxSteps: { help: 'limite rígido de passos de tool_calls por turno (máx 12)', def: '5', control: 'slider', min: 1, max: 12, step: 1 },
    maxToolOutputChars: { help: 'orçamento máximo de caracteres por retorno de tool (tail)', def: '8000', control: 'slider', min: 500, max: 32000, step: 500, unit: 'chars' },
    approvalPolicy: {
      help: 'política de aprovação humana antes de invocar tools (o seletor A/B/C do Runner sobrescreve no Run)',
      def: 'always',
      control: 'dropdown',
      options: [
        { val: 'always', label: 'A · perguntar tudo (toda chamada abre gate)' },
        { val: 'non_readonly', label: 'B · só destrutivos/alteração/sensíveis' },
        { val: 'never', label: 'C · aprovar tudo (sem gate)' },
      ],
    },
    d1Model: { help: 'modelo d1 opcional para triagem de risco (ex.: d1-2B-MLX-4bit)', def: '' },
    validatorModel: { help: 'modelo INDEPENDENTE que valida a conclusão do objetivo (deve ser diferente do executor)', def: 'LiquidAI--LFM3-1.7B-MLX-4bit', control: 'model' },
    goalConfidenceThreshold: { help: 'confiança mínima do avaliador para aceitar conclusão (0–1)', def: '0.8', control: 'slider', min: 0, max: 1, step: 0.05 },
    enableThinking: { help: 'false OBRIGATÓRIO no LFM3 (senão conteúdo vem vazio)', def: 'false', control: 'toggle' },
    historyMax: { help: 'pares user/assistant mantidos no contexto (0 = sem memória)', def: '4', control: 'slider', min: 0, max: 20, step: 1 },
    historyCharBudget: { help: 'orçamento máximo de caracteres no histórico antes de podar', def: '4000', control: 'slider', min: 500, max: 16000, step: 500, unit: 'chars' },
    temperature: { help: 'criatividade (0.1 = objetivo)', def: '0.1', control: 'slider', min: 0, max: 1, step: 0.1 },
    maxTokens: { help: 'máximo de tokens por passo do agente', def: '512', control: 'slider', min: 64, max: 4096, step: 64 },
    checkpointEverySteps: { help: 'a cada N passos o agente registra checkpoint do plano (0 = desliga)', def: '0', control: 'slider', min: 0, max: 12, step: 1 },
  },
  'turn.detector': {
    baseUrl: { help: 'servidor omlx (/v1/systemone)', def: 'http://127.0.0.1:8080' },
    model: { help: 'modelo de decisão calibrado (d1-2B)', def: 'd1-2B-MLX-4bit', control: 'model' },
    mode: { help: 'systemone = d1 semântico (~40 ms); heuristic = pontuação', def: 'systemone', control: 'dropdown', options: [{ val: 'systemone', label: 'systemone — d1 semântico' }, { val: 'heuristic', label: 'heuristic — pontuação' }] },
    minWords: { help: 'turnos com menos palavras só fecham por timeout', def: '3', control: 'slider', min: 1, max: 15, step: 1 },
    completeThreshold: { help: 'confiança mínima de complete para liberar imediatamente', def: '0.65', control: 'slider', min: 0, max: 1, step: 0.05 },
    maxWaitMs: { help: 'tempo máximo segurando turno incomplete antes de liberar', def: '2200', control: 'slider', min: 300, max: 8000, step: 100, unit: 'ms' },
    maxMergedTurns: { help: 'máximo de segmentos ASR mesclados num único turno', def: '4', control: 'slider', min: 1, max: 10, step: 1 },
  },
  'exec.command': {
    transport: { help: 'local = spawn direto (shell:false); ssh = remoto via ssh BatchMode', def: 'local', control: 'dropdown', options: [{ val: 'local', label: 'local — máquina atual' }, { val: 'ssh', label: 'ssh — servidor remoto' }] },
    mode: { help: 'readonly = prefixos seguros padrão; allowlist = lista explícita', def: 'readonly', control: 'dropdown', options: [{ val: 'readonly', label: 'readonly — diagnóstico seguro' }, { val: 'allowlist', label: 'allowlist — lista explícita' }] },
    dryRun: { help: 'SEGURO POR PADRÃO: valida e audita sem executar o comando real', def: 'true', control: 'toggle' },
    allowedPrefixes: { help: 'JSON array de prefixos de comando permitidos (ex.: ["df","uptime","journalctl"])', def: '["uname","uptime","df",...]', control: 'json' },
    allowedHosts: { help: 'JSON array obrigatório para SSH (vazio recusa SSH)', def: '[]', control: 'json' },
    defaultHost: { help: 'host SSH padrão quando payload não informar host', def: '' },
    jumpHosts: { help: 'bastion / jump hosts para SSH (ex.: ["bastion.corp"])', def: '[]', control: 'json' },
    sshUser: { help: 'usuário SSH (se vazio usa ~/.ssh/config)', def: '' },
    sshPort: { help: 'porta SSH', def: '22' },
    cwd: { help: 'diretório de trabalho (apenas transport=local)', def: '' },
    timeoutMs: { help: 'timeout de execução do processo (ms, máx 60000)', def: '15000', control: 'slider', min: 1000, max: 60000, step: 1000, unit: 'ms' },
    maxOutputBytes: { help: 'limite de bytes preservados de stdout/stderr (tail)', def: '32768' },
    approvalLevel: {
      help: 'nível de aprovação (o seletor A/B/C do Runner sobrescreve no Run): A = gate em tudo; B = só destrutivos/alteração; C = aprova tudo',
      def: 'non_readonly',
      control: 'dropdown',
      options: [
        { val: 'ask_all', label: 'A · Perguntar tudo' },
        { val: 'non_readonly', label: 'B · Só destrutivos/alteração' },
        { val: 'approve_all', label: 'C · Aprovar tudo' },
      ],
    },
    toolName: { help: 'nome da tool exposta ao agent.tools (vazio = exec_local/exec_ssh)', def: '' },
    allowedJumpHosts: { help: 'JSON array de bastions permitidos (jumpHosts só aceita hosts daqui)', def: '[]', control: 'json' },
    sshConfigPath: { help: 'caminho do ~/.ssh/config usado nas conexões', def: '~/.ssh/config' },
    identityFile: { help: 'chave privada SSH (caminho absoluto)', def: '' },
    useSshAgent: { help: 'usa o ssh-agent local para autenticação', def: 'false', control: 'toggle' },
    strictHostKeyChecking: { help: 'verificação de host key do SSH', def: 'yes', control: 'dropdown', options: [{ val: 'yes', label: 'yes — recusa host desconhecido' }, { val: 'accept-new', label: 'accept-new — aceita novos, bloqueia alterados' }] },
    connectTimeoutSec: { help: 'timeout de conexão SSH (s)', def: '5', control: 'slider', min: 1, max: 30, step: 1, unit: 's' },
    hostPolicies: { help: 'JSON objeto host→política (ex.: {"192.168.64.7": {"mode":"allowlist"}})', def: '{}', control: 'json' },
    auditLogPath: { help: 'arquivo JSONL de auditoria das execuções', def: 'logs/exec-audit.jsonl' },
  },
  'rag.search': {
    toolName: { help: 'nome da tool exposta ao agent.tools', def: 'search_docs' },
    topK: { help: 'número máximo de trechos retornados por consulta BM25', def: '3', control: 'slider', min: 1, max: 10, step: 1 },
    tags: { help: 'JSON array opcional de tags padrão para filtrar documentos', def: '[]', control: 'json' },
    maxChars: { help: 'limite máximo de caracteres retornados pela busca', def: '2400', control: 'slider', min: 400, max: 8000, step: 200, unit: 'chars' },
    docsPath: { help: 'caminho do arquivo de índice de documentos', def: 'context/docs.json' },
  },
  'tool.mcp': {
    serverName: { help: 'prefixo/namespace opcional nas tools (evita colisão entre MCPs)', def: '' },
    transport: {
      help: 'transporte JSON-RPC 2.0 do servidor MCP',
      def: 'stdio',
      control: 'dropdown',
      options: [
        { val: 'stdio', label: 'stdio — processo filho local (shell:false)' },
        { val: 'http', label: 'http — Streamable HTTP' },
      ],
    },
    command: { help: 'binário para transporte stdio (ex.: npx ou caminho absoluto)', def: '' },
    args: { help: 'JSON array de argumentos para o comando stdio', def: '[]', control: 'json' },
    envAllowlist: { help: 'JSON array de nomes de variáveis de ambiente permitidas (nunca coloque segredos aqui)', def: '[]', control: 'json' },
    url: { help: 'endpoint Streamable HTTP (localhost/127.0.0.1 liberado por padrão)', def: '' },
    allowedUrls: { help: 'JSON array de URLs externas explicitamente permitidas para transporte http', def: '[]', control: 'json' },
    allowedTools: { help: 'JSON array obrigatório das tools do MCP liberadas ao agente (vazio = bloqueado)', def: '[]', control: 'json' },
    dryRun: { help: 'SEGURO POR PADRÃO: valida e audita chamadas MCP sem executar', def: 'true', control: 'toggle' },
    timeoutMs: { help: 'timeout de cada chamada RPC MCP (ms, máx 60000)', def: '15000', control: 'slider', min: 1000, max: 60000, step: 1000, unit: 'ms' },
    auditLogPath: { help: 'arquivo JSONL de auditoria das chamadas MCP', def: 'logs/exec-audit.jsonl' },
  },
  'tool.workflow': {
    flowsDir: { help: 'diretório restrito onde os workflows (.json) são lidos e salvos', def: 'apps/tui/flows', control: 'text' },
    agentsMdPath: { help: 'caminho do AGENTS.md atualizado ao salvar workflows', def: 'AGENTS.md', control: 'text' },
    dryRun: { help: 'valida e gera preview sem gravar arquivos em disco', def: 'false', control: 'toggle' },
    allowDelete: { help: 'permite remover workflows (agente-workflows é sempre protegido)', def: 'false', control: 'toggle' },
    auditLogPath: { help: 'arquivo JSONL de auditoria das operações de workflow', def: 'logs/exec-audit.jsonl', control: 'text' },
  },
  'tool.web_search': {
    provider: { help: 'motor de busca', def: 'auto', control: 'dropdown', options: [{ val: 'auto', label: 'auto — tenta searxng, cai pro DDG' }, { val: 'ddg', label: 'ddg — DuckDuckGo Instant Answer' }, { val: 'searxng', label: 'searxng — instância própria' }] },
    searxngUrl: { help: 'URL da instância SearXNG (provider=searxng/auto)', def: 'https://core.searxng.orb.local', control: 'text' },
    endpoint: { help: 'endpoint de busca DDG (provider=ddg)', def: 'https://api.duckduckgo.com/', control: 'text' },
    timeoutMs: { help: 'timeout da consulta HTTP (ms, máx 30000)', def: '8000', control: 'slider', min: 1000, max: 30000, step: 1000, unit: 'ms' },
    maxResults: { help: 'número máximo de resultados retornados pela busca', def: '5', control: 'slider', min: 1, max: 15, step: 1 },
    maxChars: { help: 'limite máximo de caracteres retornados por busca ou página', def: '4000', control: 'slider', min: 500, max: 16000, step: 500, unit: 'chars' },
  },
  'tool.crawler': {
    maxPages: { help: 'número máximo de páginas visitadas no crawl (1 a 20)', def: '5', control: 'slider', min: 1, max: 20, step: 1 },
    maxDepth: { help: 'profundidade máxima de links seguidos no BFS (0 a 3)', def: '1', control: 'slider', min: 0, max: 3, step: 1 },
    sameOriginOnly: { help: 'restringe o crawl à mesma origem (protocolo + host + porta) da URL inicial', def: 'true', control: 'toggle' },
    allowedDomains: { help: 'JSON array opcional de domínios permitidos (ex.: ["example.com"]). Vazio = qualquer domínio público', def: '[]', control: 'json' },
    timeoutMs: { help: 'timeout por página HTTP (ms, 1000 a 30000)', def: '8000', control: 'slider', min: 1000, max: 30000, step: 1000, unit: 'ms' },
    maxCharsPerPage: { help: 'limite máximo de caracteres extraídos por página', def: '4000', control: 'slider', min: 500, max: 16000, step: 500, unit: 'chars' },
    maxTotalChars: { help: 'limite máximo de caracteres no relatório consolidado', def: '16000', control: 'slider', min: 1000, max: 32000, step: 1000, unit: 'chars' },
    maxBytes: { help: 'limite máximo de bytes lidos por resposta HTTP (trunca além disso)', def: '2097152' },
    userAgent: { help: 'cabeçalho User-Agent enviado nas requisições HTTP', def: 'FaladorCrawler/1.0 (local-on-device)', control: 'text' },
  },
  'decision.llm': {
    baseUrl: { help: 'servidor OpenAI-compat (omlx)', def: 'http://127.0.0.1:8080' },
    model: { help: 'systemone: d1-2B (~40 ms, calibrado); chat: LLM de texto', def: 'LiquidAI--LFM3-1.7B-MLX-4bit', control: 'model' },
    mode: { help: 'chat = LLM responde a opção; systemone = decisão calibrada d1', def: 'chat', control: 'dropdown', options: [{ val: 'chat', label: 'chat — LLM de texto' }, { val: 'systemone', label: 'systemone — d1 calibrado' }] },
    options: { help: 'JSON array: opções de roteamento — cada uma vira uma PORTA de saída', def: '["auto","humano"]', control: 'json' },
    criteria: { help: 'JSON objeto opção→critério em inglês (systemone)', def: '{}', control: 'json' },
    instructions: { help: 'instrução da decisão (chat)', def: 'Decida a categoria do texto. Responda com UMA opção.', control: 'textarea' },
    defaultOption: { help: 'opção usada quando a resposta não casa', def: 'primeira opção' },
    temperature: { help: 'criatividade (chat)', def: '0.0', control: 'slider', min: 0, max: 1, step: 0.1 },
    maxTokens: { help: 'máximo de tokens (chat)', def: '8', control: 'slider', min: 1, max: 64, step: 1 },
    enableThinking: { help: 'desliga o pensamento do LFM3', def: 'false', control: 'toggle' },
  },
  'tts.sts': {
    url: { help: 'sidecar de voz (POST /tts). NÃO inclua /tts', def: 'http://127.0.0.1:8091' },
    language: { help: 'idioma da fala', def: 'English', control: 'dropdown', options: LANGS },
    voice: { help: 'voz do modelo', def: 'female', control: 'dropdown', options: [{ val: 'female', label: 'female' }, { val: 'male', label: 'male' }] },
    sampleRateHz: { help: 'sample rate (sidecar entrega 24 kHz)', def: '24000', control: 'slider', min: 16000, max: 48000, step: 8000, unit: 'Hz' },
    timeoutMs: { help: 'timeout da síntese (ms)', def: '60000' },
    speakOn: { help: 'quando falar: final = só no fim da frase; always = ao vivo (cada parcial)', def: 'final', control: 'dropdown', options: [{ val: 'final', label: 'final — só no fim' }, { val: 'always', label: 'always — ao vivo (parciais)' }] },
    maxTextChars: { help: 'corta o texto em N caracteres', def: '2000' },
  },
  'out.speech': {
    model: { help: 'modelo de voz TTS (ex.: LFM3-Audio, LFM3-Omni, Kokoro)', def: 'LiquidAI--LFM3-Audio-2B-MLX-8bit', control: 'model' },
    voice: { help: 'voz do modelo TTS', def: 'female', control: 'dropdown', options: [{ val: 'female', label: 'female' }, { val: 'male', label: 'male' }] },
    targetLanguage: { help: 'idioma da fala (seleção direta — sem detecção automática). O prompt do modelo TTS acompanha este idioma', def: 'Portuguese', control: 'dropdown', options: LANGS },
    playbackRate: { help: 'velocidade da fala (1.0 = normal; >1 reduz atraso)', def: '1.25', control: 'slider', min: 0.75, max: 2, step: 0.05 },
    maxClauseSec: { help: 'watchdog: cláusula acima deste tempo de áudio é abortada para não travar a fila de fala (frase sem pontuação final pode não terminar)', def: '20', control: 'slider', min: 5, max: 60, step: 5, unit: 's' },
    speakMinTailWords: { help: 'mínimo de palavras para virar fala: cauda menor (ex.: "field.", "Because") fica retida e entra na próxima fala', def: '4', control: 'slider', min: 1, max: 12, step: 1 },
    holdTailMaxMs: { help: 'rede de segurança: se a cauda retida não completar, fala depois deste tempo (ms)', def: '1500', control: 'slider', min: 300, max: 5000, step: 100, unit: 'ms' },
  },
  'sink.playback': {
    player: { help: 'binário que toca o WAV', def: '/usr/bin/afplay' },
    tempDir: { help: 'diretório dos WAVs temporários', def: '(tmp do sistema)' },
    playbackRate: { help: 'velocidade da fala (1.0 = normal; >1 mais rápido, reduz atraso)', def: '1.25', control: 'slider', min: 0.75, max: 2, step: 0.05 },
    maxQueue: { help: 'falas pendentes (ao vivo: descarta backlog antigo, mantém a mais recente)', def: '2', control: 'slider', min: 1, max: 8, step: 1 },
    muted: { help: 'inicia sem tocar áudio (legendas/fluxo siguen firmes)', def: 'false', control: 'toggle' },
  },
  'human.approve': {
    mode: {
      help: 'A = pergunta tudo no gate humano; B = só ações destrutivas/alteração ou sensíveis (decisão); C = aprova tudo direto (bypass)',
      def: 'non_readonly',
      control: 'dropdown',
      options: [
        { val: 'ask_all', label: 'A · Perguntar tudo' },
        { val: 'non_readonly', label: 'B · Só destrutivos/alteração' },
        { val: 'approve_all', label: 'C · Aprovar tudo' },
      ],
    },
  },
  'goal.validator': {
    baseUrl: { help: 'servidor OpenAI-compat (omlx)', def: 'http://127.0.0.1:8080' },
    model: { help: 'modelo INDEPENDENTE que valida a conclusão (deve ser diferente do executor)', def: 'LiquidAI--LFM3-1.7B-MLX-4bit', control: 'model' },
    confidenceThreshold: { help: 'confiança mínima para aceitar conclusão (0–1)', def: '0.8', control: 'slider', min: 0, max: 1, step: 0.05 },
  },
  'source.tone': {
    count: { help: 'quantas frases emitir', def: '5', control: 'slider', min: 1, max: 50, step: 1 },
    intervalMs: { help: 'pausa entre frases (ms)', def: '0', control: 'slider', min: 0, max: 5000, step: 100, unit: 'ms' },
    prefix: { help: 'texto da frase (numerada: prefix-1, prefix-2…)', def: 'tone' },
  },
  'pipe.delay': {
    delayMs: { help: 'atrasa cada mensagem N ms', def: '0', control: 'slider', min: 0, max: 5000, step: 100, unit: 'ms' },
  },
  'pipe.parcs': {},
  'sink.collect': {},
};