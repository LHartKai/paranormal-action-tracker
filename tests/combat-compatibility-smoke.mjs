import assert from "node:assert/strict";
import { registerCombatEndHandler, registerCombatMirror } from "../scripts/combat-mirror.mjs";

const hooks = [];
globalThis.Hooks = {
  once(name, callback) { hooks.push({ once: true, name, callback }); },
  on(name, callback) { hooks.push({ once: false, name, callback }); },
  callAll() {}
};

class BaseCombat {
  constructor({ flags = {}, round = 1, combatants = [] } = {}) {
    this.flags = flags;
    this.round = round;
    this.combatants = new Set(combatants);
    this.calls = { start: 0, end: 0, next: 0, previous: 0 };
    this.id = "combat-test";
  }
  getFlag(scope, key) { return this.flags?.[scope]?.[key]; }
  async setFlag(scope, key, value) {
    this.flags[scope] ??= {};
    this.flags[scope][key] = value;
  }
  async _onStartTurn() { this.calls.start += 1; }
  async _onEndTurn() { this.calls.end += 1; }
  async nextRound() {
    this.calls.next += 1;
    this.round += 1;
    return this.round;
  }
  async previousRound() {
    this.calls.previous += 1;
    this.round -= 1;
    return this.round;
  }
  async endCombat() {
    this.combatants.clear();
    return "ended";
  }
}

globalThis.Combat = BaseCombat;
globalThis.CONFIG = { Combat: { documentClass: BaseCombat } };
globalThis.game = {
  user: { isGM: false },
  combats: { get: () => null }
};

const original = {
  nextRound: BaseCombat.prototype.nextRound,
  previousRound: BaseCombat.prototype.previousRound,
  startTurn: BaseCombat.prototype._onStartTurn,
  endTurn: BaseCombat.prototype._onEndTurn,
  endCombat: BaseCombat.prototype.endCombat
};
const endEvents = [];
const unregister = registerCombatEndHandler((combat, state) => {
  endEvents.push({ id: combat.id, ...state });
});

try {
  registerCombatMirror();
  const CombatDocument = CONFIG.Combat.documentClass;
  assert.notEqual(CombatDocument, BaseCombat, "the configured Combat class should be subclassed");
  assert.ok(new CombatDocument() instanceof BaseCombat, "the subclass should retain the original Combat prototype chain");

  const native = new CombatDocument();
  await native._onStartTurn({});
  await native._onEndTurn({});
  assert.deepEqual(native.calls, { start: 1, end: 1, next: 0, previous: 0 });

  const mirror = new CombatDocument({
    flags: { "paranormal-action-tracker": { source: "action-scene-mirror" } }
  });
  await mirror._onStartTurn({});
  await mirror._onEndTurn({});
  assert.equal(mirror.calls.start, 0, "OP2 mirror should suppress individual native start-turn effects");
  assert.equal(mirror.calls.end, 0, "OP2 mirror should suppress individual native end-turn effects");

  await native.nextRound();
  await native.previousRound();
  assert.equal(native.round, 1, "native round overrides should delegate to the original implementation");
  assert.equal(native.calls.next, 1);
  assert.equal(native.calls.previous, 1);

  const ending = new CombatDocument({ combatants: [{ id: "combatant-1" }] });
  const result = await ending.endCombat();
  assert.equal(result, "ended");
  assert.equal(ending.combatants.size, 0);
  assert.equal(endEvents.length, 1, "the registered module cleanup handler should run once");
  assert.deepEqual(
    { hadCombatants: endEvents[0].hadCombatants, isEmpty: endEvents[0].isEmpty, result: endEvents[0].result },
    { hadCombatants: true, isEmpty: true, result: "ended" }
  );

  assert.equal(BaseCombat.prototype.nextRound, original.nextRound, "the global Combat prototype must remain unchanged");
  assert.equal(BaseCombat.prototype.previousRound, original.previousRound, "the global Combat prototype must remain unchanged");
  assert.equal(BaseCombat.prototype._onStartTurn, original.startTurn, "protected methods must not be patched globally");
  assert.equal(BaseCombat.prototype._onEndTurn, original.endTurn, "protected methods must not be patched globally");
  assert.equal(BaseCombat.prototype.endCombat, original.endCombat, "End Combat must not be patched globally");

  console.log("PASS: Combat compatibility subclass");
} finally {
  unregister();
  delete globalThis.Hooks;
  delete globalThis.Combat;
  delete globalThis.CONFIG;
  delete globalThis.game;
}
