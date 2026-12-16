# Paranormal Action Tracker

Módulo para integrar a Cena de Ação do **Ordem Paranormal 2** ao Combat Tracker do Foundry VTT.

## Estado do código em `main` — auditoria de desempenho, ping e visibilidade (aguardando release)

Alvos de compatibilidade: Foundry VTT v13 e v14. O manifesto declara `compatibility.verified: "14"`, com base na execução real do tracker OP2 no Foundry v14.365 e na validação de sintaxe/manifesto do pipeline. O fluxo de espelho para o Combat Tracker nativo continua exigindo teste funcional dedicado.

### Implementado

- Tracker OP2 alternativo registrado a partir de `CONFIG.ui.combat`.
- Alternância entre o tracker OP2 e o tracker nativo do Foundry.
- **A escolha do tracker é global para o mundo**: o Mestre alterna entre Paranormal Tracker e Combat Tracker padrão, e todos os jogadores recebem a mesma visualização. A alternância não depende de Combat selecionado nem de Cena de Ação ativa.
- Jogadores não veem nem podem acionar os controles de alternância.
- Interface OP2 vertical, fina e adequada à sidebar.
- As três fases ficam **sempre expandidas**, uma abaixo da outra: **Geral**, **Ataques à Distância** e **Corpo a Corpo**.
- Participantes em linhas compactas, com retrato, nome, estado da ação e ícones de efeitos ativos.
- Os participantes são ordenados automaticamente por ordem alfabética dentro de cada fase, com comparação pt-BR sem diferenciar maiúsculas/minúsculas e com ordenação numérica natural. A ordenação é recalculada em cada fase após mover participantes.
- Controles exclusivos do GM em cada participante: marcar/desmarcar **Já agiu**, ocultar/mostrar no tracker para jogadores e marcar/desmarcar como derrotado. O estado de oculto é da lista do Combat Tracker, igual ao Foundry: GM continua vendo o participante; jogadores não o recebem na lista. Isso não esconde o token no mapa.
- Botão de ping em cada participante. Usa `_onPingCombatant` quando há Combatant nativo espelhado; no modo OP2 sem espelho, usa `canvas.ping()` na posição do token da cena atual.
- Menu contextual dos participantes usa o próprio menu nativo do Combat Tracker do Foundry. O módulo apenas acrescenta abrir ficha, marcar/desmarcar ação, ocultar/mostrar, marcar como derrotado, mover entre fases e remover da Cena de Ação; as ações administrativas aparecem somente para o GM.
- Marcar/desmarcar ação escreve no campo oficial `system.agiram` da Cena de Ação; ao marcar, registra a fase atual. Desmarcar remove os registros daquele participante na rodada.
- Oculto e derrotado são guardados em `flags.paranormal-action-tracker.participantStates`, sem alterar PV ou dados permanentes da ficha. Participantes ocultos não aparecem para jogadores, mas continuam visíveis ao GM.
- Os estados oculto/derrotado são espelhados para `Combatant.hidden` e `Combatant.defeated`; os controles OP2 atualizam esses documentos e importam os valores de volta às flags da Cena de Ação. Os registros usam chaves de UUID sem pontos para evitar que o Foundry interprete UUIDs como caminhos de atualização; formatos antigos são lidos e migrados ao salvar.
- Efeitos ativos são mostrados em pequenos ícones abaixo do estado do participante, respeitando efeitos desativados, suprimidos, expirados e `showIcon: 0`.
- Drag and drop para mover/reordenar participantes. Segurar Ctrl durante o arraste cria uma presença adicional em outra fase, útil para exceções.
- Avanço de fase/rodada por meio de `game.op2.avancarCena(cena)`, chamando a função real exposta pelo sistema.
- Layout visual salvo em `flags.paranormal-action-tracker.phaseLayout`, sem alterar `system.agiram`.
- Espelho de combate nativo: cria/atualiza um documento `Combat` por Cena de Ação ativa e mantém documentos `Combatant` para os UUIDs de participantes. Usa referências de Actor e Token/Scene quando disponíveis.
- O espelho nativo é criado e mantido para cada Cena de Ação de combate ativa, independentemente da visão selecionada. O documento `Combat` é criado primeiro e os `Combatants` são adicionados em seguida. Eventos de turno individual são ignorados nos espelhos OP2, pois a resolução é simultânea por fase; eventos nativos de início/fim de rodada são preservados para o ciclo de Active Effects do Foundry.
- A sincronização mantém o espelho atualizado ao iniciar/alterar a Cena de Ação. Combats comuns continuam com o cabeçalho nativo. Nos espelhos OP2, o cabeçalho OP2 original é preservado e recebe os controles nativos; a faixa de navegação reutiliza os próprios botões nativos do Foundry.
- Apenas o GM escreve no espelho, reorganiza participantes e controla o avanço.
- No Combat Tracker nativo, o botão **Abrir OP2 Tracker** aparece sempre para o GM, como na v0.3.13, mesmo quando ainda não há um Combat espelhado selecionado. O botão localiza o espelho pela Cena de Ação ativa, sem depender de `this.viewed`.
- Ao escolher o Combat Tracker nativo, o módulo sincroniza os participantes e ativa o Combat espelhado para que as fichas realmente apareçam na lista padrão. A sincronização em segundo plano continua sem ativar Combats automaticamente.

### Auditoria de desempenho

- Re-renderizações do tracker são agrupadas por debounce e só executadas quando a aba Combat está ativa.
- Atualizações de Token são filtradas por propriedades visuais usadas pelo tracker; movimento, rotação e elevação não provocam re-render.
- Eventos de ActiveEffect são limitados a participantes da Cena de Ação ou do Combat exibido. Alterações de duração/expiração também atualizam os ícones, inclusive quando o Foundry informa um caminho aninhado como `duration.expired`.
- UUIDs/documentos dos participantes são resolvidos uma vez e reutilizados enquanto a lista não mudar; ações são pré-indexadas por participante em cada render.
- A sincronização nativa só reage a mudanças relevantes da Cena de Ação e atualiza Combatants apenas quando campos efetivamente mudam.
- O lookup de Combatant usado pelos botões não executa uma sincronização completa do espelho.
- O workflow `Validate Module` roda em push/PR sem publicar releases e verifica sintaxe, controles e proteções contra regressões de desempenho.
- Estas são otimizações verificadas por inspeção estática e CI; ainda é necessário comparar FPS/CPU e tempo de render em uma sessão real do Foundry antes de quantificar o ganho.

### Como funciona a alternância global

A configuração de mundo `trackerView` define a apresentação padrão quando nenhum Combat está selecionado. Os dois controles permanecem disponíveis: **Padrão** dentro do Paranormal Tracker e **Abrir OP2 Tracker** dentro do tracker nativo. Ambos funcionam mesmo sem Cena de Ação ou Combat ativo. Cada Combat guarda sua apresentação em `flags.paranormal-action-tracker.trackerPresentation`: espelhos de Cena de Ação e Combats improvisados usam OP2 por padrão; Combats convencionais usam o tracker nativo. A apresentação salva no Combat tem prioridade quando ele está selecionado. Clicar em uma aba do seletor muda a visualização daquele cliente sem exigir escrita em configuração global nem permissão de GM. A alternância entre trackers é feita pelos dois botões dedicados; o menu contextual do Combat mantém apenas ações do encontro e **End Combat**, sem uma segunda opção redundante de alternância.

Quando existe uma Cena de Ação ativa, o sistema OP2 continua sendo a autoridade para participantes, fases, ações realizadas e consequências próprias das regras. O documento nativo `Combat` mantém um relógio de rodada sincronizado para que o Foundry processe seus eventos oficiais de início/fim de rodada e a expiração de Active Effects. O espelho não transforma fases simultâneas em turnos individuais. Ao clicar em **Padrão**, o módulo seleciona primeiro o espelho correspondente pelo ciclo nativo do Foundry e só então troca a apresentação daquele Combat para o tracker padrão. Ocultar/derrotar são sincronizados entre os dois trackers e a Cena de Ação vinculada.

O seletor de Combats fica em uma linha própria logo abaixo dos controles do cabeçalho do OP2. Ele lista todos os Combats disponíveis na coleção do mundo, inclusive os que não pertencem à Cena de Ação atualmente ativa. Cada aba identifica a apresentação atribuída: **OP2** ou **Foundry**. Ao clicar em uma aba, o módulo ativa o Combat e troca automaticamente para o tracker associado.

Combats improvisados recebem as mesmas ferramentas de condução das Cenas OP2: **Já agiu**, ocultar/mostrar, derrotar, ping, remover combatente, menu contextual, movimentação entre fases e avanço de fase. Todos os combatentes existentes começam em **Geral** e podem ser arrastados para **Ataques à Distância** e **Corpo a Corpo**. A fase atual, a organização e as marcações de ação são salvas no próprio Combat (`trackerPresentation`, `improvisedCurrentPhase`, `improvisedPhaseRound`, `improvisedPhaseLayout`, `improvisedActed`). Combats criados pelo botão **+** dentro do Paranormal Tracker já recebem a apresentação OP2. Não é criada Cena de Ação nem Combat espelhado para improvisados.

Antes de iniciar, o footer mostra apenas o botão grande **Iniciar combate**. Depois que o combate começa, o footer apresenta cinco controles, nessa ordem: **Rodada anterior**, **Fase anterior**, **Encerrar combate**, **Próxima fase** e **Próxima rodada**. Os botões de rodada usam `Combat.previousRound()`/`Combat.nextRound()` no improvisado; as fases mudam a flag de fase sem avançar automaticamente a rodada. Em **Corpo a Corpo**, **Próxima rodada** usa `Combat.nextRound()` e reinicia a fase em Geral e as marcações de ação. Nas Cenas OP2, o fim da rodada continua usando a implementação original de `game.op2.avancarCena()` para preservar integralmente o processamento do sistema (condições OP2, efeitos próprios, anúncios e testes de Moribundo). Quando o avanço conclui uma rodada, o módulo avança também o relógio nativo pela API `Combat.nextRound()`; os recuos usam `Combat.previousRound()` e sincronizam a fase/rodada da Cena. O avanço de uma fase que não conclui a rodada não dispara eventos de rodada do Foundry.

O estado **Nenhum combate disponível** só aparece quando não há Cena de Ação ativa nem Combat nativo disponível/selecionado. Nenhum Combat artificial é criado para preencher o tracker.

No modo OP2, o marcador nativo do Foundry é atualizado para aparecer atrás dos tokens que ainda não foram marcados como **Já agiu** na rodada e que pertencem à fase ativa. Ao marcar um participante como **Já agiu**, o marcador dele desaparece imediatamente; ao iniciar a próxima rodada, as marcações são limpas. Ao retornar ao tracker padrão, os marcadores voltam ao comportamento nativo de um turno por vez; o módulo usa o Combat atualmente visualizado sem alterar artificialmente seu estado `active`.

Os controles de ocultar/derrotar chamam os handlers nativos do Foundry: ocultar também atualiza `TokenDocument.hidden`, e derrotar aplica o status especial configurado pelo sistema em `CONFIG.specialStatusEffects.DEFEATED`, com overlay de caveira. Quando o Combat é espelhado de uma Cena, essas ações atualizam também o estado do participante na Cena de Ação, independentemente de qual tracker foi usado. Nomes de participantes derrotados ficam vermelhos, riscados e com opacidade reduzida no layout OP2. O menu contextual do cabeçalho e o menu de participantes fecham ao clicar fora, pressionar Escape ou atualizar o tracker, removendo os listeners temporários para evitar sobreposição e travamento. O arrasto entre fases ignora o pan nativo do Foundry até confirmar que o gesto é um clique, sem movimento. **End Combat** preserva a confirmação nativa do Foundry; depois que o Combat espelhado é efetivamente esvaziado ou removido, a Cena de Ação vinculada também é encerrada e a lista é atualizada sem exigir F5. Em um Combat improvisado, **End Combat** encerra somente aquele Combat.

**Importante:** adicionar/remover participantes de um espelho OP2 deve ser feito no tracker OP2 ou na ficha da Cena de Ação. Alterações de iniciativa no espelho não alteram a Cena de Ação; o modelo OP2 continua sendo simultâneo por fase, não por turnos individuais.

### Limitações e testes pendentes

- Teste real no Foundry v14.365, incluindo alternância global com e sem Cena de Ação ativa, propagação da visualização para GM e jogadores, navegação entre Combats OP2 e convencionais, Create Combat, configurações, menus nativos, reload do mundo, tokens vinculados e não vinculados, atores sem token e múltiplas instâncias do mesmo NPC.
- Testar no Foundry v14.365 a ordenação alfabética em cada fase, o menu de contexto com botão direito, controles de ação, ocultar/mostrar para um jogador conectado, derrotado, ping compartilhado, efeitos ativos, rolagem da raiz da parte `tracker` e alternância entre abas da sidebar sem persistência visual; conferir também tokens sem vínculo, atores sem token e NPCs duplicados.
- A integração com módulos de terceiros permanece fora do escopo.
- Your Turn!, Carousel Combat Tracker e demais integrações externas continuam adiados.
- Foundry v14 está marcado como verificado para a execução do OP2 Tracker; a v13 continua como alvo não verificado. Os novos controles e a importação de estados do tracker nativo ainda precisam de validação prática.

## Instalação para desenvolvimento

Copie a pasta `paranormal-action-tracker` para:

`Data/modules/paranormal-action-tracker`

Ative o módulo em um mundo que use `ordem-paranormal-2e` e abra a aba Combate. O GM encontra **Abrir OP2 Tracker** no topo do tracker padrão e **Padrão** no cabeçalho OP2. Os dois botões alternam a visualização global do mundo, mesmo sem Cena de Ação ativa. Com Cena de Ação ou Combat OP2 selecionado, são exibidos os participantes e fases OP2. Com Combat convencional selecionado, seus participantes entram inicialmente em Geral e podem ser organizados nas três fases, com estados e controles persistidos no próprio Combat. Antes de começar, o botão **Iniciar combate** usa o ciclo nativo do Foundry; depois, **Avançar fase** e **Próxima rodada** conduzem o encontro improvisado. Se não houver Cena de Ação nem Combat, o tracker mostra o estado vazio. **End Combat** no espelho OP2 encerra a Cena vinculada; em um Combat convencional, encerra apenas aquele combate.

## Arquitetura

- A Cena de Ação original continua sendo a fonte de verdade.
- O módulo não modifica os arquivos do sistema Ordem Paranormal 2.
- A escolha do tracker fica na configuração de mundo `trackerView`, compartilhada com todos os jogadores.
- O layout visual usa flags próprias do módulo.
- Um Combat/Combatants nativo espelha os participantes para a interface padrão, sem converter as fases simultâneas em turnos convencionais.


## Manifesto e releases

- Manifest URL estável: `https://github.com/LHartKai/paranormal-action-tracker/releases/latest/download/module.json`
- O workflow publica o manifesto com o nome real `module.json` (não apenas um rótulo de asset).
- Releases agora são exclusivamente manuais em **Actions → Create Stable Release → Run workflow**; commits normais na `main` não criam releases.
- O campo **Channel** usa `stable` como padrão. Escolha `beta` somente quando desejar explicitamente uma prerelease.
- A opção `promote` remove o sufixo Beta e sempre exige o canal `stable`.


### Controles dos participantes

- **✓ Já agiu:** alterna a presença do participante em `system.agiram` na rodada atual. A marcação é informativa e não bloqueia ações, seguindo a regra do sistema.
- **Olho:** oculta ou mostra a linha do participante para os jogadores. O GM continua vendo a linha e o estado.
- **Caveira:** marca o participante como derrotado visualmente, sem reduzir PV nem alterar a ficha.
- **Ícones de efeito:** exibem efeitos ativos do Actor/Token. São indicadores visuais; a aplicação e remoção dos efeitos continua sendo feita pelas ferramentas normais do Foundry/sistema.

Os estados de oculto/derrotado usam flags da Cena de Ação para permanecer associados ao UUID do participante, inclusive quando a mesma criatura-modelo tem várias instâncias independentes.


### Scroll da lista de fases

A rolagem usa a raiz da própria parte `tracker` do ApplicationV2: `scrollable: [""]`. Essa parte recebe a classe `pat-op2-round-part` e ocupa o espaço restante entre as partes `header` e `footer`, que não rolam. O bloco contém as três fases da rodada atual e rola como uma unidade. Não existe altura máxima arbitrária em `vh/dvh`. O layout flexível só é aplicado à raiz `#combat` enquanto a aba Combat está ativa; ao sair da aba, o módulo remove sua classe e deixa o Foundry controlar a visibilidade. O ApplicationV2 preserva a posição da rolagem da raiz da parte durante re-renderizações.
