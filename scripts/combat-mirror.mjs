import {
  readParticipantState, writeParticipantState
} from "./participant-states.mjs";
const MODULE_ID = "paranormal-action-tracker";
const SYSTEM_ID = "ordem-paranormal-2e";
const SCENE_CLOCK_STEPS = Object.freeze({
  combate: ["geral", "distancia", "corpo"],
  furtividade: ["personagens", "criaturas"]
});
const ACTION_SCENE_LIFECYCLES = new Map();
const ACTIVE_SCENE_TYPES = new Set();

/**
 * Register the Active Effect clock for an Action Scene type.
 * rounds/turns opt out of the corresponding expiry events, while
 * getTurnParticipantUuid resolves the real Combatant whose turn is active.
 */
export function registerActionSceneLifecycle(type, adapter = {}) {
  if (typeof type !== "string" || !type.trim()) {
    throw new TypeError("O tipo da Cena de Ação precisa ser uma string não vazia.");
  }
  if (typeof adapter.getTurnParticipantUuid !== "undefined" && typeof adapter.getTurnParticipantUuid !== "function") {
    throw new TypeError("getTurnParticipantUuid precisa ser uma função.");
  }
  ACTION_SCENE_LIFECYCLES.set(type, {
    rounds: adapter.rounds !== false,
    turns: adapter.turns !== false,
    getTurnParticipantUuid: adapter.getTurnParticipantUuid ?? currentSceneTurnParticipantUuid
  });
  ACTIVE_SCENE_TYPES.add(type);
}

// Existing Vigilância scenes use the same core Active Effect clock.
// Future Action Scene types can register a custom turn resolver here.
for (const type of ["combate", "perseguicao", "furtividade"]) {
  registerActionSceneLifecycle(type);
}

export function hasActionSceneLifecycle(type) {
  return ACTION_SCENE_LIFECYCLES.has(type);
}

function isPhaseClockMarker(combatant) {
  return combatant?.getFlag?.(MODULE_ID, "phaseClockMarker") === true
    || combatant?.flags?.[MODULE_ID]?.phaseClockMarker === true;
}

function scenePhaseGroups(scene, participants) {
  const uuids = participants.map(({ uuid }) => uuid);
  const participantSet = new Set(uuids);
  const type = scene?.system?.tipo;
  const keys = SCENE_CLOCK_STEPS[type] ?? [];
  const groups = Object.fromEntries(keys.map(key => [key, []]));

  if (type === "combate") {
    const saved = scene.getFlag?.(MODULE_ID, "phaseLayout");
    if (saved?.phases && Number(saved.round) === (Number(scene.system?.rodada) || 0)) {
      for (const key of keys) {
        groups[key] = (Array.isArray(saved.phases[key]) ? saved.phases[key] : [])
          .filter(uuid => participantSet.has(uuid));
      }
    } else {
      for (const action of scene.system?.agiram ?? []) {
        if (groups[action?.fase] && participantSet.has(action.ator) && !groups[action.fase].includes(action.ator)) {
          groups[action.fase].push(action.ator);
        }
      }
    }
    const placed = new Set(keys.flatMap(key => groups[key]));
    for (const uuid of uuids) if (!placed.has(uuid)) groups.geral.push(uuid);
    return groups;
  }

  if (type === "furtividade") {
    groups.personagens = participants
      .filter(({ actor }) => actor?.type === "personagem")
      .map(({ uuid }) => uuid);
    groups.criaturas = participants
      .filter(({ actor }) => actor?.type === "npc")
      .map(({ uuid }) => uuid);
    const placed = new Set([...groups.personagens, ...groups.criaturas]);
    const fallback = groups[scene.system?.fase] ? scene.system.fase : "personagens";
    for (const uuid of uuids) if (!placed.has(uuid)) groups[fallback].push(uuid);
    return groups;
  }

  return groups;
}

function orderedSceneParticipantUuids(scene, participants) {
  const uuids = participants.map(({ uuid }) => uuid);
  if (scene?.system?.tipo === "perseguicao") return uuids;
  const groups = scenePhaseGroups(scene, participants);
  const ordered = (SCENE_CLOCK_STEPS[scene?.system?.tipo] ?? [])
    .flatMap(key => groups[key] ?? []);
  const seen = new Set(ordered);
  for (const uuid of uuids) if (!seen.has(uuid)) ordered.push(uuid);
  return ordered;
}

function activeScenePhaseParticipantUuids(scene, participants, orderedUuids) {
  if (scene?.system?.tipo === "perseguicao") return orderedUuids;
  const groups = scenePhaseGroups(scene, participants);
  const phase = String(scene?.system?.fase ?? "");
  return groups[phase] ?? orderedUuids;
}

function currentSceneTurnParticipantUuid(scene, participants, orderedUuids) {
  const activeUuids = new Set(activeScenePhaseParticipantUuids(scene, participants, orderedUuids));
  const acted = new Set((scene.system?.agiram ?? [])
    .filter(entry => scene.system?.tipo !== "perseguicao" || !entry?.fase)
    .map(entry => entry.ator));
  const next = orderedUuids.find(uuid => activeUuids.has(uuid) && !acted.has(uuid));
  if (next) return next;

  // Chase keeps a final participant selected when the whole round has acted.
  if (scene.system?.tipo === "perseguicao") return orderedUuids.at(-1) ?? null;
  // Empty phases and phases whose participants already acted have no active
  // Combatant. Never borrow a turn from a different phase as a placeholder.
  return null;
}

function currentSceneTurnIndex(scene, combat, participants, orderedUuids) {
  const turns = Array.isArray(combat?.turns) ? combat.turns : [];
  if (!turns.length) return null;
  const lifecycle = ACTION_SCENE_LIFECYCLES.get(scene?.system?.tipo);
  const currentUuid = lifecycle?.getTurnParticipantUuid
    ? lifecycle.getTurnParticipantUuid(scene, participants, orderedUuids)
    : currentSceneTurnParticipantUuid(scene, participants, orderedUuids);
  if (!currentUuid) return null;
  const index = turns.findIndex(combatant =>
    combatant.getFlag?.(MODULE_ID, "participantUuid") === currentUuid
  );
  return index >= 0 ? index : null;
}

let syncPromise = null;
let pending = false;
const intentionalMirrorDeletes = new WeakSet();

async function refreshMirrorActiveEffects(combat, event) {
  if (!combat || !event) return;
  const ActiveEffectClass = CONFIG.ActiveEffect?.documentClass ?? globalThis.ActiveEffect;
  const registry = ActiveEffectClass?.registry;
  if (typeof registry?.refresh !== "function") return;
  try {
    await registry.refresh(event, { combat });
  } catch (error) {
    console.warn(MODULE_ID + " | falha ao processar o ciclo de Active Effects do Combat espelhado.", {
      combatId: combat.id,
      event,
      error
    });
  }
}

async function anchorUnboundSceneEffects(scene, combat) {
  const ActiveEffectClass = CONFIG.ActiveEffect?.documentClass ?? globalThis.ActiveEffect;
  const registry = ActiveEffectClass?.registry;
  if (!scene || !combat || !registry || typeof ActiveEffectClass?.getEffectStart !== "function") return;

  const participantActorUuids = new Set(
    (scene.system?.participantes ?? [])
      .map(resolveParticipant)
      .map(actor => actor?.uuid)
      .filter(Boolean)
  );
  if (!participantActorUuids.size) return;

  const start = ActiveEffectClass.getEffectStart(combat);
  const updates = [];
  for (const effect of registry) {
    if (
      !participantActorUuids.has(effect.actor?.uuid) ||
      !["rounds", "turns"].includes(effect.duration?.units) ||
      effect.duration?.expired ||
      effect.start?.combat
    ) continue;
    updates.push(effect.update({ start }));
  }
  if (updates.length) await Promise.all(updates);
}
const endingActionScenes = new WeakMap();

const AUTO_ADVANCING_PURSUIT_SCENES = new WeakSet();

function activeActionScene() {
  return game.actors?.find(actor =>
    actor.type === "cena-acao" &&
    ACTIVE_SCENE_TYPES.has(actor.system?.tipo) &&
    actor.system?.ativa
  ) ?? null;
}

function isActionSceneParticipantEffect(effect, scene) {
  if (!effect || !scene) return false;
  const parent = effect.parent;
  const targetActor = effect.actor
    ?? parent?.actor
    ?? (parent?.documentName === "Actor" ? parent : null);
  const parentUuid = parent?.uuid;
  if (!parentUuid && !targetActor?.uuid) return false;

  return (scene.system?.participantes ?? []).some(uuid => {
    try {
      const document = fromUuidSync(uuid);
      const actor = document?.actor ?? document;
      return document?.uuid === parentUuid
        || actor?.uuid === targetActor?.uuid
        || document?.uuid === targetActor?.uuid;
    } catch (_) {
      return false;
    }
  });
}

function prepareActionSceneActiveEffect(effect) {
  const duration = effect?.duration ?? effect?._source?.duration;
  if (
    !["rounds", "turns"].includes(duration?.units) ||
    duration?.value === null ||
    duration?.value === undefined ||
    !Number.isFinite(Number(duration.value))
  ) return;

  const scene = activeActionScene();
  if (!scene || !isActionSceneParticipantEffect(effect, scene)) return;

  const combat = game.combats?.find(candidate =>
    candidate.getFlag?.(MODULE_ID, "source") === "action-scene-mirror" &&
    candidate.getFlag?.(MODULE_ID, "sourceSceneUuid") === scene.uuid
  );
  if (!combat) return;

  // When a different native Combat is explicitly selected, preserve its
  // normal Foundry duration context. The mirror is used only for its own scene.
  const selected = ui?.combat?._patDisplayedCombat
    ?? ui?.combat?.viewed
    ?? game?.combat
    ?? null;
  if (selected?.id && selected.id !== combat.id && selected.getFlag?.(MODULE_ID, "source") !== "action-scene-mirror") {
    return;
  }

  const ActiveEffectClass = CONFIG.ActiveEffect?.documentClass ?? globalThis.ActiveEffect;
  const start = ActiveEffectClass?.getEffectStart?.(combat);
  if (start) effect.updateSource({ start });
}

async function advanceCompletedPursuitRound(scene) {
  if (
    !game.user?.isGM ||
    scene?.system?.tipo !== "perseguicao" ||
    !scene.system.ativa ||
    AUTO_ADVANCING_PURSUIT_SCENES.has(scene)
  ) return false;

  // Every actor in the Action Scene has an individual Chase turn, including
  // NPCs and downed characters. Being unable to use a particular action does
  // not remove that actor from the Combat turn order.
  const participants = [...new Set(scene.system.participantes ?? [])]
    .filter(uuid => Boolean(resolveParticipant(uuid)));
  if (!participants.length) return false;

  const acted = new Set((scene.system.agiram ?? [])
    .filter(entry => !entry?.fase)
    .map(entry => entry.ator));
  if (!participants.every(uuid => acted.has(uuid))) return false;

  const advanceScene = game.op2?.avancarCena;
  if (typeof advanceScene !== "function") {
    console.warn(MODULE_ID + " | não foi possível encerrar automaticamente a rodada da Perseguição: avancarCena indisponível.");
    return false;
  }

  AUTO_ADVANCING_PURSUIT_SCENES.add(scene);
  try {
    // Let OP2 execute its own end-of-round consequences, cards, cuts and
    // participant resets. The mirror then publishes the new native round.
    await advanceScene(scene);
    return true;
  } catch (error) {
    console.error(MODULE_ID + " | falha ao encerrar a rodada da Perseguição após a última ação.", error);
    return false;
  } finally {
    AUTO_ADVANCING_PURSUIT_SCENES.delete(scene);
  }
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

function combatantDataFor(scene, uuid, actor, round, initiative = 0) {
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
    : canvas?.tokens?.placeables?.find(candidate =>
        candidate.actor?.uuid === actor?.uuid ||
        candidate.document?.actorId === actor?.id
      )?.document ?? null;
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
    // Combat and Stealth use shared phase turns, represented by hidden marker
    // Combatants. In Chase each real participant has an individual native turn.
    initiative,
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
      await combat.setFlag(MODULE_ID, "activeEffectLifecycleStarted", false);
      continue;
    }

    // system.op2.encerrarCenaAcao() only sets system.ativa=false; it does not
    // call Combat.endCombat(). Complete the native ActiveEffect lifecycle
    // before deleting the compatibility mirror.
    if (hasCombatants && combat.getFlag(MODULE_ID, "activeEffectLifecycleStarted") !== false) {
      await refreshMirrorActiveEffects(combat, "combatEnd");
      await combat.setFlag(MODULE_ID, "activeEffectLifecycleStarted", false);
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

    // An inactive OP2 mirror does not enter Foundry's own end-combat lifecycle.
    // Active native encounters already receive this event from Foundry.
    if (sceneUuid && hadCombatants && isEmpty && game.user?.isGM) {
      if (!wasActive) await refreshMirrorActiveEffects(this, "combatEnd");
      await this.setFlag(MODULE_ID, "activeEffectLifecycleStarted", false);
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
  if (combat.getFlag(MODULE_ID, "activeEffectLifecycleStarted") !== false) {
    await refreshMirrorActiveEffects(combat, "combatEnd");
  }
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
        sceneLinkChoiceMade: false,
        activeEffectLifecycleStarted: false
      }
    }
  });
  if (!combat) return null;

  try {
    await combat.createEmbeddedDocuments(
      "Combatant",
      participantData.map(({ data }) => data)
    );
    const participants = participantData.map(({ uuid, actor }) => ({ uuid, actor }));
    const orderedUuids = orderedSceneParticipantUuids(scene, participants);
    const turn = currentSceneTurnIndex(scene, combat, participants, orderedUuids);
    if (turn !== null && combat.turn !== turn) await combat.update({ turn });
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
    const orderedParticipantUuids = orderedSceneParticipantUuids(scene, participants);
    const initiativeByUuid = new Map(
      orderedParticipantUuids.map((uuid, index) => [uuid, orderedParticipantUuids.length - index])
    );
    const participantData = participants.map(({ uuid, actor }) => ({
      uuid,
      actor,
      data: combatantDataFor(scene, uuid, actor, round, initiativeByUuid.get(uuid) ?? 0)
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
    const created = !combat;
    if (!combat) {
      combat = await createMirror(scene, participantData);
      if (!combat) return;
    }

    const lifecycle = ACTION_SCENE_LIFECYCLES.get(scene.system?.tipo) ?? {
      rounds: true,
      turns: true,
      getTurnParticipantUuid: currentSceneTurnParticipantUuid
    };
    // An unmarked legacy mirror is assumed to be in progress after reload.
    // New mirrors and deliberate restarts, however, must receive combatStart.
    const lifecycleFlag = combat.getFlag(MODULE_ID, "activeEffectLifecycleStarted");
    const preparedForRestart = scene.getFlag?.(MODULE_ID, "preparedForRestart") === true;
    const lifecycleStarted = lifecycleFlag === true || (
      lifecycleFlag === undefined && !created && !preparedForRestart
    );
    if (lifecycleFlag === undefined && lifecycleStarted) {
      await combat.setFlag(MODULE_ID, "activeEffectLifecycleStarted", true);
    }

    const previousRound = Math.max(1, Number(combat.round) || 1);
    const previousTurnUuid = combat.combatant?.getFlag?.(MODULE_ID, "participantUuid") ?? null;
    const nextTurnUuid = lifecycle.getTurnParticipantUuid(
      scene,
      participants,
      orderedParticipantUuids
    );
    const roundChanged = lifecycleStarted && lifecycle.rounds && previousRound !== round;
    const turnChanged = lifecycleStarted && lifecycle.turns && (
      roundChanged || previousTurnUuid !== nextTurnUuid
    );

    // The native Foundry lifecycle handles active Combats. Inactive mirrors
    // need the same events dispatched explicitly before changing their clock.
    if (!combat.active && turnChanged && previousTurnUuid) {
      await refreshMirrorActiveEffects(combat, "turnEnd");
    }
    if (!combat.active && roundChanged) {
      await refreshMirrorActiveEffects(combat, "roundEnd");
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
      compare("initiative", data.initiative);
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

    const turn = currentSceneTurnIndex(scene, combat, participants, orderedParticipantUuids);
    const combatUpdate = {};
    // OP2 remains the authoritative round source. The selected native turn is
    // always a real participant; empty phases have no turn.
    if (combat.round !== round) combatUpdate.round = round;
    if (combat.turn !== turn) combatUpdate.turn = turn;
    if (Object.keys(combatUpdate).length) await combat.update(combatUpdate);

    if (!combat.active) {
      if (!lifecycleStarted) {
        await anchorUnboundSceneEffects(scene, combat);
        await refreshMirrorActiveEffects(combat, "combatStart");
        if (lifecycle.rounds) await refreshMirrorActiveEffects(combat, "roundStart");
        if (lifecycle.turns && nextTurnUuid) {
          await refreshMirrorActiveEffects(combat, "turnStart");
        }
      } else {
        if (roundChanged && lifecycle.rounds) {
          await refreshMirrorActiveEffects(combat, "roundStart");
        }
        if (turnChanged && nextTurnUuid) {
          await refreshMirrorActiveEffects(combat, "turnStart");
        }
      }
    }
    if (!lifecycleStarted) {
      await combat.setFlag(MODULE_ID, "activeEffectLifecycleStarted", true);
    }

    // Keep background synchronization passive. The explicit native-mode
    // switch activates this returned Combat after selecting native mode.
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
  installMirrorEndCombatSceneSync();
  Hooks.on("preCreateActiveEffect", prepareActionSceneActiveEffect);
  // Keep one native Combat entry for every active Action Scene, regardless of
  // which tracker view is selected for that Combat. Native CombatTracker then
  // lists OP2 mirrors beside ordinary native encounters.
  // The Action Scene changes frequently; only represented fields schedule a sync.
  Hooks.once("ready", () => void syncCombatMirror());
  // The Canvas Scene may not be ready during the initial ready hook. Re-sync
  // once its TokenDocuments are available so Actor-UUID participants inherit
  // the same placed-token texture and tokenId as native Combatants.
  Hooks.on("canvasReady", () => {
    if (activeActionScene()) void syncCombatMirror();
  });
  Hooks.on("updateActor", (actor, changes) => {
    if (actor?.type === "cena-acao") {
      if (!hasRelevantSceneChange(changes)) return;
      void (async () => {
        const agiramChanged = Object.prototype.hasOwnProperty.call(changes ?? {}, "system.agiram")
          || Object.prototype.hasOwnProperty.call(changes?.system ?? {}, "agiram");
        if (agiramChanged && actor.system?.tipo === "perseguicao") {
          await advanceCompletedPursuitRound(actor);
        }
        await syncCombatMirror();
      })();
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

