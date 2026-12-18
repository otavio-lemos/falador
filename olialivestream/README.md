# LiveTranscribeTranslate

App SwiftUI multiplataforma para macOS e iOS. Transcreve fala com Apple Speech e AVFoundation e traduz com o framework Apple Translation. A inferência é local: a transcrição exige reconhecimento no dispositivo (`requiresOnDeviceRecognition = true`) e a tradução usa os modelos locais do sistema. O app não envia áudio nem texto para serviços externos.

## Requisitos

- Xcode 16 ou posterior
- iOS 18.0 ou posterior
- macOS 15.0 ou posterior
- Nenhuma dependência de terceiros

## Abrir, compilar e executar

1. Abra `LiveTranscribeTranslate.xcodeproj` no Xcode.
2. Selecione o scheme `LiveTranscribeTranslate`.
3. Escolha um destino macOS para validar no Mac ou um iPhone Simulator / dispositivo iOS.
4. Compile e execute (`⌘R`).

No Mac, permita microfone e reconhecimento de fala quando solicitado. Em **Ajustes do Sistema > Privacidade e Segurança**, é possível alterar as permissões depois.

## Processamento local e modelos

- O reconhecimento exige um modelo de fala local disponível para o idioma selecionado. O app falha com uma mensagem clara se o dispositivo não oferecer reconhecimento local para aquele idioma; ele nunca permite fallback de Speech para rede.
- A tradução usa a estratégia `lowLatency` nos sistemas compatíveis e a configuração padrão do framework nas versões anteriores, adequada a trechos de áudio. Na primeira tradução, o sistema pode solicitar a instalação dos modelos de idioma. Após instalados, a tradução é processada localmente. É necessária uma conexão apenas para baixar os modelos do sistema inicialmente.
- Idiomas começam em `en-US` (origem) e `pt-BR` (destino). Disponibilidade de pares e modelos depende do sistema operacional e do dispositivo.

## Permissões

`Resources/Info.plist` contém `NSMicrophoneUsageDescription` e `NSSpeechRecognitionUsageDescription`. O app solicita as duas permissões antes de iniciar a captura.

## Arquitetura

- `Sources/LiveTranscribeTranslateApp.swift`: composição dos serviços.
- `Sources/ContentView.swift`: pickers, botão Iniciar/Parar e painéis roláveis; ativa `translationTask` do sistema.
- `Sources/LiveTTViewModel.swift`: estado e coordenação dos serviços.
- `Sources/Services/TranscriptionService.swift`: Speech + AVAudioEngine; session de áudio apenas no iOS; reconhecimento somente local.
- `Sources/Services/TranslationService.swift`: camada substituível, atualmente conectada ao Apple Translation local.
- `Sources/Models/Models.swift`: estados e idiomas disponíveis.

A tradução reprocessa o transcript a cada atualização do reconhecimento, mantendo apenas a versão mais recente em buffer. Outro modelo local de tradução pode ser plugado no protocolo `TranslationService` sem alterar a UI.
