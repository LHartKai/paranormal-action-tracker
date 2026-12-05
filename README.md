# Paranormal Action Tracker

Módulo para integrar a Cena de Ação do **Ordem Paranormal 2** ao Combat Tracker do Foundry VTT.

## Estado do código em `main` — auditoria de desempenho, ping e visibilidade (aguardando release)

Alvos de compatibilidade: Foundry VTT v13 e v14. O manifesto declara `compatibility.verified: "14"`, com base na execução real do tracker OP2 no Foundry v14.365 e na validação de sintaxe/manifesto do pipeline. O fluxo de espelho para o Combat Tracker nativo continua exigindo teste funcional dedicado.

### Implementado

- Tracker OP2 alternativo registrado a partir de `CONFIG.ui.combat`.
- Alternância entre o tracker OP2 e o tracker nativo do Foundry.
- **A escolha do tracker é global e controlada pelo Mestre**: a configuração é de escopo `world`; quando o Mestre alterna, todos os clientes recebem a mudança e atualizam a aba de combate.
- Jogadores não veem nem podem acionar os controles de alternância.
- Interface OP2 vertical, fina e adequada à sidebar.
- As três fases ficam **sempre expandidas**, uma abaixo da outra: **Geral**, **Ataques à Distância** e **Corpo a Corpo**.
- Participantes em linhas compactas, com retrato, nome, estado da ação e ícones de efeitos ativos.
- Os participantes são ordenados automaticamente por ordem alfabética dentro de cada fase, com comparação pt-BR sem diferenciar maiúsculas/minúsculas e com ordenação numérica natural. A ordenação é recalculada em cada fase após mover participantes.
- Controles exclusivos do GM em cada participante: marcar/desmarcar **Já agiu**, ocultar/mostrar no tracker para jogadores e marcar/desmarcar como derrotado. O estado de oculto é da lista do Combat Tracker, igual ao Foundry: GM continua vendo o participante; jogadores não o recebem na lista. Isso não esconde o token no mapa.
- Botão de ping em cada participante. Usa `_onPingCombatant` quando há Combatant nativo espelhado; no modo OP2 sem espelho, usa `canvas.ping()` na posição do token da cena atual.
- Menu de contexto ao clicar com o botão direito em um participante, criado com a API `ApplicationV2._createContextMenu` do Foundry v14. Inclui abrir ficha, pingar, centralizar a câmera, marcar/desmarcar ação, ocultar/mostrar, marcar como derrotado, mover entre fases e remover da Cena de Ação. As ações administrativas aparecem somente para o GM.
- Marcar/desmarcar ação escreve no campo oficial `system.agiram` da Cena de Ação; ao marcar, registra a fase atual. Desmarcar remove os registros daquele participante na rodada.
- Oculto e derrotado são guardados em `flags.paranormal-action-tracker.participantStates`, sem alterar PV ou dados permanentes da ficha. Participantes ocultos não aparecem para jogadores, mas continuam visíveis ao GM.
- Os estados oculto/derrotado são espelhados para `Combatant.hidden` e `Combatant.defeated`; os controles OP2 atualizam esses documentos e importam os valores de volta às flags da Cena de Ação. Os registros usam chaves de UUID sem pontos para evitar que o Foundry interprete UUIDs como caminhos de atualização; formatos antigos são lidos e migrados ao salvar.
- Efeitos ativos são mostrados em pequenos ícones abaixo do estado do participante, respeitando efeitos desativados e `showIcon: 0`.
- Drag and drop para mover/reordenar participantes. Segurar Ctrl durante o arraste cria uma presença adicional em outra fase, útil para exceções.
- Avanço de fase/rodada por meio de `game.op2.avancarCena(cena)`, chamando a função real exposta pelo sistema.
- Layout visual salvo em `flags.paranormal-action-tracker.phaseLayout`, sem alterar `system.agiram`.
- Espelho de combate nativo: cria/atualiza um documento `Combat` por Cena de Ação ativa e mantém documentos `Combatant` para os UUIDs de participantes. Usa referências de Actor e Token/Scene quando disponíveis.
- O espelho nativo só é criado quando o GM seleciona o tracker padrão. O documento `Combat` é criado primeiro; os `Combatants` são adicionados em seguida e o encontro só é ativado depois de confirmar que há participantes. O ciclo de eventos de turno é ignorado exclusivamente para Combats identificados como espelhos OP2, pois a resolução é simultânea por fase.
- Quando o modo nativo está selecionado, o espelho é atualizado ao iniciar/alterar a Cena de Ação e antes da alternância.
- Apenas o GM escreve no espelho, reorganiza participantes e controla o avanço.

### Auditoria de desempenho

- Re-renderizações do tracker são agrupadas por debounce e só executadas quando a aba Combat está ativa.
- Atualizações de Token são filtradas por propriedades visuais usadas pelo tracker; movimento, rotação e elevação não provocam re-render.
- Eventos de ActiveEffect são limitados a participantes da Cena de Ação, e atualizações apenas de duração/expiração são ignoradas.
- UUIDs/documentos dos participantes são resolvidos uma vez e reutilizados enquanto a lista não mudar; ações são pré-indexadas por participante em cada render.
- A sincronização nativa só reage a mudanças relevantes da Cena de Ação e atualiza Combatants apenas quando campos efetivamente mudam.
- O lookup de Combatant usado pelos botões não executa uma sincronização completa do espelho.
- O workflow `Validate Module` roda em push/PR sem publicar releases e verifica sintaxe, controles e proteções contra regressões de desempenho.
- Estas são otimizações verificadas por inspeção estática e CI; ainda é necessário comparar FPS/CPU e tempo de render em uma sessão real do Foundry antes de quantificar o ganho.

### Como funciona a alternância

A Cena de Ação do Ordem Paranormal 2 continua sendo a **fonte de verdade** para participantes, fase, rodada e ações realizadas. O documento nativo `Combat` é um espelho para que o Combat Tracker padrão consiga exibir os mesmos participantes e para permitir que módulos que leem encontros nativos reconheçam um combate.

**Importante:** nesta versão, o modo nativo é uma visualização de compatibilidade. Adicionar/remover participantes deve ser feito no tracker OP2 ou na ficha da Cena de Ação; alterações feitas diretamente nos Combatants nativos não são copiadas de volta para a Cena de Ação. Também não simulamos turnos individuais nem iniciativa: todos os Combatants recebem iniciativa 0, conforme o modelo de combate simultâneo do sistema.

### Limitações e testes pendentes

- Teste real no Foundry v14 e v13, incluindo alternância global vista por GM e jogadores, reload do mundo, tokens vinculados e não vinculados, atores sem token e múltiplas instâncias do mesmo NPC.
- Testar no Foundry v14.365 a ordenação alfabética em cada fase, o menu de contexto com botão direito, controles de ação, ocultar/mostrar para um jogador conectado, derrotado, ping compartilhado, efeitos ativos, rolagem da raiz da parte `tracker` e alternância entre abas da sidebar sem persistência visual; conferir também tokens sem vínculo, atores sem token e NPCs duplicados.
- A integração com módulos de terceiros permanece fora do escopo.
- Your Turn!, Carousel Combat Tracker e demais integrações externas continuam adiados.
- Foundry v14 está marcado como verificado para a execução do OP2 Tracker; a v13 continua como alvo não verificado. Os novos controles e a importação de estados do tracker nativo ainda precisam de validação prática.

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
