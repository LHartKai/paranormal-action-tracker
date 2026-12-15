import {
  readParticipantState, writeParticipantState
} from "./participant-states.mjs";
const MODULE_ID = "paranormal-action-tracker";
const SYSTEM_ID = "ordem-paranormal-2e";
const PHASES = [
  { key: "geral", label: "Geral" },
  { key: "distancia", label: "Ataques à Distância" },
  { key: "corpo", label: "Corpo a Corpo" }
];

function phaseClockMode() {
  return game.settings?.get(MODULE_ID, "phaseClockMode") === "round" ? "round" : "turn";
}

function phaseClockValues(round, phaseKey) {
  const logicalRound = Math.max(0, Number(round) || 0);
  const phaseIndex = Math.max(0, PHASES.findIndex(phase => phase.key === phaseKey));
  if (!logicalRound) return { round: 0, turn: null };
  return phaseClockMode() === "round"
    ? { round: ((logicalRound - 1) * PHASES.length) + phaseIndex + 1, turn: 0 }
    : { round: logicalRound, turn: phaseIndex };
}

function phaseClockCombatantData(existingCombatants = [], activePhaseKey = "geral") {
  const activePhaseIndex = Math.max(0, PHASES.findIndex(phase => phase.key === activePhaseKey));
  const maxInitiative = Math.max(
    0,
    ...existingCombatants
      .filter(combatant => !combatant.getFlag?.(MODULE_ID, "phaseClockMarker"))
      .map(combatant => Number(combatant.initiative))
      .filter(Number.isFinite)
  );
  return PHASES.map((phase, index) => {
    const relativeIndex = phaseClockMode() === "round"
      ? (index - activePhaseIndex + PHASES.length) % PHASES.length
      : index;
    return {
      name: "Fase — " + phase.label,
      img: "icons/svg/d20.svg",
      initiative: maxInitiative + PHASES.length - relativeIndex,
      hidden: true,
      roundJoined: 1,
      type: "base",
      flags: {
        [MODULE_ID]: {
          phaseClockMarker: true,
          phaseKey: phase.key,
          source: "phase-clock"
        }
      }
    };
  });
}
let syncing = false;
let pending = false;
const intentionalMirrorDeletes = new WeakSet();
const endingActionScenes = new WeakMap();

const MIRROR_TURN_EVENT_GUARD = Symbol.for("paranormal-action-tracker.mirror-turn-event-guard");

function installMirrorTurnEventGuard() {
  const prototype = globalThis.Combat?.prototype;
  const original = prototype?._manageTurnEvents;
  if (typeof original !== "function") {
    console.warn(MODULE_ID + " | Combat._manageTurnEvents indisponível; não foi possível isolar o ciclo de eventos do espelho OP2.");
    return false;
  }
  if (original[MIRROR_TURN_EVENT_GUARD]) return true;

  const guarded = function (...args) {
    const source = this.getFlag?.(MODULE_ID, "source") ?? this.flags?.[MODULE_ID]?.source;
    const clockMode = phaseClockMode();
    // The native current Combatant is a hidden phase marker rather than an
    // individual participant, so core lifecycle processing can safely run.
    if (source === "action-scene-mirror" && !["round", "turn"].includes(clockMode)) {
      return Promise.resolve();
    }
    return original.apply(this, args);
  };
  Object.defineProperty(guarded, MIRROR_TURN_EVENT_GUARD, { value: true });
  Object.defineProperty(guarded, "original", { value: original });
  prototype._manageTurnEvents = guarded;
  console.info(MODULE_ID + " | ciclo nativo de rodadas/turnos habilitado para fases OP2.");
  return true;
}

function activeActionScene() {
  return game.actors?.find(actor =>
    actor.type === "cena-acao" &&
    actor.system?.tipo === "combate" &&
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

function combatantDataFor(scene, uuid, actor, round) {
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
  // The Combat document lifecycle runs before child Combatants can be relied on
  // during _onCreate. Create the parent first (with turn events disabled only
  // for this OP2 mirror), then explicitly create its embedded Combatants.
  const logicalRound = Math.max(1, Number(scene.system.rodada) || 1);
  const clock = phaseClockValues(logicalRound, scene.system.fase);
  const combat = await Combat.create({
    name: scene.name + " — OP2",
    type: "base",
    active: false,
    round: clock.round,
    turn: clock.turn,
    flags: {
      [MODULE_ID]: {
        sourceSceneUuid: scene.uuid,
        source: "action-scene-mirror",
        phaseClockPhase: scene.system.fase ?? "geral",
        phaseClockLogicalRound: logicalRound,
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
        ...phaseClockCombatantData([], scene.system.fase ?? "geral")
      ]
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
    const clock = phaseClockValues(round, scene.system.fase);
    const participantUuids = [...new Set(scene.system.participantes ?? [])];
    const participants = participantUuids
      .map(uuid => ({ uuid, actor: resolveParticipant(uuid) }))
      .filter(entry => entry.actor);
    const participantData = participants.map(({ uuid, actor }) => ({
      uuid,
      actor,
      data: combatantDataFor(scene, uuid, actor, round)
    }));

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
      const phaseMarkers = existing.filter(combatant =>
        combatant.getFlag(MODULE_ID, "phaseClockMarker") === true
      );
      const markersByPhase = new Set(
        phaseMarkers.map(combatant => combatant.getFlag(MODULE_ID, "phaseKey"))
      );
      const previousPhase = combat.getFlag(MODULE_ID, "phaseClockPhase") ?? "geral";
      const previousMarkerData = new Map(
        phaseClockCombatantData(existing, previousPhase).map(marker => [
          marker.flags[MODULE_ID].phaseKey,
          marker
        ])
      );
      const missingPhaseMarkers = [...previousMarkerData.entries()]
        .filter(([phaseKey]) => !markersByPhase.has(phaseKey))
        .map(([, marker]) => marker);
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
      // Keep the native Edit Name action persistent: the name is presentation
      // metadata owned by Combat after mirror creation, not a source field.
      if (combat.round !== clock.round) combatUpdate.round = clock.round;
      if (combat.turn !== clock.turn) combatUpdate.turn = clock.turn;
      if (Object.keys(combatUpdate).length) await combat.update(combatUpdate);

      // Reorder phase markers only after native lifecycle hooks processed the
      // transition, so End Round/End Turn still sees the previous phase marker.
      const currentMarkers = [...combat.combatants].filter(combatant =>
        combatant.getFlag(MODULE_ID, "phaseClockMarker") === true
      );
      const targetMarkerData = new Map(
        phaseClockCombatantData([...combat.combatants], scene.system.fase ?? "geral").map(marker => [
          marker.flags[MODULE_ID].phaseKey,
          marker
        ])
      );
      const markerUpdates = currentMarkers.flatMap(marker => {
        const expected = targetMarkerData.get(marker.getFlag(MODULE_ID, "phaseKey"));
        if (!expected) return [];
        const changes = { _id: marker.id };
        for (const field of ["name", "img", "initiative", "hidden"]) {
          if (marker[field] !== expected[field]) changes[field] = expected[field];
        }
        return Object.keys(changes).length > 1 ? [changes] : [];
      });
      if (markerUpdates.length) await combat.updateEmbeddedDocuments("Combatant", markerUpdates);
      await combat.setFlag(MODULE_ID, "phaseClockPhase", scene.system.fase ?? "geral");
      await combat.setFlag(MODULE_ID, "phaseClockLogicalRound", round);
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
    "name", "system.ativa", "system.tipo", "system.rodada", "system.fase", "system.participantes"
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
  Hooks.once("ready", () => void syncCombatMirror());
  // The Canvas Scene may not be ready during the initial ready hook. Re-sync
  // once its TokenDocuments are available so Actor-UUID participants inherit
  // the same placed-token texture and tokenId as native Combatants.
  Hooks.on("canvasReady", () => {
    if (activeActionScene()) void syncCombatMirror();
  });
  Hooks.on("updateActor", (actor, changes) => {
    if (actor?.type === "cena-acao" && hasRelevantSceneChange(changes)) void syncCombatMirror();
  });
  Hooks.on("updateSetting", setting => {
    const key = setting?.key ?? setting?.id;
    if (key === `${MODULE_ID}.phaseClockMode`) void syncCombatMirror();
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

