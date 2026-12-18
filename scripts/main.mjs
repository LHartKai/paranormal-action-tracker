import { registerTracker } from "./tracker.mjs";
import { registerCombatMirror } from "./combat-mirror.mjs";
import { registerSettingsPresentation } from "./settings-ui.mjs";

const MODULE_ID = "paranormal-action-tracker";

Hooks.once("init", () => {
  // The GM selects one tracker view for the whole world. This is deliberately
  // independent from Combat documents and from whether an Action Scene is active.
  game.settings.register(MODULE_ID, "trackerView", {
    name: "Modo do Combat Tracker",
    hint: "O Mestre escolhe entre o Combat Tracker padrão e o Paranormal Tracker para todos os jogadores. A alternância continua disponível mesmo sem uma Cena de Ação ativa.",
    scope: "world",
    config: false,
    type: String,
    default: "op2",
    choices: {
      op2: "Paranormal Tracker",
      native: "Foundry — Padrão"
    }
  });


  const dispositionChoices = { allies: "Aliados", enemies: "Inimigos" };
  const stealthDispositionSettings = [
    ["stealthDispositionFriendly", "Friendly", "allies"],
    ["stealthDispositionNeutral", "Neutral", "allies"],
    ["stealthDispositionSecret", "Secret", "allies"],
    ["stealthDispositionHostile", "Hostile", "enemies"]
  ];
  for (const [key, name, fallback] of stealthDispositionSettings) {
    game.settings.register(MODULE_ID, key, {
      name,
      hint: "Fase inicial para Tokens com esta disposição quando não há uma Cena de Ação de Furtividade ativa.",
      scope: "world",
      config: false,
      type: String,
      default: fallback,
      choices: dispositionChoices
    });
  }

  game.settings.register(MODULE_ID, "pursuitSortOrder", {
    name: "Ordenação da Perseguição",
    hint: "Define como os participantes são ordenados no Tracker de Perseguição. A ordenação por Avanços é atualizada no início da rodada.",
    scope: "world",
    config: false,
    type: String,
    default: "advances",
    choices: {
      initiative: "Rolagem de Iniciativa",
      advances: "Maior número de Avanços",
      alphabetical: "Ordem alfabética",
      narrative: "Narrativa"
    },
    onChange: value => Hooks.callAll(MODULE_ID + ".pursuitSortOrderChanged", value)
  });

  game.settings.register(MODULE_ID, "stealthSortOrder", {
    name: "Ordenação dos participantes",
    hint: "Escolhe a ordem dos participantes nas fases Aliados e Inimigos.",
    scope: "world",
    config: false,
    type: String,
    default: "alphabetical",
    choices: {
      alphabetical: "Ordem alfabética",
      advances: "Maior número de avanços",
      hideoutSum: "Maior soma dos dados de esconderijo"
    }
  });

  game.settings.register(MODULE_ID, "stealthHideoutVisibility", {
    name: "Visibilidade dos dados de esconderijo",
    hint: "Define quais dados de esconderijo ficam visíveis para os jogadores. O Mestre sempre vê todos.",
    scope: "world",
    config: false,
    type: String,
    default: "all",
    choices: {
      all: "Todos os jogadores veem todos os dados",
      own: "Jogadores veem apenas os próprios dados",
      playerOwned: "Jogadores veem apenas dados de personagens com jogador"
    }
  });

  game.settings.register(MODULE_ID, "actorFolderImages", {
    name: "Usar imagem principal do Actor",
    hint: "Usa a imagem principal exibida na pasta de Atores em vez da imagem do Token nos trackers.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  registerSettingsPresentation();
  registerTracker();
  registerCombatMirror();
  console.log(`${MODULE_ID} | inicializado`);
});
