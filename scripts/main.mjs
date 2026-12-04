import { registerTracker } from "./tracker.mjs";
import { registerCombatMirror } from "./combat-mirror.mjs";

const MODULE_ID = "paranormal-action-tracker";

Hooks.once("init", () => {
  game.settings.register(MODULE_ID, "trackerMode", {
    name: "Modo do Combat Tracker",
    hint: "Escolhe a apresentação usada na aba de combate. Também é possível alternar pelo próprio tracker.",
    scope: "client",
    config: false,
    type: String,
    default: "op2",
    choices: {
      op2: "OP2 — Cena de Ação",
      native: "Foundry — Padrão"
    }
  });

  registerTracker();
  registerCombatMirror();
  console.log(`${MODULE_ID} | inicializado`);
});
