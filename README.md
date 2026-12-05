# Paranormal Action Tracker

Módulo para integrar a Cena de Ação do **Ordem Paranormal 2** ao Combat Tracker do Foundry VTT.

## Estado atual — 0.2.1

Alvos de compatibilidade: Foundry VTT v13 e v14. A compatibilidade funcional ainda precisa ser confirmada em execução real; o manifesto não declara `verified`.

### Implementado

- Tracker OP2 alternativo registrado a partir de `CONFIG.ui.combat`.
- Alternância entre o tracker OP2 e o tracker nativo do Foundry.
- **A escolha do tracker é global e controlada pelo Mestre**: a configuração é de escopo `world`; quando o Mestre alterna, todos os clientes recebem a mudança e atualizam a aba de combate.
- Jogadores não veem nem podem acionar os controles de alternância.
- Interface OP2 vertical, fina e adequada à sidebar.
- As três fases ficam **sempre expandidas**, uma abaixo da outra: **Geral**, **Ataques à Distância** e **Corpo a Corpo**.
- Participantes em linhas compactas, com retrato, nome e indicação de ação registrada.
- Drag and drop para mover/reordenar participantes. Segurar Ctrl durante o arraste cria uma presença adicional em outra fase, útil para exceções.
- Avanço de fase/rodada por meio de `game.op2.avancarCena(cena)`, chamando a função real exposta pelo sistema.
- Layout visual salvo em `flags.paranormal-action-tracker.phaseLayout`, sem alterar `system.agiram`.
- Espelho de combate nativo: cria/atualiza um documento `Combat` por Cena de Ação ativa e mantém documentos `Combatant` para os UUIDs de participantes. Usa referências de Actor e Token/Scene quando disponíveis.
- O espelho nativo só é criado quando o GM seleciona o tracker padrão. A criação já inclui os Combatants incorporados e só ativa o encontro depois de confirmar que há participantes.
- Quando o modo nativo está selecionado, o espelho é atualizado ao iniciar/alterar a Cena de Ação e antes da alternância.
- Apenas o GM escreve no espelho, reorganiza participantes e controla o avanço.

### Como funciona a alternância

A Cena de Ação do Ordem Paranormal 2 continua sendo a **fonte de verdade** para participantes, fase, rodada e ações realizadas. O documento nativo `Combat` é um espelho para que o Combat Tracker padrão consiga exibir os mesmos participantes e para permitir que módulos que leem encontros nativos reconheçam um combate.

**Importante:** nesta versão, o modo nativo é uma visualização de compatibilidade. Adicionar/remover participantes deve ser feito no tracker OP2 ou na ficha da Cena de Ação; alterações feitas diretamente nos Combatants nativos não são copiadas de volta para a Cena de Ação. Também não simulamos turnos individuais nem iniciativa: todos os Combatants recebem iniciativa 0, conforme o modelo de combate simultâneo do sistema.

### Limitações e testes pendentes

- Teste real no Foundry v14 e v13, incluindo alternância global vista por GM e jogadores, reload do mundo, tokens vinculados e não vinculados, atores sem token e múltiplas instâncias do mesmo NPC.
- Verificar o comportamento de Combatants sem token em cada versão e o efeito do espelho em módulos de terceiros.
- Your Turn!, Carousel Combat Tracker e demais integrações externas continuam adiados.
- Não declarar `compatibility.verified` até concluir os testes em uma instalação real.

## Instalação para desenvolvimento

Copie a pasta `paranormal-action-tracker` para:

`Data/modules/paranormal-action-tracker`

Ative o módulo em um mundo que use `ordem-paranormal-2e` e abra a aba Combate. O modo inicial é OP2. Somente o Mestre verá o botão para alternar entre OP2 e Foundry Padrão.

## Arquitetura

- A Cena de Ação original continua sendo a fonte de verdade.
- O módulo não modifica os arquivos do sistema Ordem Paranormal 2.
- A preferência de tracker usa uma configuração de mundo, compartilhada por todos os jogadores.
- O layout visual usa flags próprias do módulo.
- Um Combat/Combatants nativo espelha os participantes para a interface padrão, sem converter as fases simultâneas em turnos convencionais.
