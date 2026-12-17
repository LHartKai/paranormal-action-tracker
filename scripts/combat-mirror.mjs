import {
  readParticipantState, writeParticipantState
} from "./participant-states.mjs";
const MODULE_ID = "paranormal-action-tracker";
const SYSTEM_ID = "ordem-paranormal-2e";
const ACTIVE_SCENE_TYPES = new Set();
const MIRROR_ROUND_BRIDGE_BYPASS = new WeakSet();
// A native Next Round advances OP2 first; suppress sync-pass reconciliation until
// Foundry's own round method has completed, or the mirror would advance twice.
const NATIVE_ROUND_ADVANCE_PENDING = new WeakSet();
const MAX_MIRROR_ROUND_RECONCILIATION_STEPS = 20;
const OP2_ADVANCE_BRIDGE = Symbol.for("paranormal-action-tracker.op2-advance-bridge");
const OP2_START_BRIDGE = Symbol.for("paranormal-action-tracker.op2-start-bridge");
const COMBAT_NEXT_ROUND_BRIDGE = Symbol.for("paranormal-action-tracker.combat-next-round-bridge");
const COMBAT_PREVIOUS_ROUND_BRIDGE = Symbol.for("paranormal-action-tracker.combat-previous-round-bridge");

let originalOp2Advance = null;
let originalOp2Start = null;
let originalCombatNextRound = null;
let originalCombatPreviousRound = null;

export function registerActionSceneLifecycle(type, adapter = {}) {
  if (typeof type !== "string" || !type.trim()) {
    throw new TypeError("O tipo da Cena de Ação precisa ser uma string não vazia.");
  }
  ACTIVE_SCENE_TYPES.add(type);
}

for (const type of ["combate", "perseguicao", "furtividade"]) {
  registerActionSceneLifecycle(type);
}

export function hasActionSceneLifecycle(type) {
  return ACTIVE_SCENE_TYPES.has(type);
}

function isPhaseClockMarker(combatant) {
  return combatant?.getFlag?.(MODULE_ID, "phaseClockMarker") === true
    || combatant?.flags?.[MODULE_ID]?.phaseClockMarker === true;
}

let syncPromise = null;
let pending = false;
const intentionalMirrorDeletes = new WeakSet();

const MIRROR_TURN_EVENT_GUARD = Symbol.for("paranormal-action-tracker.mirror-turn-event-guard");
const MIRROR_END_TURN_GUARD = Symbol.for("paranormal-action-tracker.mirror-end-turn-guard");
const MIRROR_START_TURN_GUARD = Symbol.for("paranormal-action-tracker.mirror-start-turn-guard");

function installMirrorTurnEventGuard() {
  const prototype = globalThis.Combat?.prototype;
  const original = prototype?._manageTurnEvents;
  if (typeof original !== "function") {
    console.warn(MODULE_ID + " | Combat._manageTurnEvents indisponível; não foi possível isolar o ciclo de eventos do espelho OP2.");
    return false;
  }

  // Foundry's lifecycle manager also invokes turn hooks during round changes.
  // Explicitly suppress those two hooks on mirrors while retaining round hooks.
  for (const [method, marker] of [
    ["_onEndTurn", MIRROR_END_TURN_GUARD],
    ["_onStartTurn", MIRROR_START_TURN_GUARD]
  ]) {
    const originalTurnMethod = prototype[method];
    if (typeof originalTurnMethod !== "function" || originalTurnMethod[marker]) continue;
    const guardedTurnMethod = function (...args) {
      const source = this.getFlag?.(MODULE_ID, "source") ?? this.flags?.[MODULE_ID]?.source;
      if (source === "action-scene-mirror") return Promise.resolve();
      return originalTurnMethod.apply(this, args);
    };
    Object.defineProperty(guardedTurnMethod, marker, { value: true });
    Object.defineProperty(guardedTurnMethod, "original", { value: originalTurnMethod });
    prototype[method] = guardedTurnMethod;
  }

  if (original[MIRROR_TURN_EVENT_GUARD]) return true;
  const guarded = function (...args) {
    const source = this.getFlag?.(MODULE_ID, "source") ?? this.flags?.[MODULE_ID]?.source;
    // OP2 resolves actions simultaneously by phase, not by native Combat turns.
    // Let Foundry process round events only when the native round actually
    // changed. The dedicated wrappers above suppress individual turn events.
    const previousRound = Number(this.previous?.round);
    const currentRound = Number(this.round);
    const roundChanged = Number.isFinite(previousRound)
      && Number.isFinite(currentRound)
      && previousRound !== currentRound;
    if (source === "action-scene-mirror" && !roundChanged) return Promise.resolve();
    return original.apply(this, args);
  };
  Object.defineProperty(guarded, MIRROR_TURN_EVENT_GUARD, { value: true });
  Object.defineProperty(guarded, "original", { value: original });
  prototype._manageTurnEvents = guarded;
  console.info(MODULE_ID + " | eventos de rodada nativos preservados e eventos de turno isolados no Combat espelhado OP2.");
  return true;
}


const endingActionScenes = new WeakMap();

function activeActionScene() {
  return game.actors?.find(actor =>
    actor.type === "cena-acao" &&
    ACTIVE_SCENE_TYPES.has(actor.system?.tipo) &&
    actor.system?.ativa
  ) ?? null;
}

function resolveParticipant(uuid) {
  try {
    const document = fromUuidSync(uuid);
    return document?.actor ?? document ?? null;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver participante " + uuid, error);
    return null;
  }
}

function combatantDataFor(scene, uuid, actor, round, placedTokenByActor = new Map()) {
  let participantDocument = null;
  try {
    participantDocument = fromUuidSync(uuid);
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver o documento do participante para o espelho.", error);
  }

  // Preserve an explicit Token UUID when the Action Scene stores one. For
  // Actor UUIDs, bind to the matching token placed on the current Canvas Scene.
  const token = participantDocument?.documentName === "Token"
    ? participantDocument
    : actor?.isToken ? actor.token : null;
  const placedTokenDocument = token
    ? null
    : placedTokenByActor.get(actor?.uuid)
      ?? placedTokenByActor.get(actor?.id)
      ?? null;
  const tokenDocument = token ?? placedTokenDocument;
  const tokenScene = tokenDocument?.parent ?? null;
  const tokenTexture = tokenDocument?.texture?.src
    ?? actor?.prototypeToken?.texture?.src
    ?? actor?.img
    ?? "icons/svg/mystery-man.svg";
  const participantState = readParticipantState(
    scene.getFlag(MODULE_ID, "participantStates"),
    uuid
  );
  const data = {
    name: actor?.name ?? "Participante",
    img: tokenTexture,
    texture: { src: tokenTexture },
    initiative: 0,
    hidden: participantState.hidden ?? Boolean(token?.hidden),
    defeated: participantState.defeated ?? Boolean(
      actor?.statuses?.has?.(CONFIG.specialStatusEffects?.DEFEATED ?? "dead")
    ),
    roundJoined: Math.max(1, Number(round) || 1),
    type: "base",
    flags: {
      [MODULE_ID]: {
        participantUuid: uuid,
        source: "action-scene"
      }
    }
  };

  if (tokenDocument?.id && tokenScene?.id) {
    data.actorId = tokenDocument.actorId ?? actor.id;
    data.tokenId = tokenDocument.id;
    data.sceneId = tokenScene.id;
  } else if (actor && !actor.isToken) {
    data.actorId = actor.id;
  } else if (actor?.token?.actorId) {
    data.actorId = actor.token.actorId;
  }

  return data;
}

async function deactivateMirrors(preserveScene = null) {
  const mirrors = [...(game.combats ?? [])].filter(candidate =>
    candidate.getFlag(MODULE_ID, "source") === "action-scene-mirror"
  );
  for (const combat of mirrors) {
    const sceneUuid = combat.getFlag(MODULE_ID, "sourceSceneUuid");
    let scene = null;
    try {
      if (sceneUuid) scene = fromUuidSync(sceneUuid);
    } catch (error) {
      console.warn(MODULE_ID + " | não foi possível resolver a Cena de Ação do espelho durante a limpeza.", error);
    }

    if (scene?.uuid === preserveScene?.uuid || scene?.system?.ativa) continue;

    const hasCombatants = (combat.combatants?.size ?? [...(combat.combatants ?? [])].length) > 0;
    const preparedForRestart = scene?.getFlag?.(MODULE_ID, "preparedForRestart") === true;
    if (preparedForRestart && hasCombatants) {
      if (combat.active) await combat.update({ active: false });
      continue;
    }

    await deleteMirrorWithoutEndingScene(combat);
  }
}

async function deleteMirrorWithoutEndingScene(combat) {
  intentionalMirrorDeletes.add(combat);
  await combat.delete();
}

async function closeLinkedActionScene(scene) {
  if (!game.user?.isGM || !scene) return;
  const pending = endingActionScenes.get(scene);
  if (pending) return pending;
  if (!scene.system?.ativa) {
    // The OP2 system can deactivate the Scene before this synchronization
    // hook runs. The tracker still needs the end notification to release
    // cached mirror references and rebuild its selected encounter.
    Hooks.callAll("patActionSceneEnded", scene);
    return;
  }

  const closing = (async () => {
    let result;
    if (typeof game.op2?.encerrarCenaAcao === "function") {
      result = await game.op2.encerrarCenaAcao(scene);
    } else {
      result = await scene.update({
        "system.ativa": false,
        "system.agiram": [],
        "system.vistas": []
      });
    }
    Hooks.callAll("patActionSceneEnded", scene);
    return result;
  })();
  endingActionScenes.set(scene, closing);
  try {
    return await closing;
  } finally {
    if (endingActionScenes.get(scene) === closing) endingActionScenes.delete(scene);
  }
}

const MIRROR_END_COMBAT_GUARD = Symbol.for("paranormal-action-tracker.mirror-end-combat-scene-sync");

function installMirrorEndCombatSceneSync() {
  const prototype = globalThis.Combat?.prototype;
  const original = prototype?.endCombat;
  if (typeof original !== "function") {
    console.warn(MODULE_ID + " | Combat.endCombat indisponível; o encerramento da Cena de Ação pelo menu nativo não poderá ser sincronizado.");
    return false;
  }
  if (original[MIRROR_END_COMBAT_GUARD]) return true;

  const wrapped = async function (...args) {
    const source = this.getFlag?.(MODULE_ID, "source") ?? this.flags?.[MODULE_ID]?.source;
    const sceneUuid = source === "action-scene-mirror"
      ? this.getFlag?.(MODULE_ID, "sourceSceneUuid") ?? this.flags?.[MODULE_ID]?.sourceSceneUuid
      : null;
    const wasActive = Boolean(this.active);
    const hadCombatants = (this.combatants?.size ?? [...(this.combatants ?? [])].length) > 0;
    const result = await original.apply(this, args);

    // Foundry may retain an ended Combat document after clearing its roster.
    // Persist an explicit ended marker for every Combat type so the Tracker
    // can skip it; a cancelled confirmation leaves its Combatants untouched.
    const isEmpty = (this.combatants?.size ?? [...(this.combatants ?? [])].length) === 0;
    if (
      game.user?.isGM &&
      hadCombatants &&
      isEmpty &&
      game.combats?.get?.(this.id) === this &&
      typeof this.setFlag === "function"
    ) {
      await this.setFlag(MODULE_ID, "ended", true);
    }

    // Close only the Action Scene linked to this mirror, never other Combats.
    if (sceneUuid && hadCombatants && isEmpty) {
      let scene = null;
      try { scene = fromUuidSync(sceneUuid); }
      catch (error) {
        console.warn(MODULE_ID + " | não foi possível resolver a Cena de Ação após End Combat nativo.", error);
      }
      if (scene) await closeLinkedActionScene(scene);
    }
    return result;
  };

  Object.defineProperty(wrapped, MIRROR_END_COMBAT_GUARD, { value: true });
  Object.defineProperty(wrapped, "original", { value: original });
  prototype.endCombat = wrapped;
  console.info(MODULE_ID + " | End Combat nativo sincronizado com a Cena de Ação dos espelhos OP2.");
  return true;
}

async function endActionSceneForDeletedMirror(combat) {
  if (!game.user?.isGM || combat?.getFlag?.(MODULE_ID, "source") !== "action-scene-mirror") return;
  if (intentionalMirrorDeletes.has(combat)) {
    intentionalMirrorDeletes.delete(combat);
    return;
  }

  const sceneUuid = combat.getFlag(MODULE_ID, "sourceSceneUuid");
  if (!sceneUuid) return;
  let scene;
  try { scene = fromUuidSync(sceneUuid); }
  catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver a Cena de Ação ao encerrar o espelho.", error);
    return;
  }
  await closeLinkedActionScene(scene);
}

async function createMirror(scene, participantData) {
  // The native Combat contains only real Action Scene participants. Each
  // participant is an individual turn; phase names are never Combatants.
  const combat = await Combat.create({
    name: scene.name + " — OP2",
    type: "base",
    active: false,
    round: Math.max(1, Number(scene.system.rodada) || 1),
    turn: 0,
    flags: {
      [MODULE_ID]: {
        sourceSceneUuid: scene.uuid,
        source: "action-scene-mirror",
        sceneLinkChoiceMade: false
      }
    }
  });
  if (!combat) return null;

  try {
    await combat.createEmbeddedDocuments(
      "Combatant",
      participantData.map(({ data }) => data)
    );
  } catch (error) {
    try {
      await deleteMirrorWithoutEndingScene(combat);
    } catch (cleanupError) {
      console.warn(MODULE_ID + " | não foi possível remover o espelho incompleto após falha ao criar Combatants.", cleanupError);
    }
    throw error;
  }

  return combat;
}

async function findMirror(scene) {
  return game.combats?.find(candidate =>
    candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  ) ?? null;
}

function actionSceneForMirror(combat) {
  if (combat?.getFlag?.(MODULE_ID, "source") !== "action-scene-mirror") return null;
  const sceneUuid = combat.getFlag(MODULE_ID, "sourceSceneUuid");
  if (!sceneUuid) return null;
  try {
    const scene = fromUuidSync(sceneUuid);
    return scene?.type === "cena-acao" && hasActionSceneLifecycle(scene.system?.tipo)
      ? scene
      : null;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver a Cena de Ação do Combat espelhado.", error);
    return null;
  }
}

async function runNativeMirrorRound(combat, method, args = []) {
  if (!combat || typeof method !== "function") {
    throw new Error("A API nativa de rodada do Foundry não está disponível.");
  }
  MIRROR_ROUND_BRIDGE_BYPASS.add(combat);
  try {
    return await method.apply(combat, args);
  } finally {
    MIRROR_ROUND_BRIDGE_BYPASS.delete(combat);
  }
}

function currentOp2AdvanceFunction() {
  return originalOp2Advance
    ?? game.op2?.avancarCena?.[OP2_ADVANCE_BRIDGE]?.original
    ?? game.op2?.avancarCena
    ?? null;
}

async function advanceOp2SceneToNextRound(scene) {
  const advance = currentOp2AdvanceFunction();
  if (typeof advance !== "function") {
    throw new Error("A função de avanço de rodada do Ordem Paranormal 2 não está disponível.");
  }
  const startingRound = Math.max(0, Number(scene.system?.rodada) || 0);
  // The caller holds NATIVE_ROUND_ADVANCE_PENDING through a sync flush and the
  // subsequent native round call, so hooks cannot advance the mirror twice.
  // OP2 can have one, two or three phases before its round actually changes.
  for (let transitions = 0; transitions < 4; transitions += 1) {
    if (!scene.system?.ativa) {
      throw new Error("A Cena de Ação foi encerrada antes de concluir a rodada.");
    }
    await advance.call(game.op2, scene);
    const currentRound = Math.max(0, Number(scene.system?.rodada) || 0);
    if (currentRound > startingRound) return currentRound;
    if (currentRound < startingRound) {
      throw new Error("O sistema OP2 alterou a rodada para trás durante um avanço.");
    }
  }
  throw new Error("O sistema OP2 não concluiu uma rodada dentro do limite esperado de fases.");
}

async function synchronizeSceneAfterNativeRewind(scene, combat) {
  if (!scene || !combat || !game.user?.isGM) return;
  const round = Math.max(0, Number(combat.round) || 0);
  if (round <= 0) {
    await scene.setFlag(MODULE_ID, "preparedForRestart", true);
    await scene.update({
      "system.ativa": false,
      "system.rodada": 0,
      "system.fase": "",
      "system.agiram": []
    });
    return;
  }

  const phase = scene.system?.tipo === "combate"
    ? "corpo"
    : scene.system?.tipo === "furtividade"
      ? "criaturas"
      : "";
  await scene.update({
    "system.rodada": round,
    "system.fase": phase,
    "system.agiram": []
  });
}

function installCombatRoundBridge() {
  const prototype = globalThis.Combat?.prototype;
  if (!prototype) return false;

  const nextRound = prototype.nextRound;
  const previousRound = prototype.previousRound;
  if (typeof nextRound !== "function" || typeof previousRound !== "function") {
    console.warn(MODULE_ID + " | API nativa de avanço/recuo de rodada indisponível; integração de Active Effects limitada.");
    return false;
  }
  originalCombatNextRound = nextRound[COMBAT_NEXT_ROUND_BRIDGE]?.original ?? nextRound;
  originalCombatPreviousRound = previousRound[COMBAT_PREVIOUS_ROUND_BRIDGE]?.original ?? previousRound;
  if (nextRound[COMBAT_NEXT_ROUND_BRIDGE] && previousRound[COMBAT_PREVIOUS_ROUND_BRIDGE]) return true;

  if (!nextRound[COMBAT_NEXT_ROUND_BRIDGE]) {
    const wrappedNextRound = async function (...args) {
      if (MIRROR_ROUND_BRIDGE_BYPASS.has(this)) {
        return originalCombatNextRound.apply(this, args);
      }
      const scene = actionSceneForMirror(this);
      if (!scene?.system?.ativa) return originalCombatNextRound.apply(this, args);
      if (!game.user?.isGM) {
        throw new Error("Somente o Mestre pode avançar a rodada da Cena de Ação OP2.");
      }

      NATIVE_ROUND_ADVANCE_PENDING.add(scene);
      try {
        // Run every OP2 phase and its end-of-round rules before the Foundry clock.
        await advanceOp2SceneToNextRound(scene);
        // Flush Scene-update hooks while reconciliation is suppressed. Otherwise
        // a background sync could finish after this method and advance the mirror
        // once here and once again in the native Next Round call.
        await syncCombatMirror();
        return await runNativeMirrorRound(this, originalCombatNextRound, args);
      } finally {
        NATIVE_ROUND_ADVANCE_PENDING.delete(scene);
      }
    };
    Object.defineProperty(wrappedNextRound, COMBAT_NEXT_ROUND_BRIDGE, {
      value: { original: originalCombatNextRound }
    });
    Object.defineProperty(wrappedNextRound, "original", { value: originalCombatNextRound });
    prototype.nextRound = wrappedNextRound;
  }

  if (!previousRound[COMBAT_PREVIOUS_ROUND_BRIDGE]) {
    const wrappedPreviousRound = async function (...args) {
      if (MIRROR_ROUND_BRIDGE_BYPASS.has(this)) {
        return originalCombatPreviousRound.apply(this, args);
      }
      const scene = actionSceneForMirror(this);
      if (!scene?.system?.ativa) return originalCombatPreviousRound.apply(this, args);
      if (!game.user?.isGM) {
        throw new Error("Somente o Mestre pode recuar a rodada da Cena de Ação OP2.");
      }

      const result = await runNativeMirrorRound(this, originalCombatPreviousRound, args);
      await synchronizeSceneAfterNativeRewind(scene, this);
      return result;
    };
    Object.defineProperty(wrappedPreviousRound, COMBAT_PREVIOUS_ROUND_BRIDGE, {
      value: { original: originalCombatPreviousRound }
    });
    Object.defineProperty(wrappedPreviousRound, "original", { value: originalCombatPreviousRound });
    prototype.previousRound = wrappedPreviousRound;
  }
  return true;
}

function installOP2RoundBridge() {
  if (typeof game.op2?.avancarCena === "function") {
    const current = game.op2.avancarCena;
    if (current[OP2_ADVANCE_BRIDGE]) {
      originalOp2Advance = current[OP2_ADVANCE_BRIDGE].original;
    } else {
      originalOp2Advance = current;
      const wrappedAdvance = async function (scene, ...args) {
        const before = Math.max(0, Number(scene?.system?.rodada) || 0);
        const result = await originalOp2Advance.apply(this, [scene, ...args]);
        const after = Math.max(0, Number(scene?.system?.rodada) || 0);
        if (
          game.user?.isGM &&
          scene?.type === "cena-acao" &&
          scene.system?.ativa &&
          after > before
        ) {
          await syncCombatMirror();
          const mirror = await findMirror(scene);
          if (mirror) {
            const nativeRound = Math.max(0, Number(mirror.round) || 0);
            if (nativeRound !== after) {
              throw new Error(
                "Não foi possível sincronizar as rodadas do espelho após o avanço OP2 " +
                "(OP2: " + after + "; Foundry: " + nativeRound + ")."
              );
            }
          }
        }
        return result;
      };
      Object.defineProperty(wrappedAdvance, OP2_ADVANCE_BRIDGE, {
        value: { original: originalOp2Advance }
      });
      Object.defineProperty(wrappedAdvance, "original", { value: originalOp2Advance });
      game.op2.avancarCena = wrappedAdvance;
    }
  } else {
    console.warn(MODULE_ID + " | game.op2.avancarCena indisponível; o ciclo OP2 continuará sem sincronização automática do relógio nativo.");
  }

  if (typeof game.op2?.iniciarCena === "function") {
    const current = game.op2.iniciarCena;
    if (current[OP2_START_BRIDGE]) {
      originalOp2Start = current[OP2_START_BRIDGE].original;
    } else {
      originalOp2Start = current;
      const wrappedStart = async function (scene, ...args) {
        const result = await originalOp2Start.apply(this, [scene, ...args]);
        if (game.user?.isGM && scene?.type === "cena-acao" && scene.system?.ativa) {
          await syncCombatMirror();
          const mirror = await findMirror(scene);
          if (mirror) {
            const sceneRound = Math.max(1, Number(scene.system.rodada) || 1);
            const nativeRound = Math.max(0, Number(mirror.round) || 0);
            if (nativeRound !== sceneRound) {
              throw new Error(
                "Não foi possível sincronizar as rodadas do espelho ao iniciar a Cena " +
                "(OP2: " + sceneRound + "; Foundry: " + nativeRound + ")."
              );
            }
          }
        }
        return result;
      };
      Object.defineProperty(wrappedStart, OP2_START_BRIDGE, {
        value: { original: originalOp2Start }
      });
      Object.defineProperty(wrappedStart, "original", { value: originalOp2Start });
      game.op2.iniciarCena = wrappedStart;
    }
  }
}

/**
 * End an Action Scene through its mirrored Combat. Keep Foundry's native
 * confirmation dialog, then close the Action Scene after the encounter was
 * actually ended. Combat.endCombat() may empty the tracker without deleting
 * the parent Combat document, so a deleteCombat hook alone is insufficient.
 */
export async function endActionSceneCombat(scene) {
  if (!game.user?.isGM || !scene || scene.type !== "cena-acao" || !scene.system?.ativa) return;

  const mirror = await findMirror(scene);
  if (mirror?.endCombat) {
    const combatantCount = mirror.combatants?.size ?? [...(mirror.combatants ?? [])].length;
    await mirror.endCombat();

    const stillExists = game.combats?.get(mirror.id) === mirror;
    const hasBeenEmptied = combatantCount > 0 && (mirror.combatants?.size ?? 0) === 0;
    // If the dialog was cancelled, the Combat remains populated and the
    // linked Action Scene must stay active.
    if (stillExists && !hasBeenEmptied) return;
  }

  await closeLinkedActionScene(scene);
}

/**
 * Reconcile a mirror's native round with the authoritative OP2 Action Scene by
 * calling Foundry's own round APIs. Never assign Combat.round directly: those
 * APIs are what drive round hooks, timed effects and world-clock integrations.
 */
async function synchronizeMirrorRound(scene, combat) {
  if (!game.user?.isGM || !scene?.system?.ativa || !combat) return false;
  if (NATIVE_ROUND_ADVANCE_PENDING.has(scene)) return false;

  const targetRound = Math.max(1, Number(scene.system?.rodada) || 1);
  let currentRound = Math.max(0, Number(combat.round) || 0);
  const difference = targetRound - currentRound;
  if (difference === 0) return true;

  const steps = Math.abs(difference);
  if (steps > MAX_MIRROR_ROUND_RECONCILIATION_STEPS) {
    throw new Error(
      "A rodada do Combat espelhado está muito distante da Cena OP2 para uma correção automática segura " +
      "(OP2: " + targetRound + "; Foundry: " + currentRound + "; diferença: " + difference + ")."
    );
  }

  const direction = Math.sign(difference);
  const method = direction > 0 ? originalCombatNextRound : originalCombatPreviousRound;
  if (typeof method !== "function") {
    throw new Error("A API nativa de avanço/recuo de rodada do Foundry não está disponível para sincronizar o espelho.");
  }

  for (let step = 0; step < steps; step += 1) {
    const before = Math.max(0, Number(combat.round) || 0);
    await runNativeMirrorRound(combat, method);
    const after = Math.max(0, Number(combat.round) || 0);
    if (after !== before + direction) {
      throw new Error(
        "O Foundry não avançou a rodada do Combat espelhado como esperado " +
        "(antes: " + before + "; depois: " + after + "; destino OP2: " + targetRound + ")."
      );
    }
    currentRound = after;
  }

  if (currentRound !== targetRound) {
    throw new Error(
      "A rodada do Combat espelhado continuou divergente após a sincronização " +
      "(OP2: " + targetRound + "; Foundry: " + currentRound + ")."
    );
  }

  if (steps > 1) {
    console.warn(MODULE_ID + " | divergência de rodada recuperada pelo ciclo nativo do Foundry.", {
      sceneUuid: scene.uuid,
      combatId: combat.id,
      targetRound,
      steps
    });
  }
  return true;
}

/**
 * Keep a native Combat/Combatant representation of the active OP2 Action Scene.
 * The Action Scene remains authoritative; this is a compatibility mirror only.
 * Only the GM writes world-level Combat documents.
 */
async function syncCombatMirrorPass() {
  if (!game.user?.isGM || game.system?.id !== SYSTEM_ID) return null;
  try {
    const scene = activeActionScene();
    await deactivateMirrors(scene);
    if (!scene) return null;

    // A Scene can be restarted from the system's own controls as well as from
    // this tracker. Once it is active again, it is no longer a prepared rewind.
    if (scene.getFlag?.(MODULE_ID, "preparedForRestart") === true) {
      await scene.setFlag(MODULE_ID, "preparedForRestart", false);
    }

    const round = Math.max(1, Number(scene.system.rodada) || 1);
    const participantUuids = [...new Set(scene.system.participantes ?? [])];
    const participants = participantUuids
      .map(uuid => ({ uuid, actor: resolveParticipant(uuid) }))
      .filter(entry => entry.actor);
    // Index placed token documents once for the whole sync pass. The previous
    // implementation scanned every Canvas token separately for every Actor.
    const placedTokenByActor = new Map();
    for (const placeable of canvas?.tokens?.placeables ?? []) {
      const tokenDocument = placeable.document;
      if (!tokenDocument) continue;
      const actorUuid = placeable.actor?.uuid ?? tokenDocument.actor?.uuid;
      const actorId = tokenDocument.actorId ?? placeable.actor?.id;
      if (actorUuid && !placedTokenByActor.has(actorUuid)) {
        placedTokenByActor.set(actorUuid, tokenDocument);
      }
      if (actorId && !placedTokenByActor.has(actorId)) {
        placedTokenByActor.set(actorId, tokenDocument);
      }
    }
    const participantData = participants.map(({ uuid, actor }) => ({
      uuid,
      actor,
      data: combatantDataFor(scene, uuid, actor, round, placedTokenByActor)
    }));

    // Every participant is a real native Combatant and receives an individual
    // turn in a Chase, regardless of Actor type or downed state.

    // Do not create an empty Combat. Empty encounters are not meaningful to
    // OP2 and can trigger Foundry's turn lifecycle with no current Combatant.
    if (!participantData.length) {
      await deactivateMirrors();
      return null;
    }

    let combat = await findMirror(scene);
    if (!combat) {
      combat = await createMirror(scene, participantData);
      if (!combat) return;
    }

    // Older releases linked mirrors automatically to the canvas Scene.
    // Migrate those legacy links once; after this marker is set, the native
    // Link/Unlink Viewed Scene menu is fully user-controlled.
    if (!combat.getFlag(MODULE_ID, "sceneLinkChoiceMade") && combat.scene) {
      await combat.update({ scene: null });
      await combat.setFlag(MODULE_ID, "sceneLinkChoiceMade", true);
    }

    const existing = [...combat.combatants];
    const legacyPhaseMarkers = existing.filter(isPhaseClockMarker);
    if (legacyPhaseMarkers.length) {
      await combat.deleteEmbeddedDocuments(
        "Combatant",
        legacyPhaseMarkers.map(marker => marker.id)
      );
    }

    const byUuid = new Map();
    for (const combatant of existing) {
      if (isPhaseClockMarker(combatant)) continue;
      const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
      if (uuid) byUuid.set(uuid, combatant);
    }

    const wanted = new Set(participantUuids);
    const stale = existing.filter(combatant => {
      if (isPhaseClockMarker(combatant)) return false;
      const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
      return uuid && !wanted.has(uuid);
    });
    if (stale.length) {
      await combat.deleteEmbeddedDocuments("Combatant", stale.map(combatant => combatant.id));
    }

    const create = [];
    const update = [];
    for (const { uuid, data } of participantData) {
      const current = byUuid.get(uuid);
      if (!current) {
        create.push(data);
        continue;
      }

      // Build a sparse update only for fields that actually changed.
      const changes = { _id: current.id };
      const compare = (field, value) => {
        if (current[field] !== value) changes[field] = value;
      };
      compare("name", data.name);
      compare("img", data.img);
      compare("hidden", data.hidden);
      compare("defeated", data.defeated);
      compare("type", "base");
      compare("actorId", data.actorId ?? null);
      compare("tokenId", data.tokenId ?? null);
      compare("sceneId", data.sceneId ?? null);
      if (current.texture?.src !== data.texture?.src && data.texture?.src) {
        changes["texture.src"] = data.texture.src;
      }
      if (Object.keys(changes).length > 1) update.push(changes);
    }

    if (create.length) await combat.createEmbeddedDocuments("Combatant", create);
    if (update.length) await combat.updateEmbeddedDocuments("Combatant", update);

    const combatUpdate = {};
    // The native Combat round now advances only through Foundry's own API.
    // OP2 phase navigation is bridged separately; never assign Combat.round here.
    if (combat.turn !== 0) combatUpdate.turn = 0;
    if (Object.keys(combatUpdate).length) await combat.update(combatUpdate);

    // Scene round edits made through OP2 controls also reach the native mirror.
    // The native Next Round wrapper temporarily suppresses this path while it
    // advances OP2 internally, preventing a duplicate Combat round transition.
    if (!NATIVE_ROUND_ADVANCE_PENDING.has(scene)) {
      await synchronizeMirrorRound(scene, combat);
    }

    // Keep background synchronization passive except for the mirrored round
    // clock, which must follow the Action Scene through Foundry's native API.
    return combat;
  } catch (error) {
    console.error(MODULE_ID + " | falha ao sincronizar Combat/Combatants", error);
    ui.notifications?.error("Paranormal Action Tracker: não foi possível atualizar o espelho do combate nativo. Consulte o console.");
    return null;
  }
}

export async function syncCombatMirror() {
  if (!game.user?.isGM || game.system?.id !== SYSTEM_ID) return null;
  if (syncPromise) {
    pending = true;
    return syncPromise;
  }

  // Coalesce concurrent Actor, Canvas and tracker updates, but make every
  // caller await the final pass instead of returning while a mirror is stale.
  const currentSync = (async () => {
    let result = null;
    do {
      pending = false;
      result = await syncCombatMirrorPass();
    } while (pending);
    return result;
  })();
  syncPromise = currentSync;

  try {
    return await currentSync;
  } finally {
    if (syncPromise === currentSync) syncPromise = null;
  }
}

function hasRelevantCombatSceneChange(changes) {
  if (!changes || typeof changes !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(changes, "scene")) return true;
  return Boolean(changes.scene);
}

function hasRelevantSceneChange(changes) {
  const paths = [
    "name", "system.ativa", "system.tipo", "system.rodada", "system.fase",
    "system.participantes", "system.agiram"
  ];
  return paths.some(path => {
    if (!changes || typeof changes !== "object") return false;
    if (Object.prototype.hasOwnProperty.call(changes, path)) return true;
    let value = changes;
    for (const part of path.split(".")) {
      if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) return false;
      value = value[part];
    }
    return true;
  });
}

export function registerCombatMirror() {
  installMirrorTurnEventGuard();
  installMirrorEndCombatSceneSync();
  // Keep one native Combat entry for every active Action Scene, regardless of
  // which tracker view is selected for that Combat. Native CombatTracker then
  // lists OP2 mirrors beside ordinary native encounters.
  // The Action Scene changes frequently; only represented fields schedule a sync.
  Hooks.once("ready", async () => {
    // Do not wrap OP2 methods unless Foundry exposes both native round APIs.
    // A partial bridge would let the Scene advance while its native clock stays behind.
    if (installCombatRoundBridge()) installOP2RoundBridge();
    await syncCombatMirror();
  });
  // The Canvas Scene may not be ready during the initial ready hook. Re-sync
  // once its TokenDocuments are available so Actor-UUID participants inherit
  // the same placed-token texture and tokenId as native Combatants.
  Hooks.on("canvasReady", () => {
    if (activeActionScene()) void syncCombatMirror();
  });
  Hooks.on("updateActor", (actor, changes) => {
    if (actor?.type === "cena-acao") {
      if (!hasRelevantSceneChange(changes)) return;
      void syncCombatMirror();
      return;
    }

    // A downed-state change affects available actions, not turn membership.
    // Keep the mirrored Combatant synchronized without removing its turn or
    // completing the round on the character's behalf.
    if (actor?.type !== "personagem") return;
    const downedChanged = Object.prototype.hasOwnProperty.call(changes ?? {}, "system.estado.perseguicao.derrubado")
      || Object.prototype.hasOwnProperty.call(changes?.system?.estado?.perseguicao ?? {}, "derrubado");
    if (!downedChanged) return;

    const scene = activeActionScene();
    if (scene?.system?.tipo !== "perseguicao") return;
    const isParticipant = (scene.system.participantes ?? []).some(uuid =>
      resolveParticipant(uuid)?.uuid === actor.uuid
    );
    if (!isParticipant) return;

    void syncCombatMirror();
  });
  Hooks.on("createActor", actor => {
    if (actor?.type === "cena-acao") void syncCombatMirror();
  });
  Hooks.on("deleteActor", actor => {
    if (actor?.type === "cena-acao") void syncCombatMirror();
  });
  Hooks.on("deleteCombat", combat => {
    void endActionSceneForDeletedMirror(combat).catch(error => {
      console.error(MODULE_ID + " | falha ao encerrar a Cena de Ação pelo menu nativo do Combat Tracker.", error);
    });
  });
  Hooks.on("updateCombat", (combat, changes) => {
    if (combat?.getFlag?.(MODULE_ID, "source") !== "action-scene-mirror") return;
    if (!hasRelevantCombatSceneChange(changes)) return;
    if (combat.getFlag(MODULE_ID, "sceneLinkChoiceMade")) return;
    void combat.setFlag(MODULE_ID, "sceneLinkChoiceMade", true);
  });
}
/**
 * Pull visibility/defeated toggles made from the native Combat Tracker back into
 * the Action Scene flags before returning to OP2 mode.
 */
export async function importNativeParticipantStates(scene = activeActionScene()) {
  if (!game.user?.isGM || game.system?.id !== SYSTEM_ID) return;
  if (!scene) return;
  const combat = await findMirror(scene);
  if (!combat) return;

  let states = scene.getFlag(MODULE_ID, "participantStates") ?? {};
  let changed = false;
  for (const combatant of combat.combatants) {
    const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
    if (!uuid || !(scene.system.participantes ?? []).includes(uuid)) continue;
    const current = readParticipantState(states, uuid);
    const next = {
      hidden: Boolean(combatant.hidden),
      defeated: Boolean(combatant.defeated)
    };
    if (current.hidden !== next.hidden || current.defeated !== next.defeated) {
      states = writeParticipantState(states, uuid, next);
      changed = true;
    }
  }
  if (changed) await scene.setFlag(MODULE_ID, "participantStates", states);
}

/**
 * Resolve the native mirror Combatant for an OP2 participant. In OP2 mode the
 * mirror is created inactive; it is only activated when the GM switches to the
 * regular Foundry Combat Tracker.
 */
export async function getMirrorCombatant(scene, participantUuid) {
  if (!scene || !participantUuid) return null;
  // Lookup only. Never build or synchronize an entire Combat just to service
  // one participant button while the OP2 tracker is active.
  const combat = await findMirror(scene);
  return combat?.combatants.find(combatant =>
    combatant.getFlag(MODULE_ID, "participantUuid") === participantUuid
  ) ?? null;
}

/** Persist the native Combatant visibility/defeated state alongside the Action Scene. */
export async function saveMirrorCombatantState(scene, combatant) {
  if (!scene || !combatant) return;
  const participantUuid = combatant.getFlag(MODULE_ID, "participantUuid");
  if (!participantUuid || !(scene.system.participantes ?? []).includes(participantUuid)) return;

  const allStates = writeParticipantState(
    scene.getFlag(MODULE_ID, "participantStates") ?? {},
    participantUuid,
    {
      hidden: Boolean(combatant.hidden),
      defeated: Boolean(combatant.defeated ?? combatant.isDefeated)
    }
  );
  await scene.setFlag(MODULE_ID, "participantStates", allStates);
}

