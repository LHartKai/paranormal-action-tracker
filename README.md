# Paranormal Action Tracker

Módulo para integrar o fluxo de combate da Cena de Ação do sistema **Ordem Paranormal 2** com o ecossistema de combate do Foundry VTT, mantendo a lógica original do sistema como fonte de verdade.

## Decisão de arquitetura

**Decisão adotada: opção C — substituição com alternância.**

O módulo oferecerá duas experiências de Combat Tracker:

- **OP2 Combat Tracker:** interface personalizada para as regras de combate do Ordem Paranormal 2.
- **Combat Tracker convencional:** interface nativa do Foundry, disponível por alternância quando a mesa precisar do fluxo tradicional.

A mesa poderá alternar entre os dois modos sem precisar desativar o módulo ou abandonar os documentos nativos de combate.

## Princípios

1. **A Cena de Ação continua sendo a fonte de verdade** para rodada, fase, participantes e ações registradas.
2. **Não duplicar as regras do sistema.** O módulo deve integrar-se à API e aos dados do sistema, sem modificar diretamente os arquivos do Ordem Paranormal 2.
3. **Preservar a compatibilidade com o Foundry.** Quando viável, manter documentos `Combat` e `Combatant` nativos como camada de interoperabilidade com módulos externos.
4. **Separar compatibilidade de dados e compatibilidade de comportamento.** A presença de documentos nativos não garante, por si só, compatibilidade funcional com módulos que dependem de turnos individuais.
5. **Respeitar multiplayer e autoridade do GM**, evitando ciclos de sincronização e atualizações concorrentes.
6. **Não presumir iniciativa individual convencional.** As fases simultâneas do Ordem devem ser representadas explicitamente, sem simular turnos individuais falsos.

## Direção visual e organização do tracker

**Decisão visual confirmada:** manter a estrutura estreita e vertical do Combat Tracker padrão do Foundry, adequada à sidebar. Não usar três colunas lado a lado.

A tela OP2 será organizada nesta ordem:

1. Cabeçalho compacto com seletor entre **OP2 (Cena de Ação)** e **Tracker Padrão**.
2. Indicador da rodada atual e da fase ativa.
3. Grupo recolhível **Geral**.
4. Grupo recolhível **Ataques à Distância**.
5. Grupo recolhível **Corpo a Corpo**.
6. Controles compactos para avançar fase e encerrar rodada.

As três fases ficarão empilhadas verticalmente, uma abaixo da outra. Cada fase exibirá seus participantes em linhas compactas, seguindo a linguagem de lista do tracker nativo. Os grupos poderão ser recolhidos para economizar espaço.

## Interface OP2

A interface personalizada deverá contemplar:

- Rodada atual e fase ativa: Geral, Ataques à Distância ou Corpo a Corpo.
- Lista de participantes, com estado visual de ações realizadas e pendentes.
- Controles para avançar fase, avançar rodada e administrar participantes.
- Acesso às fichas e seleção dos tokens correspondentes.
- **Drag and drop entre fases:** o GM poderá mover participantes entre Geral, Ataques à Distância e Corpo a Corpo, além de reorganizar sua ordem dentro de cada fase.
- Alças de arraste discretas nos cartões/linhas dos participantes e indicação visual da área de destino durante o arraste.
- Possibilidade de representar exceções às regras normais, como personagens que podem agir em mais de uma fase, sem impor bloqueios indevidos.

O planejamento visual das ações deve permanecer conceitualmente separado do registro de ações efetivamente realizadas (por exemplo, `system.agiram`). Arrastar um participante não deve, por si só, registrar que ele agiu nem apagar um registro existente.

## Integração com o Combat Tracker nativo

A arquitetura deverá ter uma camada de integração entre a interface OP2, a Cena de Ação do sistema e os documentos nativos de combate do Foundry.

A alternância entre os trackers deve ser explícita e reversível. A implementação deverá investigar as APIs de UI do Foundry v13 e v14 antes de escolher como substituir ou apresentar o tracker, evitando assumir pontos de extensão não verificados.

## Integrações com módulos externos — adiadas

As integrações específicas com **Your Turn!**, **Carousel Combat Tracker** e outros módulos externos ficam fora do escopo da primeira etapa.

A prioridade inicial é construir e validar o funcionamento independente do Paranormal Action Tracker, incluindo a alternância entre as interfaces e a preservação dos participantes e dados do combate. A compatibilidade com módulos externos poderá ser reavaliada em uma etapa futura, sem prometer funcionamento antes dos testes.

## Estado do projeto

Este repositório começa com as decisões arquiteturais e visuais registradas. Antes da implementação, ainda é necessário validar os pontos de extensão do Foundry v13/v14 e inspecionar os fluxos completos da Cena de Ação do sistema Ordem Paranormal 2.
