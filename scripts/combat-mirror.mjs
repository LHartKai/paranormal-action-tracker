import {
  readParticipantState, writeParticipantState
} from "./participant-states.mjs";
const MODULE_ID = "paranormal-action-tracker";
const SYSTEM_ID = "ordem-paranormal-2e";
const SCENE_CLOCK_STEPS = Object.freeze({
  combate: [
    { key: "geral", label: "Geral" },
    { key: "distancia", label: "Ataques à Distância" },
    { key: "corpo", label: "Corpo a Corpo" }
  ],
  furtividade: [
    { key: "personagens", label: "Personagens" },
    { key: "criaturas", label: "Criaturas" }
  ],
});
const ACTIVE_SCENE_TYPES = new Set([...Object.keys(SCENE_CLOCK_STEPS), "perseguicao"]);

function sceneClockSteps(scene) {
  const configured = SCENE_CLOCK_STEPS[scene?.system?.tipo];
  if (configured?.length) return configured;

  // Keep unknown future Action Scene types representable as one native step
  // instead of silently borrowing Combat's three-phase clock.
  const phaseKey = String(scene?.system?.fase ?? "");
  return [{ key: phaseKey, label: phaseKey || "Rodada" }];
}

function phaseClockValues(scene, orderedParticipantUuids = []) {
  const round = Math.max(0, Number(scene?.system?.rodada) || 0);
  if (!scene?.system?.ativa || round <= 0) return { round: 0, turn: null };

  // Chase uses the real participant Combatants as individual native turns.
  // The next unacted participant is the current turn; after the last action,
  // the system advances the Action Scene round and resets this index to zero.
  if (scene.system.tipo === "perseguicao") {
    const acted = new Set((scene.system.agiram ?? [])
      .filter(entry => !entry?.fase)
      .map(entry => entry.ator));
    if (!orderedParticipantUuids.length) return { round, turn: null };
    const nextTurn = orderedParticipantUuids.findIndex(uuid => !acted.has(uuid));
    return {
      round,
      turn: nextTurn >= 0 ? nextTurn : orderedParticipantUuids.length - 1
    };
  }

  const phaseKey = String(scene.system.fase ?? "");
  const steps = sceneClockSteps(scene);
  const phaseIndex = steps.findIndex(step => step.key === phaseKey);
  return { round, turn: phaseIndex >= 0 ? phaseIndex : 0 };
}

function phaseClockCombatantData(scene) {
  // Chase has no shared phase turn: its real participants are the turns.
  if (scene?.system?.tipo === "perseguicao") return [];

  const sceneType = scene?.system?.tipo ?? "combate";
  const steps = sceneClockSteps(scene);
  return steps.map((step, index) => ({
    name: sceneType === "perseguicao"
      ? "Rodada — Perseguição"
      : "Fase — " + step.label,
    img: "icons/svg/d20.svg",
    initiative: steps.length - index,
    hidden: true,
    roundJoined: Math.max(1, Number(scene?.system?.rodada) || 1),
    type: "base",
    flags: {
      [MODULE_ID]: {
        phaseClockMarker: true,
        sceneType,
        phaseKey: step.key,
        source: "phase-clock"
      }
    }
  }));
}

function isPhaseClockMarker(combatant) {
  return combatant?.getFlag?.(MODULE_ID, "phaseClockMarker") === true
    || combatant?.flags?.[MODULE_ID]?.phaseClockMarker === true;
}

function phaseClockMarkerKey(combatant) {
  const sceneType = combatant?.getFlag?.(MODULE_ID, "sceneType")
    ?? combatant?.flags?.[MODULE_ID]?.sceneType
    ?? "combate";
  const phaseKey = combatant?.getFlag?.(MODULE_ID, "phaseKey")
    ?? combatant?.flags?.[MODULE_ID]?.phaseKey
    ?? "";
  return `${sceneType}:${phaseKey}`;
}

function phaseClockDataKey(data) {
  const flags = data.flags[MODULE_ID];
  return `${flags.sceneType}:${flags.phaseKey ?? ""}`;
}
let syncing = false;
let pending = false;
const intentionalMirrorDeletes = new WeakSet();
const endingActionScenes = new WeakMap();

const AUTO_ADVANCING_PURSUIT_SCENES = new WeakSet();

function activeActionScene() {
  return game.actors?.find(actor =>
    actor.type === "cena-acao" &&
    ACTIVE_SCENE_TYPES.has(actor.system?.tipo) &&
    actor.system?.ativa
  ) ?? null;
}

function isAuthoritativeGM() {
  const activeGM = game.users?.activeGM;
  return Boolean(game.user?.isGM && (!activeGM || activeGM.id === game.user.id));
}

function sharedPhaseKeyForHistory(combat, history, sceneType) {
  const combatantId = history?.combatantId;
  if (!combatantId) return "";
  const marker = combat.combatants?.get?.(combatantId);
  if (!isPhaseClockMarker(marker)) return "";
  const markerSceneType = marker.getFlag?.(MODULE_ID, "sceneType")
    ?? marker.flags?.[MODULE_ID]?.sceneType;
  if (markerSceneType !== sceneType) return "";
  return marker.getFlag?.(MODULE_ID, "phaseKey")
    ?? marker.flags?.[MODULE_ID]?.phaseKey
    ?? "";
}

function actorsForSharedPhase(scene, phaseKey, round) {
  const participants = [...new Set(scene.system?.participantes ?? [])];
  const participantSet = new Set(participants);
  let uuids = [];

  if (scene.system?.tipo === "combate") {
    const saved = scene.getFlag?.(MODULE_ID, "phaseLayout");
    const savedRound = Number(saved?.round);
    if (saved?.phases && savedRound === Number(round)) {
      uuids = Array.isArray(saved.phases[phaseKey])
        ? saved.phases[phaseKey].filter(uuid => participantSet.has(uuid))
        : [];
    } else if (phaseKey === "geral") {
      // Without a layout for this round, participants start together in Geral.
      uuids = participants;
    }
  } else if (scene.system?.tipo === "furtividade") {
    const actorType = phaseKey === "personagens"
      ? "personagem"
      : phaseKey === "criaturas"
        ? "npc"
        : null;
    if (actorType) {
      uuids = participants.filter(uuid => resolveParticipant(uuid)?.type === actorType);
    }
  }

  return new Set(
    uuids
      .map(resolveParticipant)
      .filter(actor => actor && typeof actor === "object")
  );
}

async function refreshSharedPhaseEffectEvents(combat, prior, current) {
  if (!isAuthoritativeGM() || !isMirrorCombat(combat)) return;

  const scene = actionSceneForCombat(combat);
  if (!scene || !["combate", "furtividade"].includes(scene.system?.tipo)) return;

  const priorPhase = sharedPhaseKeyForHistory(combat, prior, scene.system.tipo);
  const currentPhase = sharedPhaseKeyForHistory(combat, current, scene.system.tipo);
  if (!priorPhase && !currentPhase) return;

  const registry = foundry.documents?.ActiveEffect?.registry;
  if (typeof registry?.refresh !== "function") {
    console.warn(MODULE_ID + " | ActiveEffectRegistry.refresh indisponível; não foi possível atualizar efeitos por turno coletivo.");
    return;
  }

  // A phase marker has no Actor of its own. Treat the actors assigned to that
  // phase as the collective turn owner for Active Effect expiry events.
  if (priorPhase) {
    const actors = actorsForSharedPhase(scene, priorPhase, prior?.round);
    if (actors.size) await registry.refresh("turnEnd", { actors, combat });
  }

  if (currentPhase) {
    const actors = actorsForSharedPhase(scene, currentPhase, current?.round);
    if (actors.size) await registry.refresh("turnStart", { actors, combat });
  }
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

function combatantDataFor(scene, uuid, actor, round, initiative = null) {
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
      continue;
    }

    // system.op2.encerrarCenaAcao() only sets system.ativa=false; it does not
    // call Combat.endCombat(). Delete the compatibility mirror entirely so
    // the ended encounter disappears from both OP2 and the native tracker.
    // A deliberate round-one rewind is preserved above by preparedForRestart.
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
  // Mirrors are unlinked by default, just like newly-created native Combats.
  // Native CombatTracker can therefore list them from any viewed Scene. Token
  // Combatants still retain their own Scene/Token references where available.
  // Create the parent first, then attach participant rows and the native
  // turn markers appropriate to this Action Scene type.
  const orderedParticipantUuids = participantData
    .filter(({ data }) => Number.isFinite(data.initiative))
    .map(({ uuid }) => uuid);
  const clock = phaseClockValues(scene, orderedParticipantUuids);
  const combat = await Combat.create({
    name: scene.name + " — OP2",
    type: "base",
    active: false,
    // Start uninitialized; the native round/turn lifecycle is published
    // only after the corresponding phase/participant Combatants exist.
    round: 0,
    turn: null,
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
      [
        ...participantData.map(({ data }) => data),
        ...phaseClockCombatantData(scene)
      ]
    );

    // Publish the first real OP2 round/turn only after the turn Combatants
    // have been created. This invokes Foundry's native lifecycle pipeline.
    await combat.update({ round: clock.round, turn: clock.turn });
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
export async function syncCombatMirror() {
  if (!game.user?.isGM || game.system?.id !== SYSTEM_ID) return null;
  if (syncing) {
    pending = true;
    return;
  }

  syncing = true;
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
    const pursuitParticipantUuids = scene.system.tipo === "perseguicao"
      ? participants.map(({ uuid }) => uuid)
      : [];
    const participantData = participants.map(({ uuid, actor }) => {
      const pursuitIndex = pursuitParticipantUuids.indexOf(uuid);
      const initiative = pursuitIndex >= 0
        ? pursuitParticipantUuids.length - pursuitIndex
        : null;
      return {
        uuid,
        actor,
        data: combatantDataFor(scene, uuid, actor, round, initiative)
      };
    });
    const orderedParticipantUuids = pursuitParticipantUuids;
    const clock = phaseClockValues(scene, orderedParticipantUuids);
    const desiredPhaseMarkerData = phaseClockCombatantData(scene);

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
    } else {
      // Older releases linked mirrors automatically to the canvas Scene.
      // Migrate those legacy links once; after this marker is set, the native
      // Link/Unlink Viewed Scene menu is fully user-controlled.
      if (!combat.getFlag(MODULE_ID, "sceneLinkChoiceMade") && combat.scene) {
        await combat.update({ scene: null });
        await combat.setFlag(MODULE_ID, "sceneLinkChoiceMade", true);
      }

      const existing = [...combat.combatants];
      const phaseMarkers = existing.filter(isPhaseClockMarker);
      const desiredMarkerKeys = new Set(desiredPhaseMarkerData.map(phaseClockDataKey));
      const markersByKey = new Map();
      const obsoletePhaseMarkers = [];

      // Migrate old Combat-only markers and remove duplicates or markers from a
      // different scene type. Furtividade and Perseguição must never inherit
      // stale Combat phase entries.
      for (const marker of phaseMarkers) {
        const key = phaseClockMarkerKey(marker);
        if (!desiredMarkerKeys.has(key) || markersByKey.has(key)) {
          obsoletePhaseMarkers.push(marker);
        } else {
          markersByKey.set(key, marker);
        }
      }
      if (obsoletePhaseMarkers.length) {
        await combat.deleteEmbeddedDocuments(
          "Combatant",
          obsoletePhaseMarkers.map(marker => marker.id)
        );
      }
      const missingPhaseMarkers = desiredPhaseMarkerData.filter(marker =>
        !markersByKey.has(phaseClockDataKey(marker))
      );
      const byUuid = new Map();
      for (const combatant of existing) {
        const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
        if (uuid) byUuid.set(uuid, combatant);
      }

      const wanted = new Set(participantUuids);
      const stale = existing.filter(combatant => {
        const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
        return uuid && !wanted.has(uuid);
      });
      if (stale.length) {
        await combat.deleteEmbeddedDocuments("Combatant", stale.map(combatant => combatant.id));
      }

      const create = [...missingPhaseMarkers];
      const update = [];
      for (const { uuid, data } of participantData) {
        const current = byUuid.get(uuid);
        if (!current) {
          create.push(data);
          continue;
        }

        // Build a sparse update only for fields that actually changed. Rewriting
        // every Combatant on each Scene update causes unnecessary database work,
        // hook cascades, and tracker refreshes.
        const changes = { _id: current.id };
        const compare = (field, value) => {
          if (current[field] !== value) changes[field] = value;
        };
        compare("name", data.name);
        compare("img", data.img);
        compare("hidden", data.hidden);
        compare("defeated", data.defeated);
        // Shared-phase scenes keep real participants outside the native turn
        // order; Chase participants keep their own unique native initiatives.
        compare("initiative", data.initiative ?? null);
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

      // Keep the technical turn markers in the exact order and shape expected
      // for this scene type. Existing legacy Combat markers are upgraded in place.
      const currentMarkers = [...combat.combatants].filter(isPhaseClockMarker);
      const targetMarkerData = new Map(
        desiredPhaseMarkerData.map(marker => [phaseClockDataKey(marker), marker])
      );
      const markerUpdates = currentMarkers.flatMap(marker => {
        const expected = targetMarkerData.get(phaseClockMarkerKey(marker));
        if (!expected) return [];
        const changes = { _id: marker.id };
        for (const field of ["name", "img", "initiative", "hidden", "roundJoined", "type"]) {
          if (marker[field] !== expected[field]) changes[field] = expected[field];
        }
        const expectedFlags = expected.flags[MODULE_ID];
        for (const flag of ["phaseClockMarker", "sceneType", "phaseKey", "source"]) {
          const currentValue = marker.getFlag(MODULE_ID, flag);
          const expectedValue = expectedFlags[flag];
          if (currentValue !== expectedValue) {
            changes[`flags.${MODULE_ID}.${flag}`] = expectedValue;
          }
        }
        return Object.keys(changes).length > 1 ? [changes] : [];
      });
      if (markerUpdates.length) await combat.updateEmbeddedDocuments("Combatant", markerUpdates);

      const combatUpdate = {};
      // Keep the native Edit Name action persistent: the name is presentation
      // metadata owned by Combat after mirror creation, not a source field.
      if (combat.round !== clock.round) combatUpdate.round = clock.round;
      if (combat.turn !== clock.turn) combatUpdate.turn = clock.turn;
      if (Object.keys(combatUpdate).length) await combat.update(combatUpdate);

    }

    // Keep background synchronization passive. The explicit native-mode
    // switch activates this returned Combat after selecting native mode.
    return combat;
  } catch (error) {
    console.error(MODULE_ID + " | falha ao sincronizar Combat/Combatants", error);
    ui.notifications?.error("Paranormal Action Tracker: não foi possível atualizar o espelho do combate nativo. Consulte o console.");
    return null;
  } finally {
    syncing = false;
    if (pending) {
      pending = false;
      void syncCombatMirror();
    }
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
  // Shared phase markers have no Actor. Refresh turn-based effects for
  // every Actor represented by the phase that just ended / just began.
  Hooks.on("combatTurnChange", (combat, prior, current) => {
    if (!isMirrorCombat(combat)) return;
    void refreshSharedPhaseEffectEvents(combat, prior, current).catch(error => {
      console.error(MODULE_ID + " | falha ao atualizar efeitos de duração por turno coletivo.", error);
    });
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

