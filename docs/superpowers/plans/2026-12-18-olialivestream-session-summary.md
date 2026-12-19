# Olialivestream Session Summary Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Adicionar gravação opcional, transcrição pós-sessão com falantes/timestamps e resumo, sem degradar a tradução ao vivo atual.

**Architecture:** Manter o pipeline atual de Apple Speech + Apple Translation intacto. Adicionar um pipeline pós-sessão que lê o áudio salvo, gera transcript detalhado e produz resumo. A exibição de tradução ao vivo será separada do processamento da sessão.

**Tech Stack:** SwiftUI, Swift, AVFoundation, Speech, FoundationModels com fallback, Testing.

**Spec:** docs/superpowers/specs/2026-12-18-olialivestream-session-summary-design.md

## Global Constraints

- Manter a língua de origem manual, como atualmente.
- Preservar a tradução ao vivo atual com scroll e boa performance.
- A opção Somente Tradução ao Vivo altera somente a exibição e nunca para o processamento.
- Item 4 é um toggle de gravação/salvamento.
- Itens 5 e 6 só estão disponíveis após item 4 habilitado e novo transcript detalhado gerado.
- FoundationModels requer disponibilidade do dispositivo; prever fallback.
- Não adicionar dependências de diarização sem aprovação explícita.

## Review Focus

- Toggle desabilitado não deve criar arquivos nem liberar itens 5/6.
- Timestamps devem usar hora/minuto/segundo sem perder a ordem dos segmentos.
- Rótulos Pessoa 1/2/3 devem ser consistentes durante a sessão.
- FoundationModels indisponível deve produzir fallback legível, não crash.
- Redimensionar a caixa não deve quebrar o scroll nem a tradução ao vivo.

---

### Task 1: Criar target de testes

**Files:**
- Modify: Files/falador/olialivestream/LiveTranscribeTranslate.xcodeproj/project.pbxproj
- Create: Files/falador/olialivestream/LiveTranscribeTranslate.xcodeproj/xcshareddata/xcschemes/LiveTranscribeTranslate.xcscheme
- Create: Files/falador/olialivestream/Tests/LiveTranscribeTranslateTests/DisplayModeTests.swift

**Interfaces:**
- Usa product type com.apple.product-type.bundle.unit-test com Swift Testing; o template multiPlatform não é resolvível no Xcode 27.3 para macOS.
- O target deve ter host do app e dependência no app para permitir @testable import nas tasks seguintes.

- [x] **Step 1:** Criar o target LiveTranscribeTranslateTests e o scheme compartilhado no projeto do app.
- [x] **Step 2:** Configurar TEST_HOST e a dependência no app para permitir @testable import.
- [x] **Step 3:** Adicionar um teste smoke que apenas verifica se o target de testes compila e executa.
- [x] **Step 4:** Executar o scheme de testes no destino macOS e confirmar PASS.
- [x] **Step 5:** Commit da configuração de testes.

### Task 2: Modelo de exibição e personalização da tradução

**Files:**
- Modify: Files/falador/olialivestream/Sources/Models/Models.swift
- Modify: Files/falador/olialivestream/Sources/LiveTTViewModel.swift
- Create: Files/falador/olialivestream/Sources/Views/LiveTranslationPanel.swift
- Modify: Files/falador/olialivestream/Sources/ContentView.swift
- Modify: Files/falador/olialivestream/LiveTranscribeTranslate.xcodeproj/project.pbxproj
- Test: Files/falador/olialivestream/Tests/LiveTranscribeTranslateTests/LiveTranslationSettingsTests.swift

**Interfaces:**
- LiveTranslationSettings: exibição apenas tradução, tamanho da fonte, cor do texto, cor do fundo e transparência.
- LiveTranslationPanel: painel rolável e redimensionável.

- [x] **Step 1:** Escrever testes que devem falhar para toggle de exibição e valores de estilo.
- [x] **Step 2:** Executar os testes e confirmar FAIL.
- [x] **Step 3:** Implementar LiveTranslationSettings e LiveTranslationPanel.
- [x] **Step 4:** Conectar o painel em ContentView, preservando o modo completo quando a opção estiver desabilitada.
- [ ] **Step 5:** Executar testes e build; validar manualmente scroll, cores, fonte, transparência e redimensionamento. Testes e build passaram; validação visual manual está NÃO VERIFICADA.

### Task 3: Toggle de gravação e persistência da sessão

**Files:**
- Create: Files/falador/olialivestream/Sources/Services/SessionRecorder.swift
- Create: Files/falador/olialivestream/Sources/Models/SessionModels.swift
- Modify: Files/falador/olialivestream/Sources/Services/TranscriptionService.swift
- Modify: Files/falador/olialivestream/Sources/LiveTTViewModel.swift
- Modify: Files/falador/olialivestream/Sources/ContentView.swift
- Test: Files/falador/olialivestream/Tests/LiveTranscribeTranslateTests/SessionRecorderTests.swift

**Interfaces:**
- SessionRecorder.start(), stop(), saveAudio(), saveTranscript().
- SessionSettings.recordingEnabled: Bool.

- [x] **Step 1:** Escrever testes que devem falhar: desabilitado não cria arquivos; habilitado salva áudio e transcript.
- [x] **Step 2:** Executar e confirmar FAIL.
- [x] **Step 3:** Implementar gravação com AVAudioFile e persistência do transcript original.
- [ ] **Step 4:** Executar testes e validar gravação manual no macOS. Testes automatizados passaram; gravação manual está NÃO VERIFICADA.

### Task 4: Transcript pós-sessão com timestamps

**Files:**
- Create: Files/falador/olialivestream/Sources/Services/DetailedTranscriptService.swift
- Create: Files/falador/olialivestream/Sources/Models/TranscriptSegment.swift
- Test: Files/falador/olialivestream/Tests/LiveTranscribeTranslateTests/DetailedTranscriptTests.swift

**Interfaces:**
- DetailedTranscriptService.process(audioURL:transcript:) async throws -> [TranscriptSegment].
- TranscriptSegment: texto, falante provisório, timestamp e duração.

- [x] **Step 1:** Escrever testes que devem falhar para formatação de hora/minuto/segundo e ordem dos segmentos.
- [x] **Step 2:** Executar e confirmar FAIL.
- [x] **Step 3:** Implementar processamento pós-sessão usando a API indexada de Speech disponível, sem alterar o pipeline ao vivo.
- [ ] **Step 4:** Executar testes e validar com um áudio salvo. Testes fake passaram; o áudio sintético não validou qualidade e a validação com áudio salvo humano está NÃO VERIFICADA.

### Task 5: Spike e implementação de diarização

**Files:**
- Modify: Files/falador/olialivestream/LiveTranscribeTranslate.xcodeproj/project.pbxproj
- Create: Files/falador/olialivestream/Sources/Services/SpeakerDiarizationService.swift
- Test: Files/falador/olialivestream/Tests/LiveTranscribeTranslateTests/SpeakerDiarizationTests.swift

**Interfaces:**
- SpeakerDiarizationService.identify(segments: [TranscriptSegment], audioURL: URL) async throws -> [TranscriptSegment].
- SpeakerDiarizing.identifySpeakers(in segments: [TranscriptSegment], audioURL: URL) async throws -> [SpeakerTurn].
- O adaptador real usa o áudio salvo; os segmentos são usados para alinhar os turns pelo timestamp, preservando ordem e valores reais.

- [x] **Step 1:** Escrever testes com fake para Pessoa 1/2/3 e consistência dos rótulos.
- [x] **Step 2:** Executar e confirmar FAIL.
- [ ] **Step 3:** Fazer spike de diarização on-device e medir latência/qualidade. Smoke offline mecanico passou, mas áudio sintético não validou qualidade multi-falante.
- [ ] **Step 4:** Com a aprovação explícita já recebida, adicionar FluidAudio via Swift Package Manager, implementar o adaptador real offline/VBx com audioURL e executar os testes. Atribuição documentada em `olialivestream/FluidAudioAttribution.md`; validação com áudio multi-falante real está NÃO VERIFICADA.

### Task 6: Resumo da reunião/apresentação

**Files:**
- Create: Files/falador/olialivestream/Sources/Services/SessionSummaryService.swift
- Create: Files/falador/olialivestream/Sources/Models/SessionSummary.swift
- Test: Files/falador/olialivestream/Tests/LiveTranscribeTranslateTests/SessionSummaryTests.swift

**Interfaces:**
- SessionSummaryService.summarize(segments: [TranscriptSegment]) async -> SessionSummary.
- SessionSummary: pontos tratados e tarefas por pessoa.

- [x] **Step 1:** Escrever testes que devem falhar com summarizer fake e cenário de modelo indisponível.
- [x] **Step 2:** Executar e confirmar FAIL.
- [x] **Step 3:** Implementar resumo com FoundationModels quando disponível e fallback local determinístico.
- [ ] **Step 4:** Executar testes e validar o resumo manual. Quatro testes automatizados passaram, incluindo tarefas em inglês no fallback; validação manual com o modelo real está NÃO VERIFICADA.

### Task 7: Integração e validação final

**Files:**
- Modify: Files/falador/olialivestream/Sources/ContentView.swift
- Modify: Files/falador/olialivestream/Sources/LiveTTViewModel.swift

- [x] **Step 1:** Liberar itens 5/6 somente quando item 4 estiver habilitado e o detalhamento estiver pronto.
- [x] **Step 2:** Executar todos os testes do target.
- [x] **Step 3:** Build do app no macOS.
- [ ] **Step 4:** Validar E2E: gravar, salvar, gerar transcript detalhado com timestamps, gerar resumo e conferir que a tradução ao vivo continua funcionando. NÃO VERIFICADO: não houve gravação com microfone, modelo FoundationModels real ou validação visual manual. O smoke sintético de duas vozes executou o pipeline, mas não validou qualidade de diarização.
