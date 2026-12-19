# Design: Olialivestream — Gravação, Transcrição Detalhada e Resumo

Data: 2026-12-18  
Status: **Proposto (aguardando aprovação)**  
Escopo: Evoluir o app sem alterar o caminho atual de tradução ao vivo.

## 1. Intenção

Transformar o olialivestream em um assistente de reunião/apresentação, preservando a tradução ao vivo atual, rápida e com scroll.

## 2. Requisitos corrigidos

### 2.1 Tradução ao vivo e exibição

- A tradução atual continua rolando na tela com scroll.
- Há uma opção **Tradução ao vivo**:
  - habilitada: exibe somente a tradução ao vivo;
  - desabilitada: exibe a tela completa.
- No modo somente tradução, o usuário pode configurar:
  - fonte: pequena, média ou grande;
  - cor do texto: amarelo, branco ou preto;
  - cor do fundo: branco ou preto;
  - transparência do fundo: percentual ajustável.
- A caixa da tradução pode ser ampliada/reduzida para os lados; a borda superior permanece fixa e a borda inferior ajusta a altura, sem expansão para cima.
- A língua de origem permanece manual, como no app atual; não há auto-detecção neste escopo.

### 2.2 Item 4 — Gravação e salvamento

- É uma opção habilitável/desabilitável.
- Quando habilitada, a sessão pode salvar:
  - áudio original;
  - transcrição em texto original.
- Quando desabilitada, a gravação/salvamento é desativado.

### 2.3 Itens 5 e 6 — Dependentes do item 4

Os itens abaixo só serão acessados quando o item 4 estiver habilitado e o novo transcript detalhado for gerado:

- **Item 5 — múltiplos falantes:** Pessoa 1, Pessoa 2, Pessoa 3 etc., com horários em hora/minuto/segundo.
- **Item 6 — resumo:** resumo da reunião/apresentação, pontos tratados e tarefas a fazer para cada pessoa.

## 3. Abordagens

| Abordagem | Descrição | Trade-off | Decisão |
|---|---|---|---|
| **A. Pipeline pós-sessão separado** | Gravar a sessão, preservar o pipeline ao vivo e processar o áudio salvo em uma segunda etapa com timestamps, diarização e resumo. | Mais etapas, mas não degrada a tradução ao vivo. | **Escolhida** |
| **B. Modificar o pipeline ao vivo** | Adicionar diarização e resumo no mesmo fluxo de transcrição/tradução. | Maior risco de latência e instabilidade no modo atual. | Descartada |

## 4. Restrições técnicas

- Preservar o fluxo atual de Apple Speech + Apple Translation.
- Foundation Models só será usado quando disponível no dispositivo; terá fallback.
- Diarização de falantes exige spike técnico antes da implementação definitiva.
- Após o spike, foi aprovada a abordagem FluidAudio offline/VBx on-device para a Task 5, com áudio salvo, alinhamento por timestamp e dependência/modelo autorizados explicitamente.
- Não há target de testes no projeto; o plano inclui criá-lo.

## 5. Decisão de UX

A opção **Tradução ao vivo** altera somente a exibição: habilitada mostra somente a tradução; desabilitada mostra a tela completa. Ela **não para** o processamento da tradução, da gravação ou da transcrição.
