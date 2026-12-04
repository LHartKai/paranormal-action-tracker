# Paranormal Action Tracker

Módulo para integrar a Cena de Ação do **Ordem Paranormal 2** ao Combat Tracker do Foundry VTT.

## Estado atual — 0.2.0 (espelho nativo inicial)

Alvos de compatibilidade: Foundry VTT v13 e v14. A compatibilidade funcional ainda precisa ser confirmada em execução real nas duas versões; por isso o manifesto não declara `verified`.

### Implementado

- Manifesto instalável com identificador `paranormal-action-tracker`.
- Registro de uma classe alternativa a partir de `CONFIG.ui.combat`, mantendo o ciclo de renderização do tracker nativo.
- Preferência de modo local: **OP2 — Cena de Ação** ou **Foundry — Padrão**.
- Leitura da Cena de Ação ativa do tipo `cena-acao` e subtipo `combate`.
- Interface OP2 vertical, estreita e adequada à sidebar.
- Fases recolhíveis: **Geral**, **Ataques à Distância** e **Corpo a Corpo**.
- Participantes em linhas compactas, com retrato, nome e indicação de ação registrada.
- Drag and drop para mover/reordenar participantes. Segurar Ctrl durante o arraste cria uma presença adicional em outra fase, útil para exceções.
- Avanço de fase/rodada por meio de `game.op2.avancarCena(cena)`, chamando a função real exposta pelo sistema.
- Layout visual salvo em `flags.paranormal-action-tracker.phaseLayout`, sem alterar `system.agiram`.
- Espelho de combate nativo: cria/atualiza um documento `Combat` por Cena de Ação ativa e mantém documentos `Combatant` para os UUIDs de participantes. Usa Actor IDs para atores do mundo e referências Token/Scene para atores sintéticos de tokens.
- O espelho é atualizado ao iniciar/alterar a Cena de Ação, ao mover participantes entre fases e antes de alternar para o tracker nativo.
- Apenas o GM escreve no espelho e controla drag and drop/avanço.

### Como funciona a alternância

A Cena de Ação do Ordem Paranormal 2 continua sendo a **fonte de verdade** para participantes, fase, rodada e ações realizadas. O documento nativo `Combat` é um espelho para que o Combat Tracker padrão consiga exibir os mesmos participantes e para permitir que módulos que leem encontros nativos reconheçam um combate.

**Importante:** nesta versão, o modo nativo é uma visualização de compatibilidade. Adicionar/remover participantes deve ser feito no tracker OP2 ou na ficha da Cena de Ação; alterações feitas diretamente nos Combatants nativos não são copiadas de volta para a Cena de Ação. Também não simulamos turnos individuais nem iniciativa: todos os Combatants recebem iniciativa 0, conforme o modelo de combate simultâneo do sistema.

### Limitações e testes pendentes

- Teste real no Foundry v14 e v13, incluindo alternância repetida, reload do mundo, tokens vinculados e não vinculados, atores sem token e múltiplas instâncias do mesmo NPC.
- Verificar o comportamento de Combatants sem token em cada versão e o efeito do espelho em módulos de terceiros.
- Your Turn!, Carousel Combat Tracker e demais integrações externas continuam adiados.
- Não declarar `compatibility.verified` até concluir os testes em uma instalação real.

## Instalação para desenvolvimento

Copie a pasta `paranormal-action-tracker` para:

`Data/modules/paranormal-action-tracker`

Ative o módulo em um mundo que use `ordem-paranormal-2e` e abra a aba Combate. O modo inicial é OP2. Use o botão **Padrão** para alternar ao Combat Tracker nativo e **Abrir OP2 Tracker** para retornar.

## Arquitetura

- A Cena de Ação original continua sendo a fonte de verdade.
- O módulo não modifica os arquivos do sistema Ordem Paranormal 2.
- O layout visual usa flags próprias do módulo.
- Um Combat/Combatants nativo espelha os participantes para a interface padrão, sem converter as fases simultâneas em turnos convencionais.
