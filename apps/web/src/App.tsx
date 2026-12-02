// App — shell com duas telas (Criação | Execução). A criação usa a TopBar padrão;
// a execução (LiveView) tem header próprio (LIVE MODE). Estado de execução (useRunner)
// e o flow ao vivo são compartilhados; trocar uma etapa atualiza o param real e reinicia.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Theme, ToastNotification } from '@carbon/react';
import { ReactFlowProvider } from '@xyflow/react';
import { TopBar } from './components/TopBar';
import { BuilderView } from './views/BuilderView';
import { LiveView } from './views/LiveView';
import { PromptFaladorPopupPage } from './pages/PromptFaladorPopupPage';
import { useRunner } from './useRunner';
import { fetchCatalog, fetchFlows, fetchFlow, fetchModels, fetchApps, fetchMics, fetchContext, saveFlow, deleteFlow, uploadDoc, removeDoc, clearLogs, resetHistory, fetchServiceStatus, type Catalog, type Flow, type ContextDoc, type ServiceStatusMap } from './api';
import { isOmniModel, serviceOfNode } from './data';
import { applyContext, inferOutputLanguage, isDecisionModel, resolveDefaultNodeId, sanitizeFlow } from './live-utils';

// Serviços residentes do stack (o host :8787 nunca é parado). Parar = derrubar TODAS as soluções.
const ALL_SERVICES = ['omlx', 'asr', 'tts', 'omni'];

// Serviços (nome:porta) que o workflow realmente usa — para subir só o necessário.
const flowServices = (f: Flow): string[] => {
  const set = new Set<string>();
  for (const n of f.nodes) {
    if (n.enabled === false) continue;
    set.add(serviceOfNode(n.type, n.params));
  }
  set.delete('web'); // o host web é a própria UI
  return [...set];
};

// Modelos exatos selecionados na tela para cada sidecar (asr/tts/omni).
const flowServiceModels = (f: Flow): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const n of f.nodes) {
    if (n.enabled === false) continue;
    const svc = serviceOfNode(n.type, n.params);
    const m = typeof n.params?.model === 'string' ? n.params.model.trim() : '';
    if (!m || m === '-' || m === '—') continue;
    if ((svc === 'asr' || svc === 'tts' || svc === 'omni') && !out[svc]) {
      out[svc] = m;
    }
  }
  return out;
};

type InputMode = 'apps' | 'mic' | 'chat';
type OutputMode = 'write' | 'speak';

function modeFromFlow(f: Flow): InputMode {
  const defId = resolveDefaultNodeId(f, 'capture');
  const cap = (defId ? f.nodes.find((n) => n.id === defId) : undefined) ?? f.nodes.find((n) => n.type === 'capture');
  if (cap) {
    const backend = String(cap.params?.backend ?? 'chat');
    if (backend === 'chat' || cap.enabled === false) return 'chat';
    if (backend === 'sounddevice') return 'mic';
    return 'apps';
  }
  return 'chat';
}

function outputModeFromFlow(f: Flow): OutputMode {
  const out = f.nodes.find((n) => n.type === 'out.speech' && n.enabled !== false);
  return out ? 'speak' : 'write';
}

function scenarioLabel(name: string): string {
  if (name === 'agente-workflows') return 'Agente de Workflows';
  if (name.includes('entrevista') || name.startsWith('cenario2')) return 'Entrevista Técnica';
  if (name.includes('ops') || name.includes('servidor')) return 'Ops / Revisão de Servidor';
  if (name.includes('traducao') || name.includes('transcricao') || name.includes('tradutor')) return 'Tradução / Transcrição';
  if (name.includes('legendas') || name.startsWith('cenario1')) return 'Legendas ao vivo';
  if (name.includes('transcricao')) return 'Transcrição ao vivo';
  if (name.includes('tradutor-voz')) return 'Tradutor de voz';
  return name || 'Sessão';
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

// Check for popup mode via query parameter OU pathname (/prompt-falador)
const isPopup = typeof window !== 'undefined' && (
  new URLSearchParams(window.location.search).get('popup') === 'prompt-falador' ||
  window.location.pathname.replace(/\/+$/, '') === '/prompt-falador'
);

export function App() {
  // Popup mode: render only the prompt-falador popup page
  if (isPopup) {
    return <PromptFaladorPopupPage />;
  }

  const [view, setView] = useState<'builder' | 'live'>('live');
  const [theme, setTheme] = useState<'g100' | 'white'>(() => {
    try { return localStorage.getItem('falador.theme') === 'white' ? 'white' : 'g100'; } catch { return 'g100'; }
  });
  const [inputMode, setInputMode] = useState<InputMode>('chat');
  const lastVoiceModeRef = useRef<'apps' | 'mic'>('mic');
  const [outputMode, setOutputMode] = useState<OutputMode>('write');
  const [inputResetTick, setInputResetTick] = useState(0);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [flows, setFlows] = useState<{ name: string; description: string }[]>([]);
  const [currentFlow, setCurrentFlow] = useState('');
  const [readyFlow, setReadyFlow] = useState<string | null>(null);
  const [editFlowOpen, setEditFlowOpen] = useState(false);
  const [liveFlow, setLiveFlow] = useState<Flow | null>(null);
  const [models, setModels] = useState<{ omlx: string[]; cache: string[]; details?: { id: string; model_type: string }[] }>({ omlx: [], cache: [] });
  const [apps, setApps] = useState<string[]>([]);
  const [mics, setMics] = useState<{ id: number; name: string; sampleRate: number }[]>([]);
  const [contextDocs, setContextDocs] = useState<ContextDoc[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);
  const runner = useRunner();
  const actionsRef = useRef<{ getFlow: () => Flow; save: () => void } | null>(null);
  const seenAgentStepsRef = useRef(0);

  const syncModels = useCallback((next: { omlx: string[]; cache: string[]; details?: { id: string; model_type: string }[] }) => {
    setModels((prev) => {
      if (
        prev.omlx.length === next.omlx.length &&
        prev.cache.length === next.cache.length &&
        prev.omlx.every((m, i) => m === next.omlx[i]) &&
        prev.cache.every((m, i) => m === next.cache[i])
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const handleServiceStatus = useCallback((status: ServiceStatusMap) => {
    if (status.omlx) {
      fetchModels().then(syncModels).catch(() => {});
    }
  }, [syncModels]);

  const toggleTheme = () => {
    setTheme((cur) => {
      const next = cur === 'g100' ? 'white' : 'g100';
      try { localStorage.setItem('falador.theme', next); } catch { /* ignore */ }
      return next;
    });
  };

  useEffect(() => {
    fetchCatalog().then(setCatalog).catch(() => setToast('Falha ao carregar catálogo'));
    fetchFlows().then((fs) => {
      setFlows(fs);
      const defaultName = (fs.find((f) => f.name === 'especialista-ti') ?? fs[0])?.name;
      setCurrentFlow(defaultName || '');
      if (defaultName) {
        fetchFlow(defaultName).then((f) => {
          const initialMode = modeFromFlow(f);
          const initialOut = outputModeFromFlow(f);
          if (initialMode !== 'chat') lastVoiceModeRef.current = initialMode;
          setInputMode(initialMode);
          setOutputMode(initialOut);
          setLiveFlow(applyOutputMode(applyInputMode(f, initialMode), initialOut));
        }).catch(() => setToast('Falha ao carregar fluxo inicial'));
      }
    }).catch(() => setToast('Falha ao listar flows'));
    fetchModels().then(syncModels).catch(() => {});
    fetchApps().then(setApps).catch(() => {});
    fetchMics().then(setMics).catch(() => {});
    fetchContext().then(setContextDocs).catch(() => {});
  }, [syncModels]);

  const registerActions = useCallback((a: { getFlow: () => Flow; save: () => void }) => { actionsRef.current = a; }, []);
  const handleFlowLoaded = useCallback((name: string | null) => { setReadyFlow(name); }, []);
  const refreshFlows = useCallback(() => { fetchFlows().then(setFlows).catch(() => {}); }, []);

  // Atualiza automaticamente o dropdown de workflows quando o agente salvar ou remover um workflow
  useEffect(() => {
    const steps = runner.agentSteps;
    if (steps.length < seenAgentStepsRef.current) {
      seenAgentStepsRef.current = 0;
    }
    const fresh = steps.slice(seenAgentStepsRef.current);
    seenAgentStepsRef.current = steps.length;
    if (
      fresh.some(
        (s) =>
          s.phase === 'result' &&
          s.ok === true &&
          (s.tool === 'workflow_save' || s.tool === 'workflow_delete'),
      )
    ) {
      refreshFlows();
    }
  }, [runner.agentSteps, refreshFlows]);

  const applyInputMode = (f: Flow, mode: InputMode, targetNodeId?: string): Flow => {
    const targetId = targetNodeId ?? resolveDefaultNodeId(f, 'capture');
    const asrTurnTypes = new Set(['asr.transcript', 'asr.realtime.translate', 'turn.detector']);
    const asrTurnIds = new Set(f.nodes.filter((n) => asrTurnTypes.has(n.type)).map((n) => n.id));
    const voiceOnlySinkIds = new Set<string>();
    for (const n of f.nodes) {
      if (n.type !== 'out.speech') continue;
      const incoming = f.edges.filter((e) => e.to.split('.')[0] === n.id);
      if (incoming.length > 0 && incoming.every((e) => asrTurnIds.has(e.from.split('.')[0]))) {
        voiceOnlySinkIds.add(n.id);
      }
    }
    const updatedInputs = f.nodes.map((n) => {
      if (n.type === 'capture' && (!targetId || n.id === targetId)) {
        const params: Record<string, unknown> = { ...n.params };
        if (mode === 'chat') {
          params.backend = 'chat';
        } else if (mode === 'mic') {
          params.backend = 'sounddevice';
        } else {
          params.backend = 'sck';
        }
        return { ...n, enabled: true, params };
      }
      return n;
    });
    const voiceOn = updatedInputs.some(
      (n) => n.type === 'capture' && n.enabled !== false && n.params?.backend !== 'chat',
    );
    return {
      ...f,
      nodes: updatedInputs.map((n) => {
        if (n.type === 'input.chat') {
          return { ...n, enabled: !voiceOn };
        }
        if (asrTurnIds.has(n.id) || voiceOnlySinkIds.has(n.id)) {
          return { ...n, enabled: voiceOn };
        }
        return n;
      }),
    };
  };

  const applyOutputMode = (f: Flow, mode: OutputMode, targetNodeId?: string): Flow => {
    return {
      ...f,
      nodes: f.nodes.map((n) => {
        if (n.type === 'out.speech' && (!targetNodeId || n.id === targetNodeId)) {
          const nextParams: Record<string, unknown> = { ...n.params };
          if (mode === 'speak' && (!nextParams.model || nextParams.model === '-' || nextParams.model === '—')) {
            nextParams.model = String(nextParams.ttsUrl ?? '').includes(':8092')
              ? 'LFM3-Omni-2B-MLX-8bit'
              : 'LiquidAI--LFM3-Audio-2B-MLX-8bit';
          }
          return { ...n, enabled: mode === 'speak', params: nextParams };
        }
        if (n.type === 'sink.playback' || n.type === 'tts.sts') {
          return { ...n, params: { ...n.params, muted: mode === 'write' } };
        }
        return n;
      }),
    };
  };

  const startWithContext = (f: Flow, name?: string, testMode = false) =>
    runner.start(applyContext(sanitizeFlow(f, models), contextDocs), name ?? currentFlow, testMode);

  // Sobe/reinicia SÓ os serviços do workflow com os modelos exatos selecionados na tela.
  // Se o modelo selecionado não existir localmente, falha explicitamente (sem fallback).
  const ensureServicesAndStart = (f: Flow, testMode = false) => {
    const services = flowServices(f);
    const serviceModels = flowServiceModels(f);
    void (async () => {
      try {
        const startRes = await fetch('/api/services/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ services, models: serviceModels }),
        });
        const startData = await startRes.json().catch(() => ({}));
        if (!startRes.ok || startData?.ok === false) {
          setToast(String(startData?.error || 'Falha ao subir serviços com os modelos da tela'));
          return;
        }
        const restarted: string[] = Array.isArray(startData?.restarted) ? startData.restarted : [];
        const resolvedModels = (startData?.resolvedModels && typeof startData.resolvedModels === 'object' ? startData.resolvedModels : {}) as Record<string, string>;
        const modelsReady = (stRes: { services: ServiceStatusMap; loadedModels?: { tts?: string | null; omni?: string | null; asr?: string[] } } | null) => {
          if (!stRes) return true;
          const want = services as (keyof ServiceStatusMap)[];
          if (!want.every((s) => stRes.services[s] === true)) return false;
          for (const svc of ['tts', 'omni'] as const) {
            const expected = resolvedModels[svc];
            const loaded = stRes.loadedModels?.[svc];
            if (expected && typeof loaded === 'string' && loaded !== expected) return false;
          }
          return true;
        };
        if (restarted.length > 0) {
          setToast(`Reiniciando (${restarted.join(', ')}) com modelo selecionado na tela…`);
          await new Promise((r) => setTimeout(r, 1500));
        }
        const st = await fetchServiceStatus();
        if (!modelsReady(st)) {
          if (restarted.length === 0) setToast(`Subindo serviços (${services.join(', ')}) — aguardando ficarem prontos…`);
          const deadline = Date.now() + 90_000;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 2000));
            const st2 = await fetchServiceStatus().catch(() => null);
            if (modelsReady(st2)) break;
          }
        }
      } catch (e) {
        setToast(`Erro ao iniciar serviços: ${String(e)}`);
        return;
      }
      startWithContext(f, currentFlow, testMode);
    })();
  };

  const onTest = () => {
    const f = actionsRef.current?.getFlow();
    if (!f) return;
    if (f.nodes.length === 0) {
      setToast('Adicione pelo menos um nó antes de testar');
      return;
    }
    ensureServicesAndStart(f, true);
  };

  // Botão Iniciar: sobe SÓ os serviços do workflow (faladorctl) antes do run, sem rebuild.
  const handleStart = (f: Flow) => {
    ensureServicesAndStart(f, false);
  };

  // Botão Parar: derruba TODAS as soluções (menos o host :8787) + para o run.
  const handleStop = () => {
    void fetch('/api/services/stop', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ services: ALL_SERVICES }),
    }).catch(() => {});
    runner.stop();
  };

  const setModeAndSync = (next: InputMode, baseFlow = liveFlow, targetNodeId?: string) => {
    const defId = baseFlow ? resolveDefaultNodeId(baseFlow, 'capture') : null;
    const isDefault = !targetNodeId || !defId || targetNodeId === defId;
    if (isDefault) {
      if (next !== 'chat') lastVoiceModeRef.current = next;
      setInputMode(next);
      try { localStorage.setItem('falador.inputMode', next); } catch { /* ignore */ }
    }
    if (baseFlow) {
      const updated = applyInputMode(baseFlow, next, targetNodeId);
      setLiveFlow(updated);
      if (runner.running) startWithContext(updated, currentFlow);
    }
  };

  const setOutputModeAndSync = (next: OutputMode, baseFlow = liveFlow, targetNodeId?: string) => {
    if (!targetNodeId) {
      setOutputMode(next);
      try { localStorage.setItem('falador.outputMode', next); } catch { /* ignore */ }
    }
    if (baseFlow) {
      const updated = applyOutputMode(baseFlow, next, targetNodeId);
      setLiveFlow(updated);
      if (runner.running) startWithContext(updated, currentFlow);
    }
  };

  const onToggleInputMode = () => {
    const defId = liveFlow ? resolveDefaultNodeId(liveFlow, 'capture') ?? undefined : undefined;
    setInputResetTick((n) => n + 1);
    if (inputMode === 'chat') {
      setModeAndSync(lastVoiceModeRef.current, liveFlow, defId);
    } else {
      lastVoiceModeRef.current = inputMode;
      setModeAndSync('chat', liveFlow, defId);
    }
  };
  // write/speak do Output vive só no dropdown da etapa (setOutputModeAndSync via onUpdateStage).
  // O botão speaker da topbar é mute local desta janela (estado em LiveView), sem tocar em nós.
  const onGoLive = () => {
    const f = actionsRef.current?.getFlow();
    if (!f) return;
    runner.stop();
    // Ao vir do Builder para o Runner, a fonte da verdade é SEMPRE o grafo editado no Builder
    // (nunca sobrescrever backend/outputMode com localStorage antigo, senão desliga o ASR e a voz).
    const initialMode = modeFromFlow(f);
    const initialOut = outputModeFromFlow(f);
    if (initialMode !== 'chat') lastVoiceModeRef.current = initialMode;
    setInputMode(initialMode);
    setOutputMode(initialOut);
    try {
      localStorage.setItem('falador.inputMode', initialMode);
      localStorage.setItem('falador.outputMode', initialOut);
    } catch { /* ignore */ }
    setLiveFlow(applyOutputMode(applyInputMode(f, initialMode), initialOut));
    setView('live');
    fetchApps().then(setApps).catch(() => {});
    fetchMics().then(setMics).catch(() => {});
    fetchModels().then(setModels).catch(() => {});
  };
  const onSave = () => { actionsRef.current?.save(); setToast('Workflow salvo'); };

  const onNewFlow = async () => {
    const name = `workflow-${Date.now()}`;
    const blank: Flow = { version: 1, nodes: [], edges: [], stopWhenSourcesDone: false, description: 'Novo workflow personalizado' };
    await saveFlow(name, blank);
    await refreshFlows();
    setCurrentFlow(name);
    setEditFlowOpen(true);
    setToast(`Workflow "${name}" criado`);
  };

  const onDuplicateFlow = async () => {
    const f = actionsRef.current?.getFlow();
    if (!f || !currentFlow) return;
    let copyName = `${currentFlow}-copia`;
    let i = 2;
    while (flows.some((x) => x.name === copyName)) copyName = `${currentFlow}-copia-${i++}`;
    await saveFlow(copyName, { ...f });
    await refreshFlows();
    setCurrentFlow(copyName);
    setToast(`Workflow duplicado como "${copyName}"`);
  };

  const onDeleteFlow = async () => {
    if (!currentFlow) return;
    if (!window.confirm(`Remover permanentemente o workflow "${currentFlow}"?`)) return;
    try {
      await deleteFlow(currentFlow);
      const remaining = await fetchFlows();
      setFlows(remaining);
      setCurrentFlow(remaining[0]?.name ?? '');
      setToast(`Workflow "${currentFlow}" removido`);
    } catch {
      setToast('Falha ao remover workflow');
    }
  };

  const onRename = async (newName: string, newDesc: string) => {
    const f = actionsRef.current?.getFlow();
    if (!f) return;
    const updated: Flow = { ...f, description: newDesc };
    await saveFlow(newName, updated, newName !== currentFlow ? currentFlow : undefined);
    setCurrentFlow(newName);
    await refreshFlows();
    setToast('Detalhes do workflow salvos');
  };

  const onUpdateStage = (nodeId: string, param: string, value: unknown) => {
    if (!liveFlow) return;
    const target = liveFlow.nodes.find((n) => n.id === nodeId);
    if (target?.type === 'capture' && param === 'backend') {
      const mode: InputMode = value === 'mic' ? 'mic' : value === 'chat' ? 'chat' : 'apps';
      setModeAndSync(mode, liveFlow, nodeId);
      return;
    }
    // Segundo dropdown do Input: qual app (Apps) ou qual entrada (Mic). Não mexe no backend.
    if (target?.type === 'capture' && param === 'input') {
      const updated: Flow = {
        ...liveFlow,
        nodes: liveFlow.nodes.map((n) =>
          n.id === nodeId ? { ...n, params: { ...n.params, input: String(value ?? '') } } : n,
        ),
      };
      setLiveFlow(updated);
      if (runner.running) startWithContext(updated, currentFlow);
      return;
    }
    // Runner do asr.transcript: 1º dropdown = modo (Stream/Full), 2º = modelo.
    if (target?.type === 'asr.transcript' && (param === 'mode' || param === 'model')) {
      const patch: Record<string, unknown> =
        param === 'mode' ? { mode: value === 'full' ? 'full' : 'stream' } : { model: String(value ?? '') };
      let updated: Flow = {
        ...liveFlow,
        nodes: liveFlow.nodes.map((n) => (n.id === nodeId ? { ...n, params: { ...n.params, ...patch } } : n)),
      };
      // Quando o mode muda, reescreve SÓ as arestas que saem deste nó, trocando o
      // par de portas no MESMO consumidor: out_stream→in_stream vira out_txt→in_txt
      // (e vice-versa). Mudar só o lado FROM deixava o TO na porta errada
      // (phrase→tokens_parcial = PORT_TYPE_MISMATCH, medido 2026-12-01 15:05:42).
      if (param === 'mode') {
        const newMode = value === 'full' ? 'full' : 'stream';
        const fromStream = `${nodeId}.out_stream`;
        const fromTxt = `${nodeId}.out_txt`;
        const newFrom = newMode === 'full' ? fromTxt : fromStream;
        const swapIn = (to: string): string => {
          if (to.endsWith('.in_stream')) return `${to.slice(0, -'.in_stream'.length)}.in_txt`;
          if (to.endsWith('.in_txt')) return `${to.slice(0, -'.in_txt'.length)}.in_stream`;
          return to;
        };
        updated = {
          ...updated,
          edges: updated.edges.map((e) => {
            if (e.from === fromStream || e.from === fromTxt) {
              const to = swapIn(e.to);
              return newFrom === e.from && to === e.to ? e : { ...e, from: newFrom, to };
            }
            return e;
          }),
        };
      }
      setLiveFlow(updated);
      if (runner.running) startWithContext(updated, currentFlow);
      return;
    }
    if (target?.type === 'out.speech' && param === 'model') {
      const modelStr = String(value);
      const next: Flow = {
        ...liveFlow,
        nodes: liveFlow.nodes.map((n) => {
          if (n.id !== nodeId) return n;
          const nextParams: Record<string, unknown> = {
            ...n.params,
            model: modelStr,
          };
          const curTtsUrl = String(n.params.ttsUrl ?? '').trim();
          if (!curTtsUrl || curTtsUrl === 'http://127.0.0.1:8091' || curTtsUrl === 'http://127.0.0.1:8092') {
            nextParams.ttsUrl = isOmniModel(modelStr) ? 'http://127.0.0.1:8092' : 'http://127.0.0.1:8091';
          }
          return { ...n, params: nextParams };
        }),
      };
      setLiveFlow(next);
      if (runner.running) startWithContext(next, currentFlow);
      return;
    }
    if (
      (target?.type === 'human.approve' && param === 'mode') ||
      (target?.type === 'agent.tools' && param === 'approvalPolicy')
    ) {
      const level = value === 'ask_all' || value === 'approve_all' ? value : 'non_readonly';
      const policy = level === 'ask_all' ? 'always' : level === 'approve_all' ? 'never' : 'non_readonly';
      const next: Flow = {
        ...liveFlow,
        approvalLevel: level,
        nodes: liveFlow.nodes.map((n) => {
          if (n.type === 'human.approve') return { ...n, params: { ...n.params, mode: level } };
          if (n.type === 'agent.tools') return { ...n, params: { ...n.params, approvalPolicy: policy } };
          return n;
        }),
      };
      setLiveFlow(next);
      if (runner.running) startWithContext(next);
      return;
    }
    const sourceNode = liveFlow.nodes.find((n) => n.id === nodeId);
    const syncSinkLang =
      sourceNode &&
      (sourceNode.type === 'asr.realtime.translate' || sourceNode.type === 'translate.llm' || sourceNode.type === 'llm.omlx') &&
      param === 'targetLanguage' &&
      typeof value === 'string' &&
      value.trim() !== '' &&
      value.trim() !== '-' &&
      value.trim() !== '—'
        ? value.trim()
        : null;
    const next: Flow = {
      ...liveFlow,
      nodes: liveFlow.nodes.map((n) => {
        if (n.id !== nodeId) {
          return n;
        }
        // Dropdown do Carbon devolve id string; params numéricos (maxResults/topK/maxPages)
        // precisam virar number senão o validateFlow do motor rejeita o run.
        const prev = n.params[param];
        let coerced =
          typeof value === 'string' &&
          value !== '' &&
          (prev === undefined || typeof prev === 'number') &&
          Number.isFinite(Number(value))
            ? Number(value)
            : value;
        // Stage "Exec/SSH" grava o modo como string: 'ativo' = execução real → dryRun:false.
        if (n.type === 'exec.command' && param === 'dryRun' && typeof coerced === 'string') {
          coerced = coerced === 'ativo' ? false : coerced === 'dry-run' ? true : coerced;
        }
        const nextParams: Record<string, unknown> = { ...n.params, [param]: coerced };
        if (n.type === 'decision.llm' && param === 'model') {
          nextParams.mode = isDecisionModel(String(value)) ? 'systemone' : 'chat';
        }
        if (n.type === 'asr.realtime.translate' && param === 'targetLanguage') {
          delete nextParams.instruction;
        }
        // Trocar o modelo do Speech Translation muda o executor: Omni = :8092 (mlx-vlm),
        // LFM3-Audio = :8091 (mlx-audio). Só mexe em URL padrão; endpoint customizado fica.
        // url === undefined (não consta no JSON) é tratado como default :8091.
        if (n.type === 'asr.realtime.translate' && param === 'model' && typeof value === 'string' &&
            (nextParams.url === undefined || nextParams.url === 'http://127.0.0.1:8091' || nextParams.url === 'http://127.0.0.1:8092')) {
          nextParams.url = isOmniModel(value) ? 'http://127.0.0.1:8092' : 'http://127.0.0.1:8091';
        }
        if (n.type === 'llm.omlx' && param === 'targetLanguage') {
          delete nextParams.template;
        }
        return { ...n, params: nextParams };
      }),
    };
    setLiveFlow(next);
    if (runner.running) startWithContext(next);
  };
  const onRegenerate = () => { if (liveFlow && runner.running) startWithContext(liveFlow); };
  const onExit = () => { handleStop(); };
  const onReset = async () => {
    runner.reset();
    await Promise.allSettled([clearLogs(), resetHistory('*')]);
    setResetSignal((n) => n + 1);
    setToast('Reset concluído — tela e logs limpos');
  };
  const onSwitchLiveFlow = async (name: string) => {
    try {
      const f = await fetchFlow(name);
      const m = modeFromFlow(f);
      const outM = outputModeFromFlow(f);
      if (m !== 'chat') lastVoiceModeRef.current = m;
      setInputMode(m);
      setOutputMode(outM);
      const updated = applyOutputMode(applyInputMode(f, m), outM);
      setCurrentFlow(name);
      setLiveFlow(updated);
      fetchModels().then(syncModels).catch(() => {});
      if (runner.running) startWithContext(updated, name);
    } catch { setToast('Falha ao carregar o flow'); }
  };

  const onOpenWorkflowAgent = async () => {
    try {
      const f = await fetchFlow('agente-workflows');
      runner.stop();
      const m = modeFromFlow(f);
      const outM = outputModeFromFlow(f);
      if (m !== 'chat') lastVoiceModeRef.current = m;
      setInputMode(m);
      setOutputMode(outM);
      setCurrentFlow('agente-workflows');
      setLiveFlow(applyOutputMode(applyInputMode(f, m), outM));
      setView('live');
      fetchApps().then(setApps).catch(() => {});
      fetchMics().then(setMics).catch(() => {});
      fetchModels().then(setModels).catch(() => {});
    } catch {
      setToast('Falha ao abrir o Agente de Workflows');
    }
  };

  const onUploadDoc = async (file: File, tags?: string[]) => {
    try {
      const isPdf = file.name.toLowerCase().endsWith('.pdf');
      const payload = isPdf
        ? { pdfB64: await fileToBase64(file), tags }
        : { text: await file.text(), tags };
      setToast(`Indexando ${file.name}…`);
      await uploadDoc(file.name, payload);
      const docs = await fetchContext();
      setContextDocs(docs);
      setToast(`${file.name} indexado`);
    } catch (e) {
      setToast(`Falha: ${(e as Error).message}`);
    }
  };
  const onRemoveDoc = async (name: string) => {
    await removeDoc(name);
    setContextDocs(await fetchContext());
  };

  const currentDesc = flows.find((f) => f.name === currentFlow)?.description ?? '';

  return (
    <Theme theme={theme}>
      <div className="app" data-carbon-theme={theme}>
        {view === 'builder' && (
          <TopBar
            view={view}
            canGoLive={Boolean(catalog && currentFlow && readyFlow === currentFlow)}
            latencyMs={runner.latency} running={runner.running}
            theme={theme} onToggleTheme={toggleTheme}
            flows={flows} currentFlow={currentFlow}
            description={currentDesc}
            models={models}
            onRefreshModels={() => fetchModels().then(syncModels).catch(() => {})}
            editOpen={editFlowOpen}
            onOpenEdit={() => setEditFlowOpen(true)}
            onCloseEdit={() => setEditFlowOpen(false)}
            onSelectFlow={setCurrentFlow} onSave={onSave}
            onRename={onRename} onNewFlow={onNewFlow}
            onDuplicateFlow={() => void onDuplicateFlow()}
            onDeleteFlow={() => void onDeleteFlow()}
            onTest={onTest} onGoLive={onGoLive}
            onGoBuilder={() => setView('builder')} onStop={handleStop}
            onOpenWorkflowAgent={() => void onOpenWorkflowAgent()}
          />
        )}
        <div className="app-body">
          {catalog && (
            <ReactFlowProvider>
              <div className={view === 'builder' ? 'view' : 'view view--hidden'}>
                <BuilderView
                  catalog={catalog} currentFlow={currentFlow} description={currentDesc}
                  runner={runner}
                  registerActions={registerActions} onFlowLoaded={handleFlowLoaded} onSaved={refreshFlows}
                  onEditFlow={() => setEditFlowOpen(true)}
                  models={models} apps={apps} mics={mics}
                  onRefreshApps={() => { fetchApps().then(setApps).catch(() => {}); fetchMics().then(setMics).catch(() => {}); }}
                  onServiceStatus={handleServiceStatus}
                />
              </div>
            </ReactFlowProvider>
          )}
          {view === 'live' && liveFlow && (
            <LiveView
              runner={runner} flow={liveFlow} scenarioName={scenarioLabel(currentFlow)}
              theme={theme} onToggleTheme={toggleTheme}
              inputMode={inputMode} outputMode={outputMode}
              inputResetTick={inputResetTick}
              onToggleMicMute={onToggleInputMode}
              models={models} apps={apps} mics={mics}
              contextDocs={contextDocs} onUploadDoc={onUploadDoc} onRemoveDoc={onRemoveDoc}
              onStart={handleStart}
              onStop={handleStop}
              flows={flows} currentFlow={currentFlow} onSwitchFlow={onSwitchLiveFlow}
              onUpdateStage={onUpdateStage} onRegenerate={onRegenerate}
              onServiceStatus={handleServiceStatus}
              onNotify={(msg) => setToast(msg)}
              onGoBuilder={() => setView('builder')}
              onExit={onExit}
              onReset={() => void onReset()}
              resetSignal={resetSignal}
            />
          )}
        </div>
        {toast && (
          <ToastNotification
            kind="success" title={toast} subtitle="" caption=""
            className="app-toast" timeout={3000} onClose={() => setToast(null)}
          />
        )}
      </div>
    </Theme>
  );
}
