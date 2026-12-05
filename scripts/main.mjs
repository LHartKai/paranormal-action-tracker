import { registerTracker } from "./tracker.mjs";
import { registerCombatMirror } from "./combat-mirror.mjs";

const MODULE_ID = "paranormal-action-tracker";

Hooks.once("init", () => {
  registerTracker();
  registerCombatMirror();
  console.log(`${MODULE_ID} | inicializado`);
});
