# Análise — KazKozDev/live-translation (2026-11-30)

Fonte: clone raso de https://github.com/KazKozDev/live-translation (MIT, 49★, último push 2026-10-04).
Arquivos lidos: `README.md`, `live_translate_overlay.py` (4164 linhas), `live_translation/text_pipeline.py`, `live_translation/translators.py`, `live_translation/sessions.py`.

## O que eles fazem

Pipeline: BlackHole (system audio) → sounddevice PortAudio (blocos de 0,2 s, sr do device, resample p/ 16 kHz mono) → fila de áudio (120 blocos, drop-oldest keep-latest sob carga) → **chunker com VAD**: janela MAX 6 s, emite antes se pausa ≥ 350 ms após min 1,2 s; Silero VAD corta no fim da fala e diz se há fala (RMS < 0,006 = silêncio, não manda pro Whisper); overlap de 0,75 s só quando o corte foi no meio da fala → **mlx-whisper turbo** (`condition_on_previous_text=False`, `initial_prompt` = últimos ~240 chars do texto já commitado SE tiver pontuação, `temperature=(0.0, 0.2)`, `no_speech_threshold=0.6`, `compression_ratio_threshold=2.4`, `logprob_threshold=-1.0`, `word_timestamps=True`) → dedup de overlap **por timestamp** (`dedup_words_by_time`: descarta palavras cujo midpoint já foi coberto) + merge textual com casamento de radical (`_same_token`) → filtro de alucinação (regex "thanks for watching"/"subtitles by" + detector de loop de n-gramas repetidos) → buffer de frases (`take_confirmed_blocks_for_translation`: segura a frase mais recente, flush em pausa ≥ 1000 ms, flush forçado se buffer passa de max_chars) → **Ollama Gemma4** com system prompt de baixa latência + **histórico de pares (src,tgt) como turns de chat** (bounded por nº de pares e chars) + `max_tokens` proporcional ao texto fonte + streaming de deltas → overlay. Modo `--streaming` opcional: re-transcreve buffer deslizante a cada 1,5 s e commita o **prefixo comum entre duas passagens consecutivas** (`HypothesisBuffer`). Sessões salvas em disco (sessions.py).

## O que vale para o Falador (comparado com o nosso medido)

| Idéia deles | Estado no Falador | Veredito |
|---|---|---|
| Captura PortAudio/BlackHole | temos `backend:'sounddevice'`; SCK per-app (ADR-005) é MELHOR p/ call (sem eco) | manter SCK; sounddevice já existe |
| VAD + corte em pausa (pause 350 ms, endpoint 1000 ms) | `asr.realtime` server_vad Silero no :8090; manual: commitEveryMs 900 / silence 800 ms | igual; nossos defaults são comparáveis |
| Chunk max 6 s com overlap 0,75 s só em corte no meio da fala | nosso omni/translate por janela `flushSec` (6 s) sem overlap → risco de duplicar/perder na emenda | **adotar overlap + dedup** (ver abaixo) |
| Dedup por word-timestamps (`dedup_words_by_time`) | não temos; LFM3 sidecar devolve só texto | inviável no :8091/:8092 (sem timestamps) — NÃO VERIFICADO se dá pra ligar |
| Merge textual com radical (`merge_overlap_text` + `_same_token`) | não temos | **portável 1:1** (texto puro, testável) p/ o nó `asr.realtime.translate` |
| Filtro de alucinação (regex + loop de n-gramas) | temos gate RMS/pico nos sidecars (mata "Nada." em silêncio); não temos detector de loop | **portar o detector de loop** — texto puro, barato |
| `initial_prompt` = últimos 240 chars punctuated, `condition_on_previous_text=False` | WS :8090 não aceita prompt (só temperature/delay) | NÃO VERIFICADO se o contrato do mlx-audio aceita; p/ LLM dá pra usar |
| Histórico de pares (src→tgt) como turns no tradutor | `translate.llm.omlx` NÃO tem history (só system SFT + maxTokens); `llm.omlx` tem historyMax | **gap real**: adicionar `historyMax`/`historyChars` ao `translate.llm.omlx` |
| Buffer de frases antes de traduzir (segura última frase, flush em pausa/max_chars) | traduzimos cada `final` do ASR na hora | **opção nova** `sentenceBuffer` no translate.llm.omlx (custo: latência; ganho: frases completas) |
| Whisper turbo via mlx-whisper | `mlx-whisper` NÃO está no `.venv` (só torch/torchaudio) | precisa de install (sua aprovação) + medición; alternativa p/ Nemotron com word-timestamps + initial_prompt |
| Modo streaming 2-pass (prefixo comum) | tentamos com SeamlessStreaming e apagamos (RTF≈2 em CPU) | com Whisper turbo em MLX o custo é outro — candidato p/ medir, NÃO VERIFICADO |
| Backpressure drop-oldest keep-latest + indicador "lag: N chunks" | trocamos p/ `block` porque buracos no áudio viraram lixo no modelo; temos contadores dropped/expired | **meio-termo**: `block` com `blockTimeoutMs` baixo (3–5 s) — se travar, cai fora em vez de travar o run; o lag aparece nas métricas |
| Sessões salvas/export | já temos (export .md pós-sessão, ADR-006/012) | OK |

## Propostas.ranked (nenhuma implementada — precisa de aprovação)

1. **Dedup de emenda por texto** (`merge_overlap_text` + `_same_token` portados p/ `asr.realtime.translate` com overlap ~0,75 s no flush) — elimina duplicação na janela do omni, que hoje pode repetir palavras na costura. Texto puro, testável em Node.
2. **Histórico de tradução** no `translate.llm.omlx` (`historyMax` pares src→tgt como turns, igual `llm.omlx`) — consistência de termos/nomes na call; o prompt deles ("preserve names, numbers, technical terms…") pode virar opção de system.
3. **Detector de loop de n-gramas** (portar `_strip_repeated_hallucination_loop`) no caminho de saída do ASR/tradução — protege contra repetições do modelo em áudio ruim.
4. **blockTimeoutMs 3–5 s** nas arestas de áudio (em vez de 30 s) — mantém o `block` que zerou os drops, mas degrada para drop-oldest sob carga real em vez de travar.
5. **Buffer de frases opcional** no translate (`sentenceBuffer: off|endpoint|maxChars`) — traduzir frases completas; medir latência antes de ligar por padrão.
6. **Avaliar mlx-whisper turbo** como nó `asr.whisper` novo (sidecar próprio): daria word-timestamps + initial_prompt + modo 2-pass; requer `pip install mlx-whisper` + download do modelo —测量 de RTF/qualidade nesta máquina é OBRIGATÓRIA antes de trocar o Nemotron (RTF 0,05 medido). NÃO VERIFICADO.

## O que NÃO copiar

- BlackHole + Multi-Output como captura padrão — ADR-005: SCK por app é superior p/ conferência (sem eco do nosso próprio TTS).
- `condition_on_previous_text=True` — eles desligam de propósito (hallucination runaway); nós já usamos `enable_thinking:false` e prompt SFT fixo.
- Overlay PyObjC — nossa UI é web (ADR-003); só a ideia de fonte/bilíngue lado a lado já temos na conversa.
