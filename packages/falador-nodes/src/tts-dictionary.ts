// DICIONÁRIO TTS — argumentos e valores aceitos por cada família de modelo.
// Fonte da verdade: model card do Qwen3-TTS (tabela de speakers/idiomas) e
// contrato Kokoro (lang_code + vozes). Regra: nenhum argumento de voz sai daqui
// sem ser um valor REAL do modelo — 'male'/'female' nunca vão para o servidor.
// Usado pelo nó full.translate.omlx (runtime) e pela UI (dropdowns).

// Kokoro: 'male'/'female' viram voz do idioma (lang_code) — tabela do pipeline antigo.
const KOKORO_VOICE_BY_LANG: Record<string, { male: string; female: string }> = {
  pt: { male: 'pm_alex', female: 'pf_dora' },
  en: { male: 'am_adam', female: 'af_heart' },
  es: { male: 'em_alex', female: 'ef_dora' },
  fr: { male: 'ff_siwis', female: 'ff_siwis' },
  it: { male: 'im_nicola', female: 'if_sara' },
  ja: { male: 'jm_kumo', female: 'jf_alpha' },
  zh: { male: 'zm_yunjian', female: 'zf_xiaobei' },
  hi: { male: 'hm_omega', female: 'hf_alpha' },
};

export interface TtsSpeaker {
  /** Nome exigido pelo modelo (minúsculo, como em config spk_id). */
  id: string;
  label: string;
  gender: 'male' | 'female';
  /** Idioma nativo do timbre (model card Qwen3-TTS). */
  native: string;
}

export interface TtsFamily {
  name: string;
  match: RegExp;
  /** Speakers reais do modelo; vazio = aceita 'male'/'female' como descritor. */
  speakers: TtsSpeaker[];
  /** Idiomas aceitos pelo modelo (minúsculos, como em codec_language_id/spk_id). */
  languages: string[];
  /** Fallback por gênero quando o pedido vem genérico. */
  fallback: { male: string; female: string };
}

// ── Qwen3-TTS-12Hz-*-CustomVoice (model card Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice) ──
export const QWEN3_TTS_SPEAKERS: TtsSpeaker[] = [
  { id: 'vivian', label: 'Vivian (F, ZH)', gender: 'female', native: 'chinese' },
  { id: 'serena', label: 'Serena (F, ZH)', gender: 'female', native: 'chinese' },
  { id: 'uncle_fu', label: 'Uncle_Fu (M, ZH)', gender: 'male', native: 'chinese' },
  { id: 'dylan', label: 'Dylan (M, dialeto de Pequim)', gender: 'male', native: 'beijing_dialect' },
  { id: 'eric', label: 'Eric (M, dialeto de Sichuan)', gender: 'male', native: 'sichuan_dialect' },
  { id: 'ryan', label: 'Ryan (M, EN)', gender: 'male', native: 'english' },
  { id: 'aiden', label: 'Aiden (M, EN)', gender: 'male', native: 'english' },
  { id: 'ono_anna', label: 'Ono_Anna (F, JA)', gender: 'female', native: 'japanese' },
  { id: 'sohee', label: 'Sohee (F, KO)', gender: 'female', native: 'korean' },
];

export const QWEN3_TTS_LANGUAGES = [
  'chinese', 'english', 'german', 'italian', 'portuguese', 'spanish',
  'japanese', 'korean', 'french', 'russian', 'beijing_dialect', 'sichuan_dialect',
];

export const TTS_FAMILIES: TtsFamily[] = [
  {
    name: 'qwen3-tts',
    match: /qwen.*tts/i,
    speakers: QWEN3_TTS_SPEAKERS,
    languages: QWEN3_TTS_LANGUAGES,
    fallback: { male: 'ryan', female: 'serena' },
  },
  {
    name: 'kokoro',
    match: /kokoro/i,
    speakers: [],
    languages: [], // kokoro resolve idioma por lang_code de 1 letra (ver _kokoro_lang_code)
    fallback: { male: 'am_adam', female: 'af_heart' },
  },
];

/** Família do modelo (pelo id/caminho do snapshot). null = desconhecida. */
export function ttsFamilyOf(model: string): TtsFamily | null {
  const s = String(model ?? '');
  return TTS_FAMILIES.find((f) => f.match.test(s)) ?? null;
}

/** Idiomas que o modelo TTS fala, no formato que ele espera (minúsculos). */
export function ttsLanguagesOf(model: string): string[] {
  return ttsFamilyOf(model)?.languages ?? [];
}

/** Itens de dropdown de voz para a UI (id = valor real do modelo). */
export function voiceOptionsForTtsModel(model: string): { id: string; label: string }[] {
  const fam = ttsFamilyOf(model);
  if (!fam || fam.speakers.length === 0) {
    return [
      { id: 'female', label: 'Female' },
      { id: 'male', label: 'Male' },
    ];
  }
  return fam.speakers.map((s) => ({ id: s.id, label: s.label }));
}

/**
 * Voz REAL do modelo. Passa speaker explícito adiante; 'male'/'female'/vazio ou
 * qualquer valor que o modelo não aceita vira um speaker válido — preferindo um
 * NATIVO do idioma pedido, depois o fallback do gênero. Nunca devolve vazio.
 */
export function resolveTtsSpeaker(model: string, voice: string, language = ''): string {
  const fam = ttsFamilyOf(model);
  const v = String(voice ?? '').trim();
  const lang = String(language ?? '').trim().toLowerCase();
  if (fam?.name === 'kokoro') {
    const low = v.toLowerCase();
    if (low !== 'male' && low !== 'female') return v; // voz explícita do kokoro
    const iso = (language || 'English').toLowerCase().split(/[-_]/)[0];
    const ISO_ALIAS: Record<string, string> = { portuguese: 'pt', portugues: 'pt', pt: 'pt', english: 'en', en: 'en', spanish: 'es', es: 'es', french: 'fr', fr: 'fr', italian: 'it', it: 'it', japanese: 'ja', ja: 'ja', chinese: 'zh', zh: 'zh', mandarin: 'zh', hindi: 'hi', hi: 'hi' };
    const isoKey = ISO_ALIAS[iso] ?? iso;
    const table = KOKORO_VOICE_BY_LANG[isoKey] ?? KOKORO_VOICE_BY_LANG.en;
    return table[low];
  }
  if (!fam || fam.speakers.length === 0) return v; // desconhecido: segue o contrato antigo
  const exact = fam.speakers.find((s) => s.id === v.toLowerCase());
  if (exact) return exact.id;
  const want = v.toLowerCase();
  const byGender = fam.speakers.filter(
    (s) => (want === 'male' || want === 'female' ? s.gender === want : true),
  );
  const cand = byGender.length > 0 ? byGender : fam.speakers;
  // 1) nativo do idioma pedido  2) fallback do gênero  3) nativo de inglês (fonética
  // mais próxima de idiomas latinos)  4) primeiro da lista
  const native = cand.find((s) => s.native === lang);
  const fallback = cand.find((s) => s.id === fam.fallback[want === 'male' ? 'male' : 'female']);
  const latin = cand.find((s) => s.native === 'english');
  return native?.id ?? fallback?.id ?? latin?.id ?? cand[0]?.id ?? fam.fallback.female;
}