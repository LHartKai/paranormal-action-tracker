import { registerTracker } from "./tracker.mjs";
import { registerCombatMirror } from "./combat-mirror.mjs";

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
    ["stealthDispositionFriendly", "Furtividade — Token Friendly", "allies"],
    ["stealthDispositionNeutral", "Furtividade — Token Neutral", "allies"],
    ["stealthDispositionSecret", "Furtividade — Token Secret", "allies"],
    ["stealthDispositionHostile", "Furtividade — Token Hostile", "enemies"]
  ];
  for (const [key, name, fallback] of stealthDispositionSettings) {
    game.settings.register(MODULE_ID, key, {
      name,
      hint: "Define em qual fase o Token começa quando não existe uma Cena de Furtividade ativa.",
      scope: "world",
      config: true,
      type: String,
      default: fallback,
      choices: dispositionChoices
    });
  }

  game.settings.register(MODULE_ID, "stealthSortOrder", {
    name: "Furtividade — Ordenação dos participantes",
    hint: "Define como os participantes são ordenados dentro das fases Aliados e Inimigos.",
    scope: "world",
    config: true,
    type: String,
    default: "alphabetical",
    choices: {
      alphabetical: "Ordem alfabética",
      advances: "Maior número de avanços",
      hideoutSum: "Maior soma dos dados de esconderijo"
    }
  });

  game.settings.register(MODULE_ID, "stealthHideoutVisibility", {
    name: "Furtividade — Visibilidade dos dados de esconderijo",
    hint: "Define quais dados de esconderijo os jogadores podem ver. O Mestre sempre vê todos.",
    scope: "world",
    config: true,
    type: String,
    default: "all",
    choices: {
      all: "Todos os jogadores veem todos os dados",
      own: "Jogadores veem apenas os próprios dados",
      playerOwned: "Jogadores veem apenas dados de personagens com jogador"
    }
  });

  game.settings.register(MODULE_ID, "actorFolderImages", {
    name: "Usar imagem principal do Actor no Combat Tracker",
    hint: "Mostra a imagem da ficha do Actor em vez da imagem do Token nos trackers.",
    scope: "world",
    config: false,
    type: Boolean,
    default: true
  });

  registerTracker();
  registerCombatMirror();
  console.log(`${MODULE_ID} | inicializado`);
});
