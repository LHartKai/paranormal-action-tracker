const MODULE_ID = "paranormal-action-tracker";
const SYSTEM_ID = "ordem-paranormal-2e";
let syncing = false;
let pending = false;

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

function combatantDataFor(uuid, actor, round) {
  const token = actor?.isToken ? actor.token : null;
  const tokenScene = token?.parent ?? null;
  const data = {
    name: actor?.name ?? "Participante",
    img: actor?.img ?? "icons/svg/mystery-man.svg",
    initiative: 0,
    hidden: Boolean(token?.hidden),
    roundJoined: Math.max(1, Number(round) || 1),
    type: "base",
    flags: {
      [MODULE_ID]: {
        participantUuid: uuid,
        source: "action-scene"
      }
    }
  };

  if (token?.id && tokenScene?.id) {
    data.actorId = token.actorId ?? actor.id;
    data.tokenId = token.id;
    data.sceneId = tokenScene.id;
  } else if (actor && !actor.isToken) {
    data.actorId = actor.id;
  } else if (actor?.token?.actorId) {
    data.actorId = actor.token.actorId;
  }

  return data;
}

async function findOrCreateMirror(scene) {
  let combat = game.combats?.find(candidate =>
    candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  ) ?? null;

  if (!combat) {
    combat = await Combat.create({
      name: scene.name + " — OP2",
      active: true,
      round: Math.max(1, Number(scene.system.rodada) || 1),
      turn: 0,
      flags: {
        [MODULE_ID]: {
          sourceSceneUuid: scene.uuid,
          source: "action-scene-mirror"
        }
      }
    });
  }
  return combat;
}

/**
 * Keep a native Combat/Combatant representation of the active OP2 Action Scene.
 * The Action Scene remains authoritative; this is a compatibility mirror only.
 * Only the GM writes world-level Combat documents.
 */
export async function syncCombatMirror() {
  if (!game.user?.isGM || game.system?.id !== SYSTEM_ID) return;
  if (syncing) {
    pending = true;
    return;
  }

  syncing = true;
  try {
    const scene = activeActionScene();
    if (!scene) {
      const mirrors = [...(game.combats ?? [])].filter(candidate =>
        candidate.getFlag(MODULE_ID, "source") === "action-scene-mirror"
      );
      for (const combat of mirrors) {
        if (combat.active) await combat.update({ active: false });
      }
      return;
    }

    const combat = await findOrCreateMirror(scene);
    const round = Math.max(1, Number(scene.system.rodada) || 1);
    const existing = [...combat.combatants];
    const byUuid = new Map();

    for (const combatant of existing) {
      const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
      if (uuid) byUuid.set(uuid, combatant);
    }

    const participantUuids = [...new Set(scene.system.participantes ?? [])];
    const wanted = new Set(participantUuids);
    const stale = existing.filter(combatant => {
      const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
      return uuid && !wanted.has(uuid);
    });
    if (stale.length) {
      await combat.deleteEmbeddedDocuments("Combatant", stale.map(combatant => combatant.id));
    }

    const create = [];
    const update = [];
    for (const uuid of participantUuids) {
      const actor = resolveParticipant(uuid);
      if (!actor) continue;
      const data = combatantDataFor(uuid, actor, round);
      const current = byUuid.get(uuid);
      if (!current) create.push(data);
      else update.push({
        _id: current.id,
        name: data.name,
        img: data.img,
        initiative: 0,
        hidden: data.hidden,
        roundJoined: current.roundJoined || round,
        type: "base",
        actorId: data.actorId ?? null,
        tokenId: data.tokenId ?? null,
        sceneId: data.sceneId ?? null,
        flags: data.flags
      });
    }

    if (create.length) await combat.createEmbeddedDocuments("Combatant", create);
    if (update.length) await combat.updateEmbeddedDocuments("Combatant", update);

    const combatUpdate = {};
    if (combat.name !== scene.name + " — OP2") combatUpdate.name = scene.name + " — OP2";
    if (combat.round !== round) combatUpdate.round = round;
    if (combat.turn !== 0) combatUpdate.turn = 0;
    if (Object.keys(combatUpdate).length) await combat.update(combatUpdate);
    if (!combat.active) await combat.activate();
  } catch (error) {
    console.error(MODULE_ID + " | falha ao sincronizar Combat/Combatants", error);
    ui.notifications?.error("Paranormal Action Tracker: não foi possível atualizar o espelho do combate nativo. Consulte o console.");
  } finally {
    syncing = false;
    if (pending) {
      pending = false;
      void syncCombatMirror();
    }
  }
}

export function registerCombatMirror() {
  Hooks.once("ready", () => void syncCombatMirror());
  Hooks.on("updateActor", actor => {
    if (actor?.type === "cena-acao") void syncCombatMirror();
  });
  Hooks.on("createActor", actor => {
    if (actor?.type === "cena-acao") void syncCombatMirror();
  });
  Hooks.on("deleteActor", actor => {
    if (actor?.type === "cena-acao") void syncCombatMirror();
  });
}