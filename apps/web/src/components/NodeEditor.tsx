// Editor INLINE de nó — abre ancorado no próprio nó clicado.
// Abas Configuração / Regras / Logs. Campos reais de cada nó (PARAM_HELP):
// dropdown / slider / toggle / textarea / json / model (ComboBox filtrado por capacidade).
import { useEffect, useState } from 'react';
import {
  ComboBox, Dropdown, Slider, Toggle, TextArea, TextInput,
  Tabs, TabList, Tab, TabPanels, TabPanel, IconButton, Button,
} from '@carbon/react';
import { Close, Renew } from '@carbon/icons-react';
import { PARAM_HELP, type ParamDoc } from '../data';
import { isTextModel, isAsrModel, isVoiceOutputModel, isDecisionModel, isTranslationModel, voiceOptionsForModel, sidecarLanguageItems } from '../live-utils';
import type { FaladorNodeData } from '../flow-utils';
import type { NodeMetrics, RunnerEvent } from '../api';
import { fetchSidecarVoices } from '../api';

interface Props {
  nodeId: string;
  data: FaladorNodeData;
  onChange: (params: Record<string, unknown>) => void;
  onClose: () => void;
  metrics?: NodeMetrics;
  events: RunnerEvent[];
  models: { omlx: string[]; cache: string[]; details?: { id: string; model_type: string }[]; translation?: string[] };
  apps: string[];
  mics: { id: number; name: string }[];
  onRefreshApps: () => void;
}

/** Lista de modelos filtrada pela capacidade do nó (usando model_type de /v1/models do omlx). */
function modelsForNode(nodeType: string, models: { omlx: string[]; cache: string[]; details?: { id: string; model_type: string }[]; translation?: string[] }, params?: Record<string, unknown>): string[] {
  const typeById = new Map<string, string>((models.details ?? []).map((d) => [d.id, d.model_type]));
  const mType = (id: string) => typeById.get(id);
  const all = [...models.omlx, ...models.cache.filter((m) => !models.omlx.includes(m))];
  if (nodeType === 'asr.transcript') {
    if (String(params?.mode ?? 'stream') === 'full') return all.filter((m) => isAsrModel(m, mType(m)));
    // Stream: SÓ os modelos que o mlx-audio 0.6.6 tem com StreamingSession (create_streaming_session).
    // Qualquer outro WS /v1/realtime responde "does not support streaming" — ver L26 do AGENTS.
    const streamers = all.filter((m) => /nemotron.*asr|voxtral.*realtime/i.test(m));
    return streamers.length > 0 ? streamers : ['nemotron-3.5-asr-streaming-0.6b', 'Voxtral-Mini-4B-Realtime-2602-4bit'];
  }
  if (nodeType === 'tts.sts' || nodeType === 'out.speech') {
    const voiceModels = all.filter((m) => isVoiceOutputModel(m, mType(m)));
    return voiceModels.length > 0 ? voiceModels : ['LiquidAI--LFM3-Audio-2B-MLX-8bit', 'LFM3-Omni-2B-MLX-8bit'];
  }
  if (nodeType === 'decision.llm') return [...models.omlx.filter((m) => isDecisionModel(m, mType(m))), ...models.omlx.filter((m) => isTextModel(m, mType(m)))];
  if (nodeType === 'turn.detector') return models.omlx.filter((m) => isDecisionModel(m, mType(m)));
  if (nodeType === 'translate.llm') {
    return all.filter((m) => isTranslationModel(m, models.translation));
  }
  if (nodeType === 'llm.omlx' || nodeType === 'agent.tools' || nodeType === 'goal.validator') {
    return models.omlx.filter((m) => isTextModel(m, mType(m)));
  }
  return all;
}

function modelsForParam(
  nodeType: string,
  paramName: string,
  models: { omlx: string[]; cache: string[]; details?: { id: string; model_type: string }[]; translation?: string[] },
  params?: Record<string, unknown>,
): string[] {
  if (nodeType === 'full.translate.omlx') {
    const typeById = new Map<string, string>((models.details ?? []).map((d) => [d.id, d.model_type]));
    const mType = (id: string) => typeById.get(id);
    if (paramName === 'sttModel') {
      return models.omlx.filter((m) => mType(m) === 'audio_stt' || isAsrModel(m, mType(m)));
    }
    if (paramName === 'translateModel') {
      return models.omlx.filter((m) => isTextModel(m, mType(m)) || isTranslationModel(m, models.translation));
    }
    if (paramName === 'ttsModel') {
      return ['—', ...models.omlx.filter((m) => mType(m) === 'audio_tts' || isVoiceOutputModel(m, mType(m)))];
    }
  }
  return modelsForNode(nodeType, models, params);
}

export function NodeEditor({ nodeId, data, onChange, onClose, metrics, events, models, apps, mics, onRefreshApps }: Props) {
  const docs = PARAM_HELP[data.type] ?? {};
  const p = data.params;
  // TODOS os params do catálogo, não só os do JSON salvo — senão params com default
  // (sampleRateHz, timeoutMs, maxTextChars, player, playbackRate, maxQueue, outputFile)
  // somem do editor e a URL aparece sem label.
  const allNames = Object.keys(docs);
  const paramNames = Array.from(new Set([...allNames, ...data.paramNames]));
  // Mantém o mínimo possível de opções na tela (demais parâmetros seguem os defaults/config do nó).
  const visibleNames = (() => {
    if (data.type === 'full.translate.omlx') return paramNames;
    if (data.type === 'capture' && String(p.backend ?? 'chat') === 'chat') return paramNames.filter((n) => n !== 'input');
    if (data.type === 'asr.transcript') return ['mode', 'model', ...(String(p.mode ?? 'stream') === 'full' ? ['flushSec'] : [])].filter((n) => paramNames.includes(n));
    if (data.type === 'translate.llm') return ['model', 'sourceLanguage', 'targetLanguage'].filter((n) => paramNames.includes(n));
    if (data.type === 'out.speech') return ['model', 'voice', 'playbackRate'].filter((n) => paramNames.includes(n));
    return paramNames;
  })();
  const set = (name: string, value: unknown) => onChange({ ...p, [name]: value });
  const nodeEvents = events.filter((e) => (e as { nodeId?: string }).nodeId === nodeId).slice(-12);
  const [omlxVoices, setOmlxVoices] = useState<{ val: string; label: string }[]>([]);
  const ftoTtsModel = data.type === 'full.translate.omlx' ? String(p.ttsModel ?? '').trim() : '';
  // Sidecar de voz (:8091/:8092): os speakers REAIS do modelo vêm de GET /voices.
  const [sidecarVoices, setSidecarVoices] = useState<string[]>([]);
  const [sidecarLanguages, setSidecarLanguages] = useState<string[]>([]);
  const sidecarUrlParam = data.type === 'out.speech' ? 'ttsUrl' : data.type === 'tts.sts' ? 'url' : null;
  const sidecarUrl = sidecarUrlParam ? String(p[sidecarUrlParam] ?? '').trim() : '';

  useEffect(() => {
    if (!sidecarUrlParam || !sidecarUrl) {
      setSidecarVoices([]);
      return;
    }
    const ctl = new AbortController();
    fetchSidecarVoices(sidecarUrl)
      .then(({ voices, languages }) => {
        if (ctl.signal.aborted) return;
        setSidecarVoices(voices);
        setSidecarLanguages(languages);
      })
      .catch(() => {
        if (ctl.signal.aborted) return;
        setSidecarVoices([]);
        setSidecarLanguages([]);
      });
    return () => ctl.abort();
  }, [sidecarUrlParam, sidecarUrl]);

  useEffect(() => {
    if (data.type !== 'full.translate.omlx' || !ftoTtsModel || ftoTtsModel === '-' || ftoTtsModel === '—') {
      setOmlxVoices([]);
      return;
    }
    const ctl = new AbortController();
    fetch(`/api/omlx/voices?model=${encodeURIComponent(ftoTtsModel)}`, { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { voices?: unknown[] } | null) => {
        if (!j || !Array.isArray(j.voices)) { setOmlxVoices([]); return; }
        const opts = j.voices
          .map((v) => {
            if (typeof v === 'string') return { val: v, label: v };
            if (v && typeof v === 'object') {
              const obj = v as { id?: string; name?: string; label?: string };
              const val = String(obj.id ?? obj.name ?? '');
              const label = String(obj.label ?? obj.name ?? obj.id ?? val);
              return val ? { val, label } : null;
            }
            return null;
          })
          .filter((x): x is { val: string; label: string } => Boolean(x && x.val));
        setOmlxVoices(opts);
      })
      .catch(() => { if (!ctl.signal.aborted) setOmlxVoices([]); });
    return () => ctl.abort();
  }, [data.type, ftoTtsModel]);

  return (
    <div className="node-editor" role="dialog" aria-label={`Propriedades de ${data.type}`}>
      <div className="node-editor-head">
        <span className="node-editor-title">Propriedades: <strong>{data.type}</strong></span>
        <IconButton kind="ghost" size="sm" label="Fechar editor" onClick={onClose}>
          <Close size={16} />
        </IconButton>
      </div>
      <Tabs>
        <TabList aria-label="Seções do nó" size="sm">
          <Tab>Configuração</Tab>
          <Tab>Regras</Tab>
          <Tab>Logs</Tab>
        </TabList>
        <TabPanels>
          <TabPanel>
            <div className="node-editor-fields">
              {paramNames.length === 0 && (
                <p className="node-editor-empty">Este nó não tem parâmetros ajustáveis.</p>
              )}
              {visibleNames.map((name) => (
                <ParamField
                  key={name}
                  nodeType={data.type}
                  name={name}
                  doc={docs[name]}
                  value={p[name]}
                  onChange={(v) => set(name, v)}
                  nodeModels={docs[name]?.control === 'model' ? modelsForParam(data.type, name, models, p) : []}
                  omlxVoices={data.type === 'full.translate.omlx' && name === 'voice' ? omlxVoices : undefined}
                  sidecarVoices={sidecarUrlParam && name === 'voice' ? sidecarVoices : undefined}
                  sidecarLanguages={sidecarUrlParam ? sidecarLanguages : undefined}
                  apps={name === 'input' && data.type.startsWith('capture.') ? apps : []}
                  mics={name === 'input' ? mics : []}
                  backendParam={String(p.backend ?? 'chat')}
                  modelParam={String(p.model ?? '')}
                  onRefreshApps={onRefreshApps}
                />
              ))}
            </div>
          </TabPanel>
          <TabPanel>
            <div className="node-editor-fields">
              <p className="node-editor-empty">
                Portas: entra {data.inputs.map((i) => `${i.name}(${i.type})`).join(', ') || '—'} · sai{' '}
                {data.outputs.map((o) => `${o.name}(${o.type})`).join(', ') || '—'}.
                As regras de fluxo (capacidade/overflow) ficam nas conexões.
              </p>
            </div>
          </TabPanel>
          <TabPanel>
            <div className="node-editor-fields">
              {metrics && (
                <div className="node-editor-metrics">
                  ↓{metrics.in} ↑{metrics.out} · erros {metrics.errors}
                  {metrics.procMsP50 != null && <> · p50 {Math.round(metrics.procMsP50)}ms</>}
                  {Object.entries(metrics.timers).map(([k, t]) => (
                    <div key={k}>{k}: méd {Math.round(t.avgMs)}ms · n={t.count}</div>
                  ))}
                </div>
              )}
              {nodeEvents.length === 0 && <p className="node-editor-empty">Sem eventos deste nó ainda (rode o fluxo).</p>}
              {nodeEvents.map((e, i) => (
                <div key={i} className="node-editor-log">{String((e as { message?: string }).message ?? e.type)}</div>
              ))}
            </div>
          </TabPanel>
        </TabPanels>
      </Tabs>
    </div>
  );
}

function ParamField({
  nodeType, name, doc, value, onChange, nodeModels, omlxVoices, sidecarVoices, sidecarLanguages, apps, mics, backendParam, modelParam, onRefreshApps,
}: {
  nodeType: string;
  name: string;
  doc?: ParamDoc;
  value: unknown;
  onChange: (v: unknown) => void;
  nodeModels: string[];
  omlxVoices?: { val: string; label: string }[];
  sidecarVoices?: string[];
  sidecarLanguages?: string[];
  apps: string[];
  mics: { id: number; name: string }[];
  backendParam: string;
  modelParam: string;
  onRefreshApps: () => void;
}) {
  const helper = doc ? `${doc.help}${doc.def ? ` · default: ${doc.def}` : ''}` : undefined;
  const control = doc?.control ?? inferControl(name, value);
  const [jsonErr, setJsonErr] = useState<string | undefined>();

  // Campo de modelo: ComboBox com lista filtrada por capacidade do nó
  if (control === 'model') {
    const cur = value === undefined || value === null ? '' : String(value);
    const items = nodeModels.map((m) => ({ id: m, label: shortLabel(m) }));
    // garante que o valor atual aparece mesmo se não estiver na lista
    if (cur && !items.some((i) => i.id === cur)) {
      items.unshift({ id: cur, label: shortLabel(cur) });
    }
    return (
      <div className="pe-field">
        <ComboBox
          id={`pe-${name}`} titleText={name} size="sm"
          helperText={helper}
          placeholder={doc?.def ?? 'Escolha ou digite o modelo…'}
          items={items}
          itemToString={(it) => (it ? it.label : '')}
          selectedItem={items.find((i) => i.id === cur) ?? null}
          onChange={({ selectedItem }) => {
            if (selectedItem) onChange(selectedItem.id);
          }}
          onInputChange={(txt) => {
            // aceita digitação livre (paths longos do HF cache), mas ignora quando o ComboBox
            // apenas refletiu o label curto de um item selecionado
            if (txt && !items.some((i) => i.id === txt || i.label === txt)) onChange(txt);
          }}
        />
        {nodeModels.length === 0 && (
          <p className="pe-warn">Nenhum modelo encontrado para este tipo de nó. Verifique se o omlx está rodando.</p>
        )}
      </div>
    );
  }

  // Origem da captura (capture.input): a lista depende do backend.
  // Apps → "Todas" + aplicativos que tocam som · Mic → "Padrão do sistema" + entradas.
  if (control === 'source' && nodeType === 'capture') {
    if (backendParam === 'chat') return null; // nada a escolher no chat
    const isMic = backendParam === 'sounddevice';
    const cur = value === undefined || value === null ? '' : String(value);
    const items = isMic
      ? [{ id: '', label: 'Padrão do sistema' }, ...mics.map((m) => ({ id: m.name, label: m.name }))]
      : [{ id: '', label: 'Todas' }, ...apps.map((a) => ({ id: a, label: a }))];
    if (cur && !items.some((i) => i.id === cur)) items.push({ id: cur, label: cur });
    return (
      <div className="pe-field pe-field--app">
        <Dropdown
          id={`pe-${name}`} titleText={isMic ? 'Mic' : 'Apps'} size="sm"
          label={isMic ? 'Mic' : 'Apps'}
          helperText={helper}
          items={items}
          itemToString={(it) => (it ? it.label : '')}
          selectedItem={items.find((i) => i.id === cur) ?? items[0]}
          onChange={({ selectedItem }) => { if (selectedItem) onChange(selectedItem.id); }}
        />
        <Button
          kind="ghost" size="sm" hasIconOnly renderIcon={Renew}
          iconDescription={isMic ? 'Recarregar entradas de áudio' : 'Recarregar aplicativos'}
          tooltipPosition="bottom"
          onClick={onRefreshApps}
        />
        {items.length <= 1 && (
          <p className="pe-warn">
            {isMic ? 'Nenhuma entrada de áudio encontrada.' : 'Nenhum app emitindo áudio agora. Abra o app e clique ↺.'}
          </p>
        )}
      </div>
    );
  }

  if (control === 'dropdown' && doc?.options) {
    const isSidecarLang =
      (nodeType === 'out.speech' && name === 'targetLanguage') || (nodeType === 'tts.sts' && name === 'language');
    const langOpts = isSidecarLang && sidecarLanguages && sidecarLanguages.length > 0
      ? sidecarLanguageItems(sidecarLanguages).map((l) => ({ val: l.id, label: l.label }))
      : null;
    const baseOpts =
      name === 'voice' && nodeType === 'full.translate.omlx'
        ? (omlxVoices && omlxVoices.length > 0 ? omlxVoices : [{ val: 'female', label: 'female' }, { val: 'male', label: 'male' }])
        : name === 'voice' && (nodeType === 'out.speech' || nodeType === 'tts.sts')
          ? (sidecarVoices && sidecarVoices.length > 0
              ? sidecarVoices.map((v) => ({ val: v, label: v }))
              : voiceOptionsForModel(modelParam).map((o) => ({ val: o.id, label: o.label })))
          : (langOpts ?? doc.options);
    const cur = value === undefined ? baseOpts[0].val : String(value);
    const opts = cur && !baseOpts.some((o) => o.val === cur)
      ? [{ val: cur, label: cur }, ...baseOpts]
      : baseOpts;
    return (
      <div className="pe-field">
        <Dropdown
          id={`pe-${name}`} size="sm" titleText={name} label={name}
          helperText={helper} items={opts}
          itemToString={(it) => (it ? it.label : '')}
          selectedItem={opts.find((o) => o.val === cur) ?? opts[0]}
          onChange={({ selectedItem }) => selectedItem && onChange(selectedItem.val)}
        />
      </div>
    );
  }
  if (control === 'slider' && doc) {
    const num = value === undefined ? Number(doc.def ?? doc.min ?? 0) : Number(value);
    return (
      <div className="pe-field">
        <Slider
          labelText={`${name}${doc.unit ? ` (${doc.unit})` : ''}`}
          min={doc.min ?? 0} max={doc.max ?? 100} step={doc.step ?? 1}
          value={Number.isFinite(num) ? num : (doc.min ?? 0)}
          hideTextInput
          onChange={({ value: v }) => onChange(v)}
        />
        {helper && <div className="pe-help">{helper}</div>}
      </div>
    );
  }
  if (control === 'toggle') {
    const on = value === undefined ? doc?.def === 'true' : value === true || value === 'true';
    return (
      <div className="pe-field pe-field--toggle">
        <Toggle
          id={`pe-${name}`} size="sm" labelText={name} labelA="OFF" labelB="ON"
          toggled={on} onToggle={(v) => onChange(v)}
        />
        {helper && <div className="pe-help">{helper}</div>}
      </div>
    );
  }
  if (control === 'textarea') {
    return (
      <div className="pe-field">
        <TextArea
          id={`pe-${name}`} labelText={name} rows={3}
          placeholder={doc?.def} helperText={helper}
          value={value === undefined || value === null ? '' : String(value)}
          onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
        />
      </div>
    );
  }
  if (control === 'json') {
    const raw = value === undefined || value === null ? '' : JSON.stringify(value, null, 2);
    return (
      <div className="pe-field">
        <TextArea
          id={`pe-${name}`} labelText={`${name} (JSON)`} rows={3}
          placeholder={doc?.def} helperText={helper}
          invalid={!!jsonErr} invalidText={jsonErr}
          defaultValue={raw}
          onChange={(e) => {
            const t = e.target.value;
            if (t.trim() === '') { setJsonErr(undefined); onChange(undefined); return; }
            try { onChange(JSON.parse(t)); setJsonErr(undefined); }
            catch { setJsonErr('JSON inválido (não aplicado até corrigir)'); }
          }}
        />
      </div>
    );
  }
  // text / scalar
  return (
    <div className="pe-field">
      <TextInput
        id={`pe-${name}`} labelText={name} size="sm"
        placeholder={doc?.def} helperText={helper}
        value={value === undefined || value === null ? '' : String(value)}
        onChange={(e) => {
          const raw = e.target.value;
          onChange(raw === '' ? undefined : parseScalar(raw));
        }}
      />
    </div>
  );
}

function shortLabel(id: string): string {
  if (!id) return '—';
  const m = id.match(/models--([^/]+)/);
  if (m) return m[1].replace(/--/g, '/');
  return id.split('/').pop()?.replace(/--/g, '/') ?? id;
}

function inferControl(name: string, value: unknown): ParamDoc['control'] {
  if (typeof value === 'boolean') return 'toggle';
  if (['system', 'instructions', 'instruction', 'prompt'].includes(name)) return 'textarea';
  if (['template', 'options', 'criteria', 'allowedPrefixes', 'allowedHosts', 'contextTags'].includes(name)) return 'json';
  return 'text';
}
function parseScalar(raw: string): unknown {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw !== '' && !Number.isNaN(Number(raw))) return Number(raw);
  return raw;
}
