# Paranormal Action Tracker

Módulo para integrar a Cena de Ação do **Ordem Paranormal 2** ao Combat Tracker do Foundry VTT.

## Estado atual — 0.1.1 (correção da renderização e alvo v13/v14)

Esta primeira implementação registra a integração com a aba de combate do Foundry e apresenta uma interface OP2 estreita, vertical e adequada à sidebar.

### Já implementado nesta etapa

- Manifesto instalável com identificador `paranormal-action-tracker`.
- Registro de uma classe alternativa a partir de `CONFIG.ui.combat`, mantendo a classe nativa como base.
- Preparação própria de contexto por parte para não misturar os dados da Cena de Ação com o contexto interno do Combat Tracker padrão.
- Preferência de modo local por usuário: **OP2 — Cena de Ação** ou **Foundry — Padrão**.
- Leitura da Cena de Ação ativa (`Actor` do tipo `cena-acao`, `system.ativa` e `system.tipo === "combate"`).
- Exibição vertical das fases **Geral**, **Ataques à Distância** e **Corpo a Corpo**.
- Grupos recolhíveis e linhas compactas de participantes.
- Estado visual baseado no registro oficial `system.agiram`.
- Drag and drop para mover e reordenar participantes. Segurar Ctrl durante o arraste mantém a pessoa também na fase de origem, permitindo representar exceções.
- O avanço de fase/rodada chama `game.op2.avancarCena(cena)`, preservando as regras do sistema.
- A organização visual é salva em `flags.paranormal-action-tracker.phaseLayout`, separada de `system.agiram`.
- Apenas o GM pode reorganizar fases e avançar o combate.

### Limitações conhecidas desta fundação

- Ainda não há um espelho automático dos participantes da Cena de Ação em documentos nativos `Combat`/`Combatant`. Portanto, a alternância para o tracker nativo já restaura a interface original do Foundry, mas a exibição dos participantes da Cena de Ação nesse modo depende dessa próxima camada de integração.
- O manifesto declara Foundry v13 e v14 como alvos de compatibilidade. A marcação oficial `verified: 14` ficará pendente até o teste real do tracker no Foundry v14, pois a primeira execução reportada apresentou falha de renderização.
- A organização de fases é salva por rodada. Ao começar uma nova rodada, participantes sem ação registrada retornam a Geral; registros de ação existentes são posicionados na fase registrada.
- Your Turn!, Carousel Combat Tracker e demais integrações externas estão adiados.

## Instalação para desenvolvimento

Copie a pasta `paranormal-action-tracker` para:

`Data/modules/paranormal-action-tracker`

Ative o módulo em um mundo que use o sistema `ordem-paranormal-2e` e abra a aba Combate. O modo padrão inicial é OP2; o botão **Padrão** alterna para a interface nativa do Foundry.

## Arquitetura

- A Cena de Ação original continua sendo a fonte de verdade para participantes, rodada, fase e ações realizadas.
- O módulo não edita os arquivos do sistema Ordem Paranormal 2.
- A organização visual usa flags próprias do módulo e não altera `system.agiram`.
- O modo nativo chama os métodos originais do Combat Tracker por herança; a integração de participantes com `Combat`/`Combatant` será implementada e testada em etapa separada.
