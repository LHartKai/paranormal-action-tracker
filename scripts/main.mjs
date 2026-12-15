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

  game.settings.register(MODULE_ID, "actorFolderImages", {
    name: "Usar imagem principal do Actor no Combat Tracker",
    hint: "Mostra a imagem da ficha do Actor em vez da imagem do Token nos trackers.",
    scope: "world",
    config: false,
    type: Boolean,
    default: true
  });

  game.settings.register(MODULE_ID, "phaseClockMode", {
    name: "Contabilizar fases OP2 como",
    hint: "Define se cada fase do Paranormal Tracker dispara um ciclo nativo de turno ou de rodada do Foundry. Os marcadores técnicos de fase ficam ocultos para jogadores.",
    scope: "world",
    config: true,
    type: String,
    default: "turn",
    choices: {
      turn: "Turnos nativos do Foundry",
      round: "Rodadas nativas do Foundry"
    }
  });

  registerTracker();
  registerCombatMirror();
  console.log(`${MODULE_ID} | inicializado`);
});
