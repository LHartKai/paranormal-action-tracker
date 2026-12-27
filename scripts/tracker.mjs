import {
  syncCombatMirror, getMirrorCombatant, importNativeParticipantStates,
  endActionSceneCombat, hasActionSceneLifecycle, registerCombatEndHandler
} from "./combat-mirror.mjs";
import {
  readParticipantState, writeParticipantState, deleteParticipantState
} from "./participant-states.mjs";
import { sortPursuitRows, pursuitPointsFromTest, pursuitDiceSummary } from "./pursuit-order.mjs";
import { isBlindChatMessage } from "./chat-visibility.mjs";

const MODULE_ID = "paranormal-action-tracker";
const SYSTEM_ID = "ordem-paranormal-2e";
const PLAYER_FINISH_TURN_REQUEST_FLAG = "playerFinishTurnRequest";
const PHASES = [
  { key: "geral", label: "Geral" },
  { key: "distancia", label: "Ataques à Distância" },
  { key: "corpo", label: "Corpo a Corpo" }
];
const PHASE_LABELS = Object.fromEntries(PHASES.map(p => [p.key, p.label]));
const STEALTH_PHASES = [
  { key: "aliados", label: "Aliados" },
  { key: "inimigos", label: "Inimigos" }
];
const STEALTH_PHASE_LABELS = Object.fromEntries(STEALTH_PHASES.map(phase => [phase.key, phase.label]));

const STEALTH_CONDITION_ICONS = Object.freeze({
  caido: "fa-solid fa-person-falling",
  agarrado: "fa-solid fa-hand",
  atordoado: "fa-solid fa-face-dizzy",
  inconsciente: "fa-solid fa-bed",
  moribundo: "fa-solid fa-heart-crack",
  coberturaLeve: "fa-solid fa-shield-halved",
  coberturaTotal: "fa-solid fa-shield",
  ocultacaoLeve: "fa-solid fa-eye-slash",
  ocultacaoTotal: "fa-solid fa-eye-slash",
  atrapalhado: "fa-solid fa-circle-exclamation",
  apressado: "fa-solid fa-person-running",
  defendendo: "fa-solid fa-shield",
  fintando: "fa-solid fa-mask",
  mirando: "fa-solid fa-crosshairs",
  empurrado: "fa-solid fa-arrow-up"
});

function nativeInitiativeIcon() {
  const configured = CONFIG.Combat?.initiativeIcon ?? {};
  return {
    icon: configured.icon ?? "icons/svg/d20-grey.svg",
    hover: configured.hover ?? "icons/svg/d20-black.svg"
  };
}

function isPhaseClockCombatant(combatant) {
  return combatant?.getFlag?.(MODULE_ID, "phaseClockMarker") === true
    || combatant?.flags?.[MODULE_ID]?.phaseClockMarker === true;
}

async function ensurePhaseClockCombatants(combat) {
  if (!game.user?.isGM || !combat?.updateEmbeddedDocuments) return;
  const combatants = [...(combat.combatants ?? [])];
  const participants = combatants.filter(combatant => !isPhaseClockCombatant(combatant));
  const markers = combatants.filter(isPhaseClockCombatant);
  const updates = [];

  // Migrate older improvised Combats: remember original initiatives, restore
  // real participant initiatives, and delete technical phase Combatants.
  for (const combatant of participants) {
    const changes = { _id: combatant.id };
    const saved = combatant.getFlag?.(MODULE_ID, "phaseClockOriginalInitiative");
    if (saved === undefined) {
      changes["flags." + MODULE_ID + ".phaseClockOriginalInitiative"] = {
        value: combatant.initiative ?? null
      };
    }
    const hasSavedInitiative = saved !== undefined
      && Object.prototype.hasOwnProperty.call(saved ?? {}, "value");
    const initiative = combatant.initiative ?? (hasSavedInitiative ? (saved.value ?? 0) : 0);
    if (combatant.initiative !== initiative) changes.initiative = initiative;
    if (Object.keys(changes).length > 1) updates.push(changes);
  }

  if (updates.length) await combat.updateEmbeddedDocuments("Combatant", updates);
  if (markers.length) {
    await combat.deleteEmbeddedDocuments("Combatant", markers.map(combatant => combatant.id));
  }
}

async function restorePhaseClockCombatants(combat) {
  if (!game.user?.isGM || !combat || isMirrorCombat(combat)) return;
  const combatants = [...(combat.combatants ?? [])];
  const participants = combatants.filter(combatant => !isPhaseClockCombatant(combatant));
  const markers = combatants.filter(isPhaseClockCombatant);
  const updates = [];
  const flagsToClear = [];
  for (const combatant of participants) {
    const saved = combatant.getFlag?.(MODULE_ID, "phaseClockOriginalInitiative");
    if (saved === undefined || !Object.prototype.hasOwnProperty.call(saved ?? {}, "value")) continue;
    updates.push({ _id: combatant.id, initiative: saved.value });
    flagsToClear.push(combatant);
  }
  if (updates.length) await combat.updateEmbeddedDocuments("Combatant", updates);
  for (const combatant of flagsToClear) await combatant.unsetFlag(MODULE_ID, "phaseClockOriginalInitiative");
  if (markers.length) await combat.deleteEmbeddedDocuments("Combatant", markers.map(combatant => combatant.id));
}

async function writeNativePhaseClock(combat, phaseKey) {
  if (!game.user?.isGM || !combat) return;
  const phase = PHASE_LABELS[phaseKey] ? phaseKey : PHASES[0].key;
  const round = Math.max(0, Number(combat.round) || 0);
  await combat.setFlag(MODULE_ID, "improvisedCurrentPhase", phase);
  await combat.setFlag(MODULE_ID, "improvisedPhaseRound", round);
}
const ACTOR_NAME_COLLATOR = new Intl.Collator("pt-BR", {
  sensitivity: "base",
  numeric: true
});
const BOUND = new WeakSet();
const STEALTH_BATCH_ROLLS_PENDING = new WeakSet();
const CLEANED_LAYOUT = new WeakSet();
const AUTO_ADVANCE_PENDING = new WeakSet();
let combatForPartsRender = null;
let cachedActiveScene = null;
let activeSceneCacheDirty = true;
let cachedActiveStealthScene = null;
let activeStealthSceneCacheDirty = true;
let cachedActivePursuitScene = null;
let activePursuitSceneCacheDirty = true;
let participantReferenceCache = null;
let trackerRenderTimer = null;
// Track only Tokens whose turn marker was touched by the previous pass. Once
// the current Canvas is initialized, phase changes no longer need to invoke
// the PIXI marker renderer for every unrelated Token on the Scene.
let lastTurnMarkerTokens = new Set();
let lastTurnMarkerSceneId = null;
function hasChangePath(changes, path) {
  if (!changes || typeof changes !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(changes, path)) return true;
  // Foundry may report an embedded duration field as a flattened dotted key
  // (for example "duration.expired"). Treat descendants as changes to the
  // parent field so expired-effect icons are re-evaluated after core updates.
  if (Object.keys(changes).some(key => key.startsWith(path + "."))) return true;
  let value = changes;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) return false;
    value = value[part];
  }
  return true;
}

function changedValue(changes, path) {
  if (!changes || typeof changes !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(changes, path)) return changes[path];
  let value = changes;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) {
      return undefined;
    }
    value = value[part];
  }
  return value;
}

function hasAnyChange(changes, paths) {
  return paths.some(path => hasChangePath(changes, path));
}

function scheduleTrackerRender(delay = 90) {
  if (trackerRenderTimer) clearTimeout(trackerRenderTimer);
  trackerRenderTimer = setTimeout(() => {
    trackerRenderTimer = null;
    const tracker = ui.combat;
    const active = tracker?.active || tracker?.element?.classList.contains("active");
    if (!tracker?.element || !active) return;
    tracker.render({ force: true });
  }, delay);
}

function invalidateActiveSceneCache() {
  activeSceneCacheDirty = true;
  activeStealthSceneCacheDirty = true;
  activePursuitSceneCacheDirty = true;
  participantReferenceCache = null;
}

function actorForDocument(document) {
  if (!document) return null;
  if (document.documentName === "Actor") return document;
  if (document.actor?.documentName === "Actor") return document.actor;
  let parent = document.parent;
  while (parent) {
    if (parent.documentName === "Actor") return parent;
    parent = parent.parent;
  }
  return null;
}

function useActorFolderImages() {
  try {
    return game.settings.get(MODULE_ID, "actorFolderImages") !== false;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível ler a preferência de imagem do Actor.", error);
    return true;
  }
}

// Resolve the world Actor displayed in the Actors directory, not the Token texture.
const ACTOR_TOKEN_PORTRAITS_ID = "actor-token-portraits";
const ACTOR_TOKEN_PORTRAITS_RANDOM_CACHE = new Map();
const ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE = new Map();

function actorTokenPortraitsIsActive() {
  return game.modules?.get(ACTOR_TOKEN_PORTRAITS_ID)?.active === true;
}

function actorTokenPortraitSetting(key, fallback) {
  try {
    return game.settings.get(ACTOR_TOKEN_PORTRAITS_ID, key) ?? fallback;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível ler a configuração do Actor Token Portraits.", { key, error });
    return fallback;
  }
}

function actorPortraitFallbackImage(actor) {
  let defaultArtwork = null;
  try {
    defaultArtwork = actor?.constructor?.getDefaultArtwork?.(actor.toObject?.()) ?? null;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver a arte padrão do Actor.", error);
  }
  return actor?.img
    ?? defaultArtwork?.img
    ?? actor?.constructor?.DEFAULT_ICON
    ?? null;
}

function actorDirectoryFallbackImage(actor) {
  let defaultArtwork = null;
  try {
    defaultArtwork = actor?.constructor?.getDefaultArtwork?.(actor.toObject?.()) ?? null;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver a imagem padrão da pasta de Actors.", error);
  }
  return actor?.img
    ?? defaultArtwork?.texture?.src
    ?? defaultArtwork?.img
    ?? actor?.constructor?.DEFAULT_ICON
    ?? null;
}

function renderedActorDirectoryImage(actor) {
  if (!actor?.id) return null;
  const selector = [
    `[data-document-id="${CSS.escape(actor.id)}"]`,
    `[data-entry-id="${CSS.escape(actor.id)}"]`,
    `[data-actor-id="${CSS.escape(actor.id)}"]`
  ].join(", ");

  for (const directory of [ui.actors, ui.actors?.popout].filter(Boolean)) {
    const root = directory.element instanceof HTMLElement
      ? directory.element
      : directory.element?.[0] instanceof HTMLElement
        ? directory.element[0]
        : null;
    const image = root?.querySelector(selector + " img");
    const source = image?.getAttribute("src") || image?.currentSrc || null;
    // Actor Token Portraits replaces the directory image in-place. Ignore the
    // original portrait while its render hook has not applied the replacement.
    if (source && source !== actor.img) return source;
  }
  return null;
}

function actorTokenPortraitRandomImage(actor, images) {
  const tokenPath = actor?.prototypeToken?.texture?.src ?? "";
  const key = `${actor?.uuid ?? actor?.id ?? "unknown"}::${tokenPath}`;
  const cached = ACTOR_TOKEN_PORTRAITS_RANDOM_CACHE.get(key);
  if (cached && images.includes(cached)) return cached;
  const selected = images[Math.floor(Math.random() * images.length)];
  ACTOR_TOKEN_PORTRAITS_RANDOM_CACHE.set(key, selected);
  return selected;
}

async function cachedActorTokenPortraitImages(actor, tokenPath) {
  if (typeof actor?.getTokenImages !== "function") return [];
  const key = `${actor?.uuid ?? actor?.id ?? "unknown"}::${tokenPath}`;
  let pending = ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.get(key);
  if (!pending) {
    pending = Promise.resolve()
      .then(() => actor.getTokenImages())
      .then(images => Array.isArray(images) ? images.filter(Boolean) : [])
      .catch(error => {
        ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.delete(key);
        throw error;
      });
    ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.set(key, pending);
    // Bound the cache: worlds with many short-lived Actors must not retain
    // every wildcard directory forever.
    if (ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.size > 200) {
      const oldestKey = ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.keys().next().value;
      ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.delete(oldestKey);
    }
  }
  return pending;
}

function invalidateActorTokenPortraitCache(actor) {
  const prefixes = [actor?.uuid, actor?.id]
    .filter(value => typeof value === "string" && value.length)
    .map(value => value + "::");
  if (!prefixes.length) return;
  for (const key of ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.keys()) {
    if (prefixes.some(prefix => key.startsWith(prefix))) {
      ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.delete(key);
    }
  }
  for (const key of ACTOR_TOKEN_PORTRAITS_RANDOM_CACHE.keys()) {
    if (prefixes.some(prefix => key.startsWith(prefix))) {
      ACTOR_TOKEN_PORTRAITS_RANDOM_CACHE.delete(key);
    }
  }
}

async function actorFolderImageForActor(actor) {
  if (!actor || !useActorFolderImages()) return null;
  const worldActor = game.actors?.get(actor.id) ?? actor;

  // Without Actor Token Portraits, preserve the existing PAT behaviour.
  if (!actorTokenPortraitsIsActive()) return worldActor?.img ?? actor.img ?? null;

  // This is the dependency's client setting. When its own default-render
  // option is enabled, it intentionally restores Foundry's original directory.
  if (actorTokenPortraitSetting("useDefaultRender", false)) {
    return actorDirectoryFallbackImage(worldActor);
  }

  const tokenImage = worldActor?.prototypeToken?.texture?.src ?? null;
  if (!tokenImage) return actorDirectoryFallbackImage(worldActor);

  const wildcard = worldActor?.prototypeToken?.randomImg === true || tokenImage.includes("*");
  if (!wildcard) return tokenImage;

  const wildcardMode = actorTokenPortraitSetting("wildcardTokenMode", "first");
  if (wildcardMode === "actor") return actorPortraitFallbackImage(worldActor);

  // Random mode is cached by Actor Token Portraits. If its directory entry is
  // currently rendered, use that exact image so both interfaces stay in sync.
  if (wildcardMode === "random") {
    const directoryImage = renderedActorDirectoryImage(worldActor);
    if (directoryImage) return directoryImage;
  }

  let images = [];
  try {
    images = await cachedActorTokenPortraitImages(worldActor, tokenImage);
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver as imagens wildcard do Actor Token Portraits.", {
      actorUuid: worldActor.uuid,
      error
    });
  }
  images = Array.isArray(images) ? images.filter(Boolean) : [];
  if (!images.length) return actorPortraitFallbackImage(worldActor);

  if (wildcardMode === "random") {
    return actorTokenPortraitRandomImage(worldActor, images);
  }
  return images[0];
}

async function actorFolderImageForCombatant(combatant) {
  const token = combatant?.token ?? null;
  const worldActor = (token?.actorId ? game.actors?.get(token.actorId) : null)
    ?? (combatant?.actor?.id ? game.actors?.get(combatant.actor.id) : null)
    ?? combatant?.actor
    ?? null;
  return actorFolderImageForActor(worldActor);
}

async function applyActorFolderImagesToContext(context, { combat = null, scene = null } = {}) {
  if (!useActorFolderImages() || !context?.hasScene || !Array.isArray(context.phases)) return;

  const combatants = combat ? new Map(
    [...(combat.combatants ?? [])].map(combatant => [combatant.id, combatant])
  ) : null;
  const updates = [];
  for (const phase of context.phases) {
    for (const participant of phase.participants ?? []) {
      const actor = scene
        ? resolveActor(participant.uuid, scene)
        : combatants?.get(participant.combatantId)?.actor ?? null;
      if (!actor) continue;
      updates.push((async () => {
        const image = await actorFolderImageForActor(actor);
        if (image) participant.img = image;
      })());
    }
  }
  await Promise.all(updates);
}


function participantReferences(scene) {
  if (!scene) return { uuids: new Set(), actorUuids: new Set(), documents: new Map() };
  const participants = scene.system.participantes ?? [];
  if (participantReferenceCache?.scene === scene && participantReferenceCache.participants === participants) {
    return participantReferenceCache;
  }
  const uuids = new Set(participants);
  const actorUuids = new Set();
  const documents = new Map();
  for (const uuid of participants) {
    try {
      const document = fromUuidSync(uuid);
      if (!document) continue;
      documents.set(uuid, document);
      uuids.add(document.uuid);
      const actor = actorForDocument(document);
      if (actor?.uuid) actorUuids.add(actor.uuid);
    } catch (_) {
      // Missing participant UUIDs are skipped here and handled by the row renderer.
    }
  }
  participantReferenceCache = { scene, participants, uuids, actorUuids, documents };
  return participantReferenceCache;
}

function isParticipantDocument(document, scene = activeScene()) {
  if (!document || !scene) return false;
  const references = participantReferences(scene);
  if (references.uuids.has(document.uuid)) return true;
  const actor = actorForDocument(document);
  return Boolean(actor?.uuid && references.actorUuids.has(actor.uuid));
}

function relevantParticipantActorUpdate(changes) {
  return hasAnyChange(changes, [
    "name", "img", "prototypeToken.name", "prototypeToken.texture", "prototypeToken.texture.src",
    "system.estado.furtividade.esconderijo", "system.estado.furtividade.avancos",
    "system.estado.furtividade.esperando", "system.estado.furtividade.testou",
    "system.estado.perseguicao.avanco", "system.estado.perseguicao.folego",
    "system.estado.perseguicao.esforcos", "system.estado.perseguicao.periciasUsadas",
    "system.estado.condicoes", "statuses",
    "system.estado.perseguicao.derrubado"
  ]);
}

function actorUpdateRequiresCombatMirrorSync(changes) {
  return hasAnyChange(changes, [
    "name", "img", "prototypeToken.texture", "prototypeToken.texture.src",
    "system.estado.perseguicao.derrubado"
  ]);
}

function relevantTokenUpdate(changes) {
  // Ignore movement, rotation, elevation, and high-frequency canvas updates.
  return hasAnyChange(changes, ["hidden", "name", "texture", "actorId", "overlayEffect"]);
}

function isMirrorCombat(combat) {
  return Boolean(
    combat &&
    combat.getFlag?.(MODULE_ID, "source") === "action-scene-mirror"
  );
}

function trackerViewMode() {
  try {
    return game.settings.get(MODULE_ID, "trackerView") === "native" ? "native" : "op2";
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível ler o modo global do tracker; usando OP2.", error);
    return "op2";
  }
}

// A selected Combat's saved presentation takes priority over the world's
// default view. This lets each user open the tracker assigned to a Combat by
// clicking its tab, without requiring a world-setting write or GM privileges.
function isOP2TrackerView(combat = null) {
  if (game.system?.id !== SYSTEM_ID) return false;
  const tracker = ui?.combat;
  const selected = [
    combat,
    tracker?.viewed,
    ui?.combat?.viewed,
    game?.combat,
    tracker?._patDisplayedCombat,
    tracker?._patCombatForPartsRender,
    combatForPartsRender,
    ...(tracker?.combats ?? []),
    ...(game?.combats?.contents ?? game?.combats ?? [])
  ].find(isSelectableTrackerCombat) ?? null;
  return selected
    ? ["op2", "stealth", "pursuit"].includes(trackerPresentationForCombat(selected))
    : trackerViewMode() === "op2";
}

function actionSceneForCombat(combat, includePrepared = false) {
  if (!isMirrorCombat(combat)) return null;
  const uuid = combat.getFlag(MODULE_ID, "sourceSceneUuid");
  if (!uuid) return null;
  try {
    const scene = fromUuidSync(uuid);
    if (
      scene?.type !== "cena-acao" ||
      !["combate", "furtividade", "perseguicao"].includes(scene.system?.tipo)
    ) return null;
    const hasCombatants = (combat.combatants?.size ?? [...(combat.combatants ?? [])].length) > 0;
    const preparedForRestart = scene.getFlag?.(MODULE_ID, "preparedForRestart") === true;
    // An inactive Scene is eligible for Start Combat only when the tracker
    // explicitly rewound it to setup. Ending it from the OP2 Scene menu must
    // not leave a stale mirror that looks like a prepared encounter.
    return scene.system?.ativa || (includePrepared && preparedForRestart && hasCombatants) ? scene : null;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível resolver a Cena de Ação do Combat espelhado.", error);
    return null;
  }
}

function isEndedCombat(combat) {
  return Boolean(combat?.getFlag?.(MODULE_ID, "ended"));
}

function isSelectableTrackerCombat(combat) {
  if (!combat?.id || isEndedCombat(combat)) return false;
  return !isMirrorCombat(combat) || Boolean(actionSceneForCombat(combat, true));
}

function activeStealthScene() {
  if (!activeStealthSceneCacheDirty) return cachedActiveStealthScene;
  cachedActiveStealthScene = game.actors?.find(actor =>
    actor.type === "cena-acao" &&
    actor.system?.ativa &&
    actor.system?.tipo === "furtividade"
  ) ?? null;
  activeStealthSceneCacheDirty = false;
  return cachedActiveStealthScene;
}

function activePursuitScene() {
  if (!activePursuitSceneCacheDirty) return cachedActivePursuitScene;
  cachedActivePursuitScene = game.actors?.find(actor =>
    actor.type === "cena-acao" &&
    actor.system?.ativa &&
    actor.system?.tipo === "perseguicao"
  ) ?? null;
  activePursuitSceneCacheDirty = false;
  return cachedActivePursuitScene;
}

function viewedCombatForTrackerFallback() {
  const tracker = ui?.combat;
  return [
    tracker?.viewed,
    game?.combats?.viewed,
    game?.combat,
    tracker?._patDisplayedCombat,
    tracker?._patCombatForPartsRender
  ].find(isSelectableTrackerCombat) ?? null;
}

function activeScene() {
  if (!activeSceneCacheDirty) return cachedActiveScene;
  cachedActiveScene = game.actors?.find(a =>
    a.type === "cena-acao" && a.system?.ativa && a.system?.tipo === "combate"
  ) ?? null;
  activeSceneCacheDirty = false;
  return cachedActiveScene;
}

function resolveActor(uuid, scene = activeScene()) {
  try {
    const cached = participantReferences(scene).documents?.get(uuid);
    if (cached) return cached?.actor ?? cached;
    const doc = fromUuidSync(uuid);
    return doc?.actor ?? doc ?? null;
  } catch (error) {
    console.warn(MODULE_ID + " | UUID inválido: " + uuid, error);
    return null;
  }
}

function participantTokenDocumentIndex(scene, participantUuids = scene?.system?.participantes ?? []) {
  const references = participantReferences(scene);
  const actorUuids = new Set();
  const actorIds = new Set();
  const explicitTokens = new Map();
  const documentsByUuid = new Map(references.documents);

  for (const uuid of participantUuids) {
    const document = documentsByUuid.get(uuid) ?? (() => {
      try { return fromUuidSync(uuid); } catch (_) { return null; }
    })();
    if (document) documentsByUuid.set(uuid, document);
    if (!document) continue;
    if (document.documentName === "Token") {
      explicitTokens.set(uuid, [document]);
      continue;
    }
    const actor = actorForDocument(document);
    if (!actor) continue;
    if (actor.uuid) actorUuids.add(actor.uuid);
    if (actor.id) actorIds.add(actor.id);
  }

  const tokensByActorUuid = new Map();
  const tokensByActorId = new Map();
  for (const token of canvas?.tokens?.placeables ?? []) {
    const tokenDocument = token.document;
    if (!tokenDocument) continue;
    const actorUuid = token.actor?.uuid ?? tokenDocument.actor?.uuid;
    const actorId = tokenDocument.actorId ?? token.actor?.id;
    if (actorUuid && actorUuids.has(actorUuid)) {
      const entries = tokensByActorUuid.get(actorUuid) ?? [];
      entries.push(tokenDocument);
      tokensByActorUuid.set(actorUuid, entries);
    }
    if (actorId && actorIds.has(actorId)) {
      const entries = tokensByActorId.get(actorId) ?? [];
      entries.push(tokenDocument);
      tokensByActorId.set(actorId, entries);
    }
  }

  const index = new Map(explicitTokens);
  for (const uuid of participantUuids) {
    if (index.has(uuid)) continue;
    const document = documentsByUuid.get(uuid);
    const actor = actorForDocument(document);
    if (!actor) {
      index.set(uuid, []);
      continue;
    }
    const matches = tokensByActorUuid.get(actor.uuid)
      ?? tokensByActorId.get(actor.id)
      ?? [];
    index.set(uuid, matches);
  }
  return index;
}

function participantTokenDocuments(uuid, actor = null, tokenIndex = null) {
  if (tokenIndex?.has(uuid)) return tokenIndex.get(uuid) ?? [];

  let document = null;
  try { document = fromUuidSync(uuid); }
  catch (error) { console.warn(MODULE_ID + " | UUID de participante inválido ao resolver token.", error); }

  if (document?.documentName === "Token") return [document];

  actor ??= actorForDocument(document);
  if (!actor) return [];

  const documents = new Map();
  for (const token of canvas?.tokens?.placeables ?? []) {
    const tokenDocument = token.document;
    if (tokenDocument && (
      token.actor?.uuid === actor.uuid ||
      tokenDocument.actorId === actor.id
    )) documents.set(tokenDocument.uuid, tokenDocument);
  }
  return [...documents.values()];
}

function defeatedStatusId() {
  return CONFIG.specialStatusEffects?.DEFEATED ?? "dead";
}

function statusCollectionHasAny(statuses, ids) {
  if (!statuses) return false;
  for (const id of ids) {
    if (statuses.has?.(id) || statuses.includes?.(id)) return true;
  }
  return false;
}

function normalizedStatusLabel(value) {
  return String(value ?? "")
    .trim()
    .toLocaleLowerCase()
    .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
}

function actorHasDefeatedStatus(actor) {
  if (!actor) return false;

  const statusIds = new Set([defeatedStatusId(), "dead", "morto", "defeated"]);
  const systemConditions = actor.system?.estado?.condicoes;
  if (statusCollectionHasAny(actor.statuses, statusIds) ||
      statusCollectionHasAny(systemConditions, new Set(["dead", "morto"]))) {
    return true;
  }

  const configuredStatuses = CONFIG.statusEffects ?? [];
  const statusDefinitions = Array.isArray(configuredStatuses)
    ? configuredStatuses
    : Object.entries(configuredStatuses).map(([id, status]) => ({
        ...status,
        id: status?.id ?? id
      }));
  const deadDefinitions = statusDefinitions.filter(status =>
    statusIds.has(status?.id)
  );
  const deadLabels = new Set(["morto", "dead"]);
  for (const status of deadDefinitions) {
    if (status?.name) {
      deadLabels.add(normalizedStatusLabel(game.i18n?.localize?.(status.name) ?? status.name));
    }
  }
  const localizedDead = game.i18n?.localize?.("EFFECT.StatusDead");
  if (localizedDead) deadLabels.add(normalizedStatusLabel(localizedDead));

  // Some modules create the ActiveEffect directly instead of using
  // Actor.toggleStatusEffect. Read both ActiveEffect.statuses and core.statusId.
  for (const effect of actor.effects ?? []) {
    if (!effect || effect.disabled || effect.isSuppressed) continue;
    if (statusCollectionHasAny(effect.statuses, statusIds)) return true;

    const coreStatusId = effect.getFlag?.("core", "statusId")
      ?? effect.flags?.core?.statusId;
    if (statusIds.has(coreStatusId)) return true;

    const label = normalizedStatusLabel(effect.name ?? effect.label);
    if (deadLabels.has(label)) return true;
  }
  return false;
}

function getParticipantState(scene, uuid, actor, allStates = null, tokenIndex = null) {
  allStates ??= scene.getFlag(MODULE_ID, "participantStates") ?? {};
  const saved = readParticipantState(allStates, uuid);
  const tokenDocuments = participantTokenDocuments(uuid, actor, tokenIndex);
  const tokenHidden = tokenDocuments.some(token => token.hidden);
  return {
    hidden: saved.hidden ?? (tokenDocuments.length ? tokenHidden : Boolean(actor?.token?.hidden)),
    // A live death status always wins over stale saved tracker state.
    defeated: Boolean(saved.defeated || actorHasDefeatedStatus(actor))
  };
}

function stealthActorIsDefeated(actor) {
  if (!actor) return false;
  if (actorHasDefeatedStatus(actor)) return true;

  const scene = activeStealthScene();
  if (scene && (scene.system.participantes ?? []).includes(actor.uuid)) {
    return getParticipantState(scene, actor.uuid, actor).defeated;
  }

  const candidates = [
    ui?.combat?._patDisplayedCombat,
    ui?.combat?.viewed,
    game?.combats?.viewed,
    game?.combat,
    ui?.combat?._patCombatForPartsRender
  ];
  const combat = candidates.find(candidate =>
    isSelectableTrackerCombat(candidate) &&
    trackerPresentationForCombat(candidate) === "stealth"
  ) ?? null;
  return Boolean(combat && nativeCombatantOrder(combat).some(combatant =>
    combatant.defeated &&
    actorForDocument(combatant.token ?? combatant.actor)?.uuid === actor.uuid
  ));
}

function getParticipantCanvasToken(uuid) {
  let document;
  try { document = fromUuidSync(uuid); }
  catch (error) {
    console.warn(MODULE_ID + " | não foi possível localizar o token para ping", error);
    return null;
  }

  // A TokenDocument UUID identifies the exact token instance, including
  // unlinked/synthetic actors. Prefer its rendered placeable on the active Scene.
  const tokenDocument = document?.documentName === "Token"
    ? document
    : document?.actor?.token ?? document?.token ?? null;
  if (tokenDocument) {
    if (tokenDocument.parent?.id !== canvas.scene?.id) return null;
    const placeable = tokenDocument.object ?? canvas.tokens?.get(tokenDocument.id);
    if (placeable?.center) return placeable;
    const gridSize = canvas.grid?.size ?? 1;
    return {
      center: {
        x: tokenDocument.x + (tokenDocument.width * gridSize) / 2,
        y: tokenDocument.y + (tokenDocument.height * gridSize) / 2
      },
      document: tokenDocument
    };
  }

  // An Actor UUID may correspond to a linked token on the viewed Scene.
  // The tracker participant is the Actor, so choose one matching placeable.
  const actor = document?.documentName === "Actor" ? document : document?.actor;
  if (!actor) return null;
  return canvas.tokens?.placeables?.find(token =>
    token.actor?.uuid === actor.uuid || token.document?.actorId === actor.id
  ) ?? null;
}

async function pingParticipant(tracker, uuid, scene = null) {
  if (!canvas?.ready || !canvas.scene) {
    ui.notifications.warn("Não há uma cena ativa para pingar este combatente.");
    return;
  }

  const combatant = scene ? await getMirrorCombatant(scene, uuid) : null;
  if (combatant && typeof tracker?.patPingCombatant === "function") {
    const pinged = await tracker.patPingCombatant(combatant);
    if (pinged === true) return;
  }

  const token = getParticipantCanvasToken(uuid);
  if (!token?.center) {
    ui.notifications.warn("Não foi encontrado um token deste participante na cena atual.");
    return;
  }
  if (!game.user.isGM && token.document?.hidden) return;
  await canvas.ping(token.center);
}

async function openParticipantActorSheet(row) {
  if (!row) return;
  let document = null;
  const actorUuid = row.dataset.actorUuid;
  if (actorUuid) {
    try {
      document = fromUuidSync(actorUuid);
    } catch (error) {
      console.warn(MODULE_ID + " | não foi possível resolver o Actor do retrato.", { actorUuid, error });
    }
  }

  let actor = actorForDocument(document);
  if (!actor && row.dataset.combatantId) {
    const combats = game.combats?.contents ?? game.combats ?? [];
    const combat = [...combats].find(candidate =>
      candidate.combatants?.has?.(row.dataset.combatantId)
    );
    actor = combat?.combatants?.get(row.dataset.combatantId)?.actor ?? null;
  }
  if (!actor?.sheet?.render) {
    ui.notifications.warn("A ficha deste personagem não está disponível.");
    return;
  }
  await actor.sheet.render(true);
}

async function panParticipant(tracker, uuid, scene = null) {
  if (!canvas?.ready || !canvas.scene) {
    ui.notifications.warn("Não há uma cena ativa para localizar este combatente.");
    return;
  }

  const combatant = scene ? await getMirrorCombatant(scene, uuid) : null;
  if (combatant && typeof tracker?.patPanToCombatant === "function") {
    const panned = await tracker.patPanToCombatant(combatant);
    if (panned === true) return;
  }

  const token = getParticipantCanvasToken(uuid);
  if (!token?.center) {
    ui.notifications.warn("Não foi encontrado um token deste participante na cena atual.");
    return;
  }
  await canvas.animatePan({ x: token.center.x, y: token.center.y });
}

function createStyledContextMenu(BaseContextMenu, className, ...constructorArgs) {
  class StyledContextMenu extends BaseContextMenu {
    constructor(...args) {
      super(...args);
      if (!Array.isArray(this._classes)) this._classes = [];
      if (!this._classes.includes(className)) this._classes.push(className);
    }
  }
  return new StyledContextMenu(...constructorArgs);
}

function removeCombatHeaderMenuDismissListeners(tracker) {
  for (const [property, type] of [
    ["_patCombatHeaderMenuOutsideHandler", "pointerdown"],
    ["_patCombatHeaderMenuClickHandler", "click"],
    ["_patCombatHeaderMenuEscapeHandler", "keydown"]
  ]) {
    const handler = tracker?.[property];
    if (!handler) continue;
    document.removeEventListener(type, handler, true);
    tracker[property] = null;
  }
}

async function closeCombatHeaderMenu(tracker) {
  const menu = tracker?._patCombatHeaderMenu;
  tracker._patCombatHeaderMenu = null;
  removeCombatHeaderMenuDismissListeners(tracker);
  if (!menu) return;

  // ContextMenu is a lightweight DOM widget rather than an ApplicationV2.
  // Remove the rendered node synchronously so outside-click dismissal never
  // waits on an animation or a non-existent Application close lifecycle.
  const element = menu.element;
  try {
    const closing = menu.close?.({ animate: false });
    closing?.catch?.(error => console.warn(MODULE_ID + " | falha ao finalizar o menu contextual.", error));
  } catch (error) {
    console.warn(MODULE_ID + " | falha ao finalizar o menu contextual.", error);
  }
  element?.remove();
}

function installCombatHeaderMenuDismissListeners(tracker, trigger, menu) {
  removeCombatHeaderMenuDismissListeners(tracker);
  const isInside = target => Boolean(
    target instanceof Node &&
    (menu.element?.contains(target) || trigger?.contains(target))
  );
  const dismissOutside = event => {
    if (isInside(event.target)) return;
    void closeCombatHeaderMenu(tracker);
  };
  tracker._patCombatHeaderMenuOutsideHandler = dismissOutside;
  tracker._patCombatHeaderMenuClickHandler = dismissOutside;
  tracker._patCombatHeaderMenuEscapeHandler = event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    void closeCombatHeaderMenu(tracker);
  };
  document.addEventListener("pointerdown", tracker._patCombatHeaderMenuOutsideHandler, true);
  document.addEventListener("click", tracker._patCombatHeaderMenuClickHandler, true);
  document.addEventListener("keydown", tracker._patCombatHeaderMenuEscapeHandler, true);
}

function removeParticipantContextMenuDismissListeners(tracker) {
  for (const [property, type] of [
    ["_patParticipantMenuOutsideHandler", "pointerdown"],
    ["_patParticipantMenuClickHandler", "click"],
    ["_patParticipantMenuEscapeHandler", "keydown"]
  ]) {
    const handler = tracker?.[property];
    if (!handler) continue;
    document.removeEventListener(type, handler, true);
    tracker[property] = null;
  }
}

function closeParticipantContextMenu(tracker) {
  const menu = tracker?._patCombatantContextMenu;
  removeParticipantContextMenuDismissListeners(tracker);
  if (!menu?.element) return;
  try {
    const closing = menu.close?.({ animate: false });
    closing?.catch?.(error => console.warn(MODULE_ID + " | falha ao finalizar menu de participante.", error));
  } catch (error) {
    console.warn(MODULE_ID + " | falha ao finalizar menu de participante.", error);
  }
  menu.element.remove();
}

function installParticipantContextMenuDismissListeners(tracker, menu) {
  removeParticipantContextMenuDismissListeners(tracker);
  const dismissOutside = event => {
    if (menu.element?.contains(event.target)) return;
    closeParticipantContextMenu(tracker);
  };
  tracker._patParticipantMenuOutsideHandler = dismissOutside;
  tracker._patParticipantMenuClickHandler = dismissOutside;
  tracker._patParticipantMenuEscapeHandler = event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeParticipantContextMenu(tracker);
  };
  document.addEventListener("pointerdown", tracker._patParticipantMenuOutsideHandler, true);
  document.addEventListener("click", tracker._patParticipantMenuClickHandler, true);
  document.addEventListener("keydown", tracker._patParticipantMenuEscapeHandler, true);
}

function contextRow(target) {
  if (target instanceof HTMLElement) return target.closest(".pat-combatant");
  if (target?.[0] instanceof HTMLElement) return target[0].closest(".pat-combatant");
  return null;
}

function participantUuidFromContext(target) {
  return contextRow(target)?.dataset.participantUuid ?? null;
}

async function removeParticipantFromScene(scene, uuid) {
  if (!game.user?.isGM || !scene || !(scene.system.participantes ?? []).includes(uuid)) return;
  if (typeof game.op2?.tirarDaCena === "function") {
    await game.op2.tirarDaCena(scene, uuid);
  } else {
    await scene.update({
      "system.participantes": (scene.system.participantes ?? []).filter(value => value !== uuid),
      "system.agiram": (scene.system.agiram ?? []).filter(entry => entry.ator !== uuid)
    });
  }

  const layout = phaseLayout(scene);
  for (const phase of PHASES) {
    layout.phases[phase.key] = layout.phases[phase.key].filter(value => value !== uuid);
  }
  await scene.setFlag(MODULE_ID, "phaseLayout", layout);
  const states = deleteParticipantState(
    scene.getFlag(MODULE_ID, "participantStates") ?? {},
    uuid
  );
  if (Object.keys(states).length) await scene.setFlag(MODULE_ID, "participantStates", states);
  else await scene.unsetFlag(MODULE_ID, "participantStates");
  scheduleTrackerRender();
}

function getStatusIcons(actor) {
  const icons = new Map();
  const seenImages = new Set();
  for (const effect of actor?.effects ?? []) {
    if (effect.disabled || effect.isSuppressed || effect.duration?.expired || Number(effect.showIcon) === 0) continue;
    const img = effect.img;
    if (!img) continue;
    const key = effect.id ?? img;
    icons.set(key, {
      img,
      name: effect.name ?? "Efeito"
    });
    seenImages.add(img);
  }

  for (const statusId of actor?.statuses ?? []) {
    // Foundry v14+ exposes this config as an ID-keyed object; v13 used an
    // array. Support both shapes so system status icons remain visible.
    const status = CONFIG.statusEffects?.[statusId]
      ?? CONFIG.statusEffects?.find?.(effect => effect?.id === statusId)
      ?? null;
    const img = status?.img ?? status?.icon;
    if (!img || seenImages.has(img)) continue;
    const label = status.name ?? status.label ?? statusId;
    icons.set(statusId, { img, name: game.i18n.localize(label) });
    seenImages.add(img);
  }
  return [...icons.values()];
}

function effectDisplay(actor) {
  const effects = getStatusIcons(actor);
  return {
    visibleEffects: effects,
    hasEffects: effects.length > 0
  };
}

function buildEffectOverflowItem(effectIcon) {
  const item = document.createElement("div");
  item.className = "pat-effects-overflow-item";
  item.setAttribute("role", "listitem");

  const icon = effectIcon.querySelector(".pat-effect-icon");
  const image = document.createElement("img");
  image.className = "pat-effect-icon";
  image.src = icon?.currentSrc || icon?.src || "";
  image.alt = "";
  image.loading = "lazy";

  const name = effectIcon.dataset.effectName || effectIcon.title || icon?.title || "Efeito";
  image.title = name;
  const iconWrap = document.createElement("span");
  iconWrap.className = "pat-effect-icon-wrap";
  iconWrap.title = name;
  iconWrap.append(image);

  const label = document.createElement("span");
  label.textContent = name;
  item.append(iconWrap, label);
  return item;
}

function updateEffectOverflowArea(area) {
  const effects = area.querySelector(".pat-combatant-effects");
  const details = area.querySelector(".pat-effects-overflow");
  const summary = details?.querySelector(".pat-effects-overflow-trigger");
  const menu = details?.querySelector(".pat-effects-overflow-menu");
  if (!effects || !details || !summary || !menu) return;

  const icons = [...effects.querySelectorAll(":scope > .pat-effect-icon-wrap")];
  const areaWidth = area.clientWidth;
  if (!areaWidth || !icons.length) {
    details.hidden = true;
    return;
  }

  const firstIconWidth = icons[0].getBoundingClientRect().width
    || Number.parseFloat(getComputedStyle(icons[0]).width)
    || 14;
  const iconGap = Number.parseFloat(getComputedStyle(effects).columnGap) || 2;
  const totalIconWidth = icons.length * (firstIconWidth + iconGap) - iconGap;

  // Check whether every icon fits before reserving space for the +N trigger.
  if (totalIconWidth <= areaWidth) {
    icons.forEach(icon => { icon.hidden = false; });
    details.hidden = true;
    details.removeAttribute("open");
    menu.replaceChildren();
    return;
  }

  // Temporarily expose the trigger off-layout to measure its real width.
  const previousHidden = details.hidden;
  const previousVisibility = details.style.visibility;
  const previousPosition = details.style.position;
  details.hidden = false;
  details.style.visibility = "hidden";
  details.style.position = "absolute";
  const triggerWidth = summary.getBoundingClientRect().width || 26;
  details.style.visibility = previousVisibility;
  details.style.position = previousPosition;
  details.hidden = previousHidden;

  const availableForIcons = Math.max(0, areaWidth - triggerWidth - iconGap);
  const visibleCount = Math.min(
    icons.length - 1,
    Math.max(0, Math.floor((availableForIcons + iconGap) / (firstIconWidth + iconGap)))
  );
  const overflowIcons = icons.slice(visibleCount);
  icons.forEach((icon, index) => {
    icon.hidden = index >= visibleCount;
  });

  summary.textContent = "+" + overflowIcons.length;
  summary.title = "Mostrar os outros " + overflowIcons.length + " efeitos";
  summary.setAttribute("aria-label", "Mostrar os outros " + overflowIcons.length + " efeitos");
  menu.replaceChildren(...overflowIcons.map(buildEffectOverflowItem));
  details.hidden = overflowIcons.length === 0;
}

function refreshEffectOverflow(root) {
  if (!(root instanceof HTMLElement)) return;
  root._patEffectResizeObserver?.disconnect?.();
  const areas = [...root.querySelectorAll(".pat-combatant-effects-area")];
  for (const area of areas) updateEffectOverflowArea(area);

  if (typeof ResizeObserver !== "function" || !areas.length) return;
  const observer = new ResizeObserver(entries => {
    for (const entry of entries) updateEffectOverflowArea(entry.target);
  });
  areas.forEach(area => observer.observe(area));
  root._patEffectResizeObserver = observer;
}

async function advanceActionScenePhaseIfComplete(scene) {
  if (!game.user?.isGM || !scene?.system?.ativa || AUTO_ADVANCE_PENDING.has(scene)) return false;
  if (!PHASE_LABELS[scene.system.fase] || typeof game.op2?.avancarCena !== "function") return false;

  const startingRound = Number(scene.system.rodada) || 0;
  let transitions = 0;
  AUTO_ADVANCE_PENDING.add(scene);
  try {
    // Empty phases and phases whose participants are all defeated are complete
    // too. Skip them in sequence, then stop at the first phase with someone
    // able to act or as soon as the OP2 system starts the next round.
    while (transitions < PHASES.length && scene.system.ativa) {
      const phase = scene.system.fase;
      if (!PHASE_LABELS[phase]) break;
      const participants = phaseLayout(scene).phases[phase] ?? [];
      const acted = new Set((scene.system.agiram ?? []).map(entry => entry.ator));
      const complete = participants.every(uuid => {
        if (acted.has(uuid)) return true;
        const actor = resolveActor(uuid, scene);
        return getParticipantState(scene, uuid, actor).defeated;
      });
      if (!complete) break;

      await game.op2.avancarCena(scene);
      transitions += 1;
      if ((Number(scene.system.rodada) || 0) !== startingRound) break;
    }
    return transitions > 0;
  } finally {
    AUTO_ADVANCE_PENDING.delete(scene);
  }
}

async function toggleActed(scene, uuid) {
  if (scene?.system?.tipo === "furtividade") return toggleStealthSceneActed(scene, uuid);
  if (!game.user?.isGM || !(scene.system.participantes ?? []).includes(uuid)) return;
  const current = scene.system.agiram ?? [];
  const hasActed = current.some(entry => entry.ator === uuid);
  const next = hasActed
    ? current.filter(entry => entry.ator !== uuid)
    : [...current, { ator: uuid, fase: scene.system.fase ?? "" }];
  await scene.update({ "system.agiram": next });
  await advanceActionScenePhaseIfComplete(scene);

  const mirror = [...(game.combats ?? [])].find(candidate =>
    isMirrorCombat(candidate) &&
    candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  );
  refreshActivePhaseTurnMarkers(mirror);
  scheduleTrackerRender();
}

async function toggleParticipantState(tracker, scene, uuid, key) {
  if (!game.user?.isGM || !["hidden", "defeated"].includes(key)) return;
  if (!(scene.system.participantes ?? []).includes(uuid)) return;

  const actor = resolveActor(uuid, scene);
  const current = getParticipantState(scene, uuid, actor);
  const nextValue = !current[key];
  let combatant = await getMirrorCombatant(scene, uuid);

  // Ensure an active Action Scene has a native mirror so the exact same
  // Foundry token/defeated handlers can be used from either tracker UI.
  if (!combatant) {
    try {
      const mirror = await syncCombatMirror();
      combatant = mirror?.combatants?.find(entry =>
        entry.getFlag(MODULE_ID, "participantUuid") === uuid
      ) ?? await getMirrorCombatant(scene, uuid);
    } catch (error) {
      console.warn(MODULE_ID + " | não foi possível localizar o Combatant espelhado para sincronizar o token.", error);
    }
  }

  if (key === "hidden") {
    if (combatant && typeof tracker?.patToggleHidden === "function") {
      // Align a stale mirror flag with the Action Scene state, then delegate
      // to the same override used by the Foundry-native tracker button.
      if (Boolean(combatant.hidden) !== current.hidden) {
        await combatant.update({ hidden: current.hidden });
      }
      await tracker.patToggleHidden(combatant);
    }

    const tokenDocuments = participantTokenDocuments(uuid, actor);
    for (const tokenDocument of tokenDocuments) {
      if (Boolean(tokenDocument.hidden) !== nextValue) {
        await tokenDocument.update({ hidden: nextValue });
      }
    }
    if (combatant && Boolean(combatant.hidden) !== nextValue) {
      await combatant.update({ hidden: nextValue });
    }
  } else {
    if (combatant) {
      // The Foundry handler sets the Combatant defeated flag and the skull
      // overlay on its represented token. Align the source value first when
      // a previous version left the Scene flag and mirror out of sync.
      if (Boolean(combatant.defeated) !== current.defeated) {
        await combatant.update({ defeated: current.defeated });
      }
      if (typeof tracker?.patToggleDefeatedStatus === "function") {
        await tracker.patToggleDefeatedStatus(combatant);
      } else {
        await combatant.update({ defeated: nextValue });
        await (combatant.actor ?? actor)?.toggleStatusEffect?.(defeatedStatusId(), {
          active: nextValue,
          overlay: true
        });
      }
      if (Boolean(combatant.defeated) !== nextValue) {
        await combatant.update({ defeated: nextValue });
      }
      const representedActor = combatant.actor ?? actor;
      if (actorHasDefeatedStatus(representedActor) !== nextValue) {
        await representedActor?.toggleStatusEffect?.(defeatedStatusId(), {
          active: nextValue,
          overlay: true
        });
      }
    } else {
      // Fallback for a participant whose mirror could not be materialized.
      await actor?.toggleStatusEffect?.(defeatedStatusId(), {
        active: nextValue,
        overlay: true
      });
    }
  }

  const states = writeParticipantState(
    scene.getFlag(MODULE_ID, "participantStates") ?? {},
    uuid,
    { [key]: nextValue }
  );
  const updatedScene = await scene.setFlag(MODULE_ID, "participantStates", states);
  const persistedStates =
    updatedScene?.getFlag?.(MODULE_ID, "participantStates")
    ?? updatedScene?.flags?.[MODULE_ID]?.participantStates
    ?? scene.getFlag(MODULE_ID, "participantStates");
  const persisted = readParticipantState(persistedStates, uuid)?.[key];
  if (persisted !== nextValue) {
    throw new Error(
      "O estado do participante não foi confirmado na Cena de Ação " +
      "(esperado: " + nextValue + "; recebido: " + String(persisted) + ")."
    );
  }

  if (key === "defeated" && nextValue) {
    await advanceActionScenePhaseIfComplete(scene);
  }
  refreshActivePhaseTurnMarkers(combatant?.parent);
  scheduleTrackerRender();
}

function blankPhases() { return { geral: [], distancia: [], corpo: [] }; }

function phaseLayout(scene) {
  const round = Number(scene.system.rodada) || 0;
  const participants = new Set(scene.system.participantes ?? []);
  const stored = scene.getFlag(MODULE_ID, "phaseLayout");
  const phases = blankPhases();

  if (stored?.round === round && stored.phases) {
    for (const phase of PHASES) {
      const seen = new Set();
      phases[phase.key] = (Array.isArray(stored.phases[phase.key]) ? stored.phases[phase.key] : [])
        .filter(uuid => participants.has(uuid) && !seen.has(uuid) && seen.add(uuid));
    }
  } else {
    for (const action of scene.system.agiram ?? []) {
      if (PHASE_LABELS[action.fase] && participants.has(action.ator) && !phases[action.fase].includes(action.ator)) {
        phases[action.fase].push(action.ator);
      }
    }
  }

  const placed = new Set(PHASES.flatMap(p => phases[p.key]));
  for (const uuid of participants) if (!placed.has(uuid)) phases.geral.push(uuid);
  return { round, phases };
}

function nativeCombatForTracker(tracker) {
  // Prefer the actual viewed encounter, but never fall back to an ended Combat
  // that Foundry retained after clearing its Combatants.
  const candidates = [
    tracker?.viewed,
    ui?.combat?.viewed,
    game?.combat,
    ...(tracker?.combats ?? []),
    ...(game?.combats?.contents ?? game?.combats ?? [])
  ];
  const viewed = candidates.find(combat =>
    isSelectableTrackerCombat(combat) && !isMirrorCombat(combat)
  );
  if (viewed) return viewed;
  const combats = [...(game.combats?.contents ?? game.combats ?? [])]
    .filter(combat => isSelectableTrackerCombat(combat) && !isMirrorCombat(combat));
  return combats.find(combat => combat.active) ?? combats[0] ?? null;
}

function nativeCombatantOrder(combat) {
  const sortedTurns = Array.isArray(combat?.turns) ? [...combat.turns] : [];
  const seen = new Set(sortedTurns.map(combatant => combatant.id));
  // Keep unrolled real participants visible, but never expose internal
  // phase markers as participant rows in the Paranormal Tracker.
  const unrolled = [...(combat?.combatants ?? [])].filter(combatant =>
    !seen.has(combatant.id) && !isPhaseClockCombatant(combatant)
  );
  return [...sortedTurns, ...unrolled].filter(combatant => !isPhaseClockCombatant(combatant));
}

function nativeCombatPhaseLayout(combat) {
  const round = Math.max(0, Number(combat?.round) || 0);
  const combatants = nativeCombatantOrder(combat);
  const ids = new Set(combatants.map(entry => entry.id));
  const stored = combat?.getFlag?.(MODULE_ID, "improvisedPhaseLayout");
  const phases = blankPhases();

  if (stored?.round === round && stored.phases) {
    for (const phase of PHASES) {
      const seen = new Set();
      phases[phase.key] = (Array.isArray(stored.phases[phase.key]) ? stored.phases[phase.key] : [])
        .filter(id => ids.has(id) && !seen.has(id) && seen.add(id));
    }
  }

  // New combatants always enter in Geral. Existing phase assignments remain
  // stable when Foundry adds or removes Combatants during an encounter.
  const placed = new Set(PHASES.flatMap(phase => phases[phase.key]));
  for (const combatant of combatants) {
    if (!placed.has(combatant.id)) phases.geral.push(combatant.id);
  }
  return { round, phases, combatants };
}

function stealthDispositionPhase(combatant) {
  const dispositions = CONST.TOKEN_DISPOSITIONS ?? {};
  const token = combatant?.token;
  const disposition = token?.disposition
    ?? token?.document?.disposition
    ?? combatant?.actor?.prototypeToken?.disposition
    ?? dispositions.NEUTRAL
    ?? 0;
  const settingKey = disposition === (dispositions.FRIENDLY ?? 1)
    ? "stealthDispositionFriendly"
    : disposition === (dispositions.NEUTRAL ?? 0)
      ? "stealthDispositionNeutral"
      : disposition === (dispositions.SECRET ?? -2)
        ? "stealthDispositionSecret"
        : "stealthDispositionHostile";
  let configured = "allies";
  try {
    configured = game.settings.get(MODULE_ID, settingKey) ?? "allies";
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível ler a configuração de Disposition da Furtividade.", {
      settingKey, error
    });
  }
  return configured === "enemies" ? "inimigos" : "aliados";
}

function stealthSceneLayout(scene) {
  const participantUuids = new Set(scene?.system?.participantes ?? []);
  const stored = scene?.getFlag?.(MODULE_ID, "stealthTrackerLayout") ?? {};
  const phases = { aliados: [], inimigos: [] };
  const waiting = [];
  const storedWaiting = new Set(Array.isArray(stored.waiting) ? stored.waiting : []);
  const placed = new Set();

  // Actor state is authoritative. If it changes from waiting to false outside
  // the tracker, the saved Waiting membership sends the participant back to Allies.
  for (const uuid of participantUuids) {
    const actor = resolveActor(uuid, scene);
    if (actor?.system?.estado?.furtividade?.esperando === true) {
      waiting.push(uuid);
      placed.add(uuid);
    } else if (storedWaiting.has(uuid)) {
      phases.aliados.push(uuid);
      placed.add(uuid);
    }
  }
  for (const phase of STEALTH_PHASES) {
    const saved = Array.isArray(stored[phase.key]) ? stored[phase.key] : [];
    for (const uuid of saved) {
      if (!participantUuids.has(uuid) || placed.has(uuid)) continue;
      phases[phase.key].push(uuid);
      placed.add(uuid);
    }
  }
  for (const uuid of participantUuids) {
    if (placed.has(uuid)) continue;
    const actor = resolveActor(uuid, scene);
    const phase = actor?.type === "personagem" ? "aliados" : "inimigos";
    phases[phase].push(uuid);
    placed.add(uuid);
  }
  return { phases, waiting };
}

function stealthNativeLayout(combat) {
  const combatants = nativeCombatantOrder(combat);
  const participantIds = new Set(combatants.map(combatant => combatant.id));
  const stored = combat?.getFlag?.(MODULE_ID, "stealthTrackerLayout") ?? {};
  const phases = { aliados: [], inimigos: [] };
  const waiting = [];
  const storedWaiting = new Set(Array.isArray(stored.waiting) ? stored.waiting : []);
  const placed = new Set();

  for (const combatant of combatants) {
    if (combatant.actor?.system?.estado?.furtividade?.esperando === true) {
      waiting.push(combatant.id);
      placed.add(combatant.id);
    } else if (storedWaiting.has(combatant.id)) {
      phases.aliados.push(combatant.id);
      placed.add(combatant.id);
    }
  }
  for (const phase of STEALTH_PHASES) {
    const saved = Array.isArray(stored[phase.key]) ? stored[phase.key] : [];
    for (const id of saved) {
      if (!participantIds.has(id) || placed.has(id)) continue;
      phases[phase.key].push(id);
      placed.add(id);
    }
  }
  for (const combatant of combatants) {
    if (placed.has(combatant.id)) continue;
    phases[stealthDispositionPhase(combatant)].push(combatant.id);
    placed.add(combatant.id);
  }
  return { phases, waiting, combatants };
}

function stealthNativePhase(combat) {
  const phase = combat?.getFlag?.(MODULE_ID, "stealthCurrentPhase");
  return STEALTH_PHASE_LABELS[phase] ? phase : "aliados";
}

function stealthHideoutThreshold(scene = null, combat = null) {
  const raw = scene
    ? scene.getFlag?.(MODULE_ID, "stealthWaitingThreshold")
    : combat?.getFlag?.(MODULE_ID, "stealthWaitingThreshold");
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function stealthPlayerOwner(actor) {
  if (!actor) return null;
  const ownerLevel = CONST.DOCUMENT_OWNERSHIP_LEVELS?.OWNER ?? 3;
  return [...(game.users ?? [])].find(user =>
    !user.isGM && actor.testUserPermission?.(user, ownerLevel)
  ) ?? null;
}

function stealthPlayerColor(actor) {
  const owner = stealthPlayerOwner(actor);
  const raw = owner?.color?.css ?? owner?.color ?? "";
  const color = String(raw || "").trim();
  return /^#[0-9a-f]{3,8}$/i.test(color) ? color : "#9b3d48";
}

function canViewStealthHideout(actor) {
  if (game.user?.isGM) return true;
  let setting = "all";
  try {
    setting = game.settings.get(MODULE_ID, "stealthHideoutVisibility") ?? "all";
  } catch (_) {}
  if (setting === "own") return Boolean(actor?.isOwner);
  if (setting === "playerOwned") return Boolean(actor?.type === "personagem" && actor?.hasPlayerOwner);
  return true;
}

const STEALTH_TOKEN_OVERLAY_KEY = "_patStealthHideoutOverlay";

/**
 * Token overlays and Tracker data follow Token#isVisible for every user,
 * including the GM's controlled-Token perspective. The GM sees everything
 * again when no Token is controlled, matching Foundry's normal behavior.
 */
function tokenDocumentOrPlaceableVisibleToCurrentUser(tokenOrDocument) {
  if (!tokenOrDocument) return false;

  const isPlaceable = Boolean(tokenOrDocument.document);
  const document = isPlaceable ? tokenOrDocument.document : tokenOrDocument;
  const placeable = isPlaceable ? tokenOrDocument : document?.object;
  return Boolean(!document?.hidden && placeable?.isVisible);
}

function participantTokenDocumentsVisibleToCurrentUser(tokenDocuments = []) {
  return (tokenDocuments ?? []).some(tokenDocument =>
    tokenDocumentOrPlaceableVisibleToCurrentUser(tokenDocument)
  );
}

function combatantTokenVisibleToCurrentUser(combatant) {
  return tokenDocumentOrPlaceableVisibleToCurrentUser(combatant?.token);
}

function isTokenOverlayVisibleToCurrentUser(token) {
  return tokenDocumentOrPlaceableVisibleToCurrentUser(token);
}

function primaryTrackerCombat(tracker = ui?.combat) {
  // Match the Tracker's own selection precedence: a currently viewed Combat
  // wins over stale cached references from an earlier render/tab selection.
  const listed = [
    ...(tracker?.combats ?? []),
    ...(game?.combats?.contents ?? game?.combats ?? [])
  ];
  const candidates = [
    tracker?.viewed,
    ui?.combat?.viewed,
    game?.combat,
    ...listed.filter(combat => combat?.active),
    tracker?._patDisplayedCombat,
    tracker?._patCombatForPartsRender,
    ...listed
  ];
  return candidates.find(isSelectableTrackerCombat) ?? null;
}

function combatContainsActor(combat, actor) {
  if (!combat || !actor?.uuid) return false;
  return nativeCombatantOrder(combat).some(combatant =>
    actorForDocument(combatant.token ?? combatant.actor)?.uuid === actor.uuid
  );
}

function activeActionSceneForActor(actor) {
  if (!actor?.uuid) return null;
  return [activeStealthScene(), activePursuitScene()].find(scene =>
    scene && (scene.system?.participantes ?? []).some(uuid =>
      resolveActor(uuid, scene)?.uuid === actor.uuid
    )
  ) ?? null;
}

function tokenEncounterVisualContext(actor) {
  if (!actor?.uuid) return null;

  // The primary Tracker presentation wins over any unrelated saved Combat.
  const primary = primaryTrackerCombat();
  if (primary && combatContainsActor(primary, actor)) {
    const mode = trackerPresentationForCombat(primary);
    if (mode === "pursuit" || mode === "stealth") {
      return { mode, combat: primary, scene: isMirrorCombat(primary) ? actionSceneForCombat(primary, true) : null };
    }
  }

  // A generic/native Tracker still respects the active Action Scene for this Actor.
  const scene = activeActionSceneForActor(actor);
  if (scene?.system?.tipo === "perseguicao") return { mode: "pursuit", combat: null, scene };
  if (scene?.system?.tipo === "furtividade") return { mode: "stealth", combat: null, scene };
  return null;
}

function pursuitCombatForActor(actor) {
  const context = tokenEncounterVisualContext(actor);
  return context?.mode === "pursuit" ? context.combat : null;
}

function renderPursuitTokenOverlay(token, actor, combat, scene = null) {
  const state = actor.system?.estado?.perseguicao ?? {};
  const breath = Math.max(0, Math.floor(Number(state.folego) || 0));
  const advances = Math.max(0, Math.floor(Number(state.avanco) || 0));
  const roundRequirement = pursuitEncounterRoundRequirement(combat, scene);
  const showAlert = Boolean(game.user?.isGM && roundRequirement > 0 && advances < roundRequirement);
  if (!breath && !showAlert) return;

  const canEdit = Boolean(game.user?.isGM || actor.isOwner);
  const ownerColor = stealthPlayerColor(actor);
  const overlay = new PIXI.Container();
  overlay.name = "pat-pursuit-breath-overlay";
  overlay._patEncounterMode = "pursuit";
  const dieSize = stealthOp2DiceBaseSize();

  for (let index = 0; index < breath; index += 1) {
    overlay.addChild(makeStealthTokenBadge(token, {
      text: "6", die: "d6", color: ownerColor, index, size: dieSize
    }));
  }
  if (showAlert) {
    overlay.addChild(makeStealthTokenBadge(token, {
      text: "!", alert: true, index: breath, size: breath ? dieSize : 23
    }));
  }

  const size = breath ? dieSize : 23;
  const totalWidth = overlay.children.length * size + Math.max(0, overlay.children.length - 1) * 3;
  if (canEdit && breath > 0) {
    overlay.eventMode = "static";
    overlay.interactiveChildren = false;
    overlay.cursor = "pointer";
    overlay.hitArea = new PIXI.Rectangle(0, 0, totalWidth, size);
    overlay.on("pointertap", event => {
      const point = event.getLocalPosition(overlay);
      if (point.y < 0 || point.y > size || point.x < 0 || point.x > totalWidth) return;
      const index = Math.floor(point.x / (size + 3));
      const within = point.x - index * (size + 3);
      if (index < 0 || index >= breath || within > size) return;
      event.stopPropagation();
      void performPursuitAdvance(actor, combat, scene).catch(error => {
        console.error(MODULE_ID + " | falha ao rolar Avançar pelo dado de Fôlego no Token.", { actorUuid: actor.uuid, error });
        ui.notifications.error("Paranormal Action Tracker: não foi possível iniciar o teste de Avançar.");
      });
    });
  } else {
    overlay.eventMode = "passive";
  }

  const tokenLayer = canvas?.tokens;
  if (!tokenLayer?.addChild) {
    overlay.destroy({ children: true });
    return;
  }
  overlay.zIndex = 10000;
  tokenLayer.addChild(overlay);
  token[STEALTH_TOKEN_OVERLAY_KEY] = overlay;
  refreshStealthTokenOverlayPosition(token);
}

function tokenBelongsToStealthEncounter(token) {
  const actor = token?.actor ?? null;
  if (!["personagem", "npc"].includes(actor?.type)) return false;
  return tokenEncounterVisualContext(actor)?.mode === "stealth";
}

function removeStealthTokenOverlay(token) {
  const overlay = token?.[STEALTH_TOKEN_OVERLAY_KEY];
  if (!overlay) return;
  try {
    overlay.parent?.removeChild(overlay);
    overlay.destroy({ children: true });
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível remover o overlay de Furtividade do Token.", error);
  }
  delete token[STEALTH_TOKEN_OVERLAY_KEY];
}

const STEALTH_OP2_DICE_STYLE_CACHE = new Map();
let STEALTH_OP2_DICE_BASE_SIZE_CACHE = null;

function createStealthOp2DiceProbe(die = "d4") {
  const holder = document.createElement("button");
  holder.type = "button";
  holder.className = "pat-stealth-die";
  Object.assign(holder.style, {
    position: "absolute",
    left: "-10000px",
    top: "-10000px",
    visibility: "hidden",
    pointerEvents: "none",
    margin: "0"
  });
  const probe = document.createElement("span");
  probe.className = "op2-dado op2-dado--" + String(die ?? "d4").toLowerCase();
  holder.append(probe);
  (document.querySelector(".op2") ?? document.body).append(holder);
  return { holder, probe };
}

/** Exact rendered side length of the .op2-dado used inside a hideout row. */
function stealthOp2DiceBaseSize() {
  if (Number.isFinite(STEALTH_OP2_DICE_BASE_SIZE_CACHE)) {
    return STEALTH_OP2_DICE_BASE_SIZE_CACHE;
  }
  let probeContext = null;
  let size = 24;
  try {
    probeContext = createStealthOp2DiceProbe("d4");
    const style = getComputedStyle(probeContext.probe);
    const rect = probeContext.probe.getBoundingClientRect();
    size = rect.width || Number.parseFloat(style.width) || 24;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível medir o tamanho oficial do dado OP2; usando 24px.", error);
  } finally {
    probeContext?.holder.remove();
  }
  STEALTH_OP2_DICE_BASE_SIZE_CACHE = size;
  return size;
}

/**
 * Read the actual OP2 .op2-dado CSS used by the hideout row.
 * The probe has the same .pat-stealth-die parent as the real card, so its
 * dimensions, clip-path and typography are identical to the interface dice.
 */
function stealthOp2DiceStyle(die, size) {
  const key = String(die ?? "d4").toLowerCase();
  if (STEALTH_OP2_DICE_STYLE_CACHE.has(key)) {
    return STEALTH_OP2_DICE_STYLE_CACHE.get(key);
  }

  let result = null;
  let probeContext = null;
  try {
    probeContext = createStealthOp2DiceProbe(key);
    const probe = probeContext.probe;
    const style = getComputedStyle(probe);
    const rect = probe.getBoundingClientRect();
    const baseWidth = rect.width || Number.parseFloat(style.width) || 24;
    const scale = size / baseWidth;
    const clipPath = style.clipPath || style.webkitClipPath || "none";
    const polygon = clipPath.match(/^polygon\\((.*)\\)$/i);
    let points = null;
    if (polygon) {
      points = polygon[1].split(",").flatMap(point => {
        const coordinates = point.trim().match(/-?\\d*\\.?\\d+%?/g) ?? [];
        if (coordinates.length < 2) return [];
        return coordinates.slice(0, 2).map(value => {
          const number = Number.parseFloat(value);
          return value.endsWith("%") ? (number / 100) * size : number * scale;
        });
      });
      if (points.length < 6 || points.length % 2 !== 0) points = null;
    }
    result = {
      points,
      isCircle: key === "d20" || style.borderRadius === "50%",
      fontFamily: style.fontFamily || "Oswald, Arial Narrow, sans-serif",
      fontWeight: style.fontWeight || "700",
      fontSize: (Number.parseFloat(style.fontSize) || 13.12) * scale,
      color: style.color || "#ffffff",
      alignItems: style.alignItems || "center",
      paddingBottom: (Number.parseFloat(style.paddingBottom) || 0) * scale,
      lineHeight: (Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) || 13.12) * scale,
      boxWidth: baseWidth
    };
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível ler os estilos oficiais de dados do OP2; usando a geometria equivalente.", error);
  } finally {
    probeContext?.holder.remove();
  }

  result ??= {
    points: stealthDiePolygonFallback(key, size),
    isCircle: key === "d20",
    fontFamily: "Oswald, Arial Narrow, sans-serif",
    fontWeight: "700",
    fontSize: size * (key === "d4" ? 0.48 : key === "d6" ? 0.55 : 0.47),
    color: "#ffffff",
    alignItems: key === "d4" ? "end" : "center",
    paddingBottom: key === "d4" ? size * 0.065 : 0,
    lineHeight: size * 0.55,
    boxWidth: size
  };
  STEALTH_OP2_DICE_STYLE_CACHE.set(key, result);
  return result;
}

/** Fallback copied from styles/parciais/_dados.scss in OP2. */
function stealthDiePolygonFallback(dado, size) {
  const point = (x, y) => [x * size, y * size];
  const points = {
    d4: [[0.5, 0.02], [0.98, 0.94], [0.02, 0.94]],
    d6: [[0.04, 0.04], [0.96, 0.04], [0.96, 0.96], [0.04, 0.96]],
    d8: [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]],
    d10: [[0.5, 0], [0.98, 0.36], [0.8, 0.98], [0.2, 0.98], [0.02, 0.36]],
    d12: [[0.3, 0.02], [0.7, 0.02], [0.98, 0.3], [0.98, 0.7], [0.7, 0.98], [0.3, 0.98], [0.02, 0.7], [0.02, 0.3]]
  };
  return (points[dado] ?? points.d4).flatMap(([x, y]) => point(x, y));
}

function stealthDiePolygon(dado, size, style = null) {
  const op2Style = style ?? stealthOp2DiceStyle(dado, size);
  return op2Style.points ?? stealthDiePolygonFallback(dado, size);
}

function makeStealthTokenBadge(token, { text, die = null, color = "#9b3d48", index = -1, alert = false, size: requestedSize = null }) {
  const size = Number(requestedSize) || (alert ? 23 : stealthOp2DiceBaseSize());
  const badge = new PIXI.Container();
  badge.eventMode = "none";
  badge.position.set(Math.max(0, index) * (size + 3), 0);
  badge.hitArea = new PIXI.Rectangle(0, 0, size, size);

  // Foundry v14 exposes the original Pixi drawing API as LegacyGraphics.
  const GraphicsClass = PIXI.LegacyGraphics ?? PIXI.Graphics;
  const shape = new GraphicsClass();
  const fillColor = typeof color === "number"
    ? color
    : Number.parseInt(String(color).replace(/^#/, ""), 16);
  const safeFillColor = Number.isFinite(fillColor) ? fillColor : 0x9b3d48;
  const op2Style = alert ? null : stealthOp2DiceStyle(die, size);

  if (!alert) {
    // Match the flat silhouettes of the system's official .op2-dado classes.
    shape.beginFill(safeFillColor, 1);
    if (op2Style?.isCircle || die === "d20") {
      shape.drawCircle(size / 2, size / 2, size / 2);
    } else {
      shape.drawPolygon(stealthDiePolygon(die, size, op2Style));
    }
    shape.endFill();
    badge.addChild(shape);
  }

  let labelText = String(text);
  let labelStyle;
  if (alert) {
    // Use the exact Font Awesome glyph and color from the participant-card
    // warning (.pat-stealth-name-alert), rather than a separate circle badge.
    const iconProbe = document.createElement("i");
    iconProbe.className = "fa-solid fa-triangle-exclamation pat-stealth-name-alert pat-stealth-acted-alert";
    Object.assign(iconProbe.style, {
      position: "absolute",
      left: "-10000px",
      top: "-10000px",
      margin: "0",
      fontSize: `${size * 0.74}px`,
      visibility: "hidden",
      pointerEvents: "none"
    });
    document.body.append(iconProbe);
    try {
      const iconStyle = getComputedStyle(iconProbe, "::before");
      const baseStyle = getComputedStyle(iconProbe);
      const content = iconStyle.content ?? "";
      const codepoint = content.match(/\\([0-9a-f]{1,6})/i)?.[1];
      labelText = codepoint ? String.fromCodePoint(Number.parseInt(codepoint, 16)) : String.fromCharCode(0xf071);
      labelStyle = {
        fontFamily: iconStyle.fontFamily || "Font Awesome 6 Pro",
        fontSize: size * 0.74,
        fontWeight: iconStyle.fontWeight || "900",
        fill: baseStyle.color || "#e2b84d",
        align: "center"
      };
    } finally {
      iconProbe.remove();
    }
  } else {
    labelStyle = {
      fontFamily: op2Style?.fontFamily ?? "Oswald, Arial Narrow, sans-serif",
      fontSize: op2Style?.fontSize ?? size * 0.52,
      fontWeight: op2Style?.fontWeight ?? "700",
      fill: "#ffffff",
      align: "center"
    };
  }
  const label = new PIXI.Text(labelText, labelStyle);
  const rendererResolution = Number(canvas?.app?.renderer?.resolution) || 1;
  label.resolution = Math.max(3, Math.ceil(rendererResolution * 2));
  label.roundPixels = false;
  label.updateText?.();
  label.anchor.set(0.5);
  // Keep the number's visual center in the center of every die's bounding
  // box. In particular, do not apply the system's sheet-only d4 bottom offset
  // to the map overlay.
  label.position.set(size / 2, size / 2);
  badge.addChild(label);
  return badge;
}

function stealthActorPhaseInEncounter(actor, combat, scene) {
  if (!actor?.uuid) return null;
  if (scene?.system?.tipo === "furtividade") {
    const uuid = (scene.system.participantes ?? []).find(candidate =>
      resolveActor(candidate, scene)?.uuid === actor.uuid
    );
    if (!uuid) return null;
    const layout = stealthSceneLayout(scene);
    if (layout.waiting.includes(uuid)) return "esperando";
    for (const phase of STEALTH_PHASES) {
      if (layout.phases[phase.key].includes(uuid)) return phase.key;
    }
    return null;
  }
  if (combat && !isMirrorCombat(combat) && trackerPresentationForCombat(combat) === "stealth") {
    const combatant = [...(combat.combatants ?? [])].find(entry =>
      (actorForDocument(entry.token ?? entry.actor) ?? entry.actor)?.uuid === actor.uuid
    );
    if (!combatant) return null;
    const layout = stealthNativeLayout(combat);
    if (layout.waiting.includes(combatant.id)) return "esperando";
    for (const phase of STEALTH_PHASES) {
      if (layout.phases[phase.key].includes(combatant.id)) return phase.key;
    }
  }
  return null;
}

function renderStealthTokenOverlay(token) {
  removeStealthTokenOverlay(token);
  const actor = token?.actor ?? null;
  if (!actor || !isTokenOverlayVisibleToCurrentUser(token)) return;
  const encounter = tokenEncounterVisualContext(actor);
  if (!encounter) return;
  if (encounter.mode === "pursuit") {
    renderPursuitTokenOverlay(token, actor, encounter.combat, encounter.scene);
    return;
  }
  if (encounter.mode !== "stealth" || !canViewStealthHideout(actor)) return;
  // Only player characters assigned to Allies need a hideout warning. Enemies
  // and the Waiting band are not expected to roll these dice.
  if (actor.type !== "personagem" ||
      stealthActorPhaseInEncounter(actor, encounter.combat, encounter.scene) !== "aliados") return;
  const { hideout } = stealthActorProgress(actor);
  if (!hideout.length && stealthActorIsDefeated(actor)) return;
  const canEdit = Boolean(game.user?.isGM || actor.isOwner);
  const ownerColor = stealthPlayerColor(actor);
  const overlay = new PIXI.Container();
  overlay.name = "pat-stealth-hideout-overlay";
  overlay._patEncounterMode = "stealth";

  if (!hideout.length) {
    overlay.addChild(makeStealthTokenBadge(token, { text: "!", alert: true, size: 23 }));
  } else {
    const dieSize = stealthOp2DiceBaseSize();
    hideout.forEach((die, index) => {
      const dado = String(die.dado ?? "d4").toLowerCase();
      overlay.addChild(makeStealthTokenBadge(token, {
        text: Number(die.valor) || 0,
        die: dado,
        color: ownerColor,
        index,
        size: dieSize
      }));
    });
  }

  const count = Math.max(1, overlay.children.length);
  const size = hideout.length ? stealthOp2DiceBaseSize() : 23;
  const totalWidth = count * size + Math.max(0, count - 1) * 3;

  // Handle clicks on the overlay as a whole. A Token may change how its
  // child display objects participate in PIXI hit testing; relying on a
  // pointertap listener on each tiny badge makes removal inconsistent.
  // The explicit hitArea keeps the clickable region exactly over the icons.
  if (canEdit) {
    overlay.eventMode = "static";
    overlay.interactiveChildren = false;
    overlay.cursor = "pointer";
    overlay.hitArea = new PIXI.Rectangle(0, 0, totalWidth, size);
    overlay.on("pointertap", event => {
      const point = event.getLocalPosition(overlay);
      if (point.y < 0 || point.y > size || point.x < 0 || point.x > totalWidth) return;

      if (!hideout.length) {
        event.stopPropagation();
        void addManualStealthHideoutDie(actor).catch(error => {
          console.error(MODULE_ID + " | falha ao adicionar um dado de esconderijo pelo overlay do Token.", error);
          ui.notifications.error("Paranormal Action Tracker: não foi possível adicionar o dado de esconderijo.");
        });
        return;
      }

      const spacing = size + 3;
      const index = Math.floor(point.x / spacing);
      const insideBadge = point.x - index * spacing;
      if (index < 0 || index >= hideout.length || insideBadge > size) return;

      event.stopPropagation();
      void removeStealthHideoutDie(actor, index).catch(error => {
        console.error(MODULE_ID + " | falha ao remover dado de esconderijo pelo overlay do Token.", error);
        ui.notifications.error("Paranormal Action Tracker: não foi possível remover este dado de esconderijo.");
      });
    });
  } else {
    overlay.eventMode = "passive";
  }

  // Keep the overlay as a sibling in the Token layer, not as a child of the
  // Token. Its icons sit above the Token's own bounds; nested hit testing can
  // otherwise reject pointer input before it reaches those out-of-bounds children.
  const tokenLayer = canvas?.tokens;
  if (!tokenLayer?.addChild) {
    overlay.destroy({ children: true });
    return;
  }
  overlay.zIndex = 10000;
  tokenLayer.addChild(overlay);
  token[STEALTH_TOKEN_OVERLAY_KEY] = overlay;
  refreshStealthTokenOverlayPosition(token);
}

/**
 * Update overlay visibility without rebuilding its PIXI contents on every
 * vision refresh. A Token that enters the player's view gets its overlay
 * created; one that leaves view has its overlay hidden immediately.
 */
function syncStealthTokenOverlayVisibility(token) {
  if (!token) return;
  const visible = isTokenOverlayVisibleToCurrentUser(token);
  const overlay = token[STEALTH_TOKEN_OVERLAY_KEY];
  if (!visible) {
    if (overlay) overlay.visible = false;
    return;
  }
  if (overlay) {
    overlay.visible = true;
    return;
  }
  renderStealthTokenOverlay(token);
}

function refreshStealthTokenOverlayVisibility() {
  for (const token of canvas?.tokens?.placeables ?? []) {
    syncStealthTokenOverlayVisibility(token);
  }
}

function refreshStealthTokenOverlays(actor = null, { repositionOnly = false } = {}) {
  for (const token of canvas?.tokens?.placeables ?? []) {
    if (actor && token.actor?.uuid !== actor.uuid) continue;
    if (repositionOnly && token?.[STEALTH_TOKEN_OVERLAY_KEY]) {
      refreshStealthTokenOverlayPosition(token);
      continue;
    }
    renderStealthTokenOverlay(token);
  }
}

function refreshStealthTokenOverlayPosition(token) {
  const overlay = token?.[STEALTH_TOKEN_OVERLAY_KEY];
  const tokenLayer = canvas?.tokens;
  if (!overlay || !tokenLayer?.addChild || !token?.getGlobalPosition) return;

  const actor = token.actor;
  const hideout = stealthActorProgress(actor).hideout;
  const pursuitBreath = Math.max(0, Math.floor(Number(actor?.system?.estado?.perseguicao?.folego) || 0));
  const isPursuitOverlay = overlay._patEncounterMode === "pursuit";
  const size = isPursuitOverlay
    ? (pursuitBreath ? stealthOp2DiceBaseSize() : 23)
    : (hideout.length ? stealthOp2DiceBaseSize() : 23);
  const width = Number(token.w) || (Number(token.document?.width) || 1) * (canvas.grid?.size ?? 100);
  const totalWidth = overlay.children.length * size + Math.max(0, overlay.children.length - 1) * 3;

  // Convert the Token's world/global origin into the Token layer's local space.
  // This keeps the overlay attached through pan/zoom, token movement and refresh,
  // while leaving its interactive bounds independent from the Token's bounds.
  const globalPosition = token.getGlobalPosition();
  const layerPosition = tokenLayer.toLocal(globalPosition);
  overlay.position.set(
    layerPosition.x + (width - totalWidth) / 2,
    layerPosition.y - size - 5
  );

  if (overlay.parent !== tokenLayer) {
    overlay.parent?.removeChild(overlay);
    tokenLayer.addChild(overlay);
  }
  overlay.zIndex = 10000;
  if (tokenLayer.children?.length) {
    tokenLayer.setChildIndex(overlay, tokenLayer.children.length - 1);
  }
}

function stealthActorProgress(actor) {
  const systemState = actor?.system?.estado?.furtividade ?? {};
  const npcHideout = actor?.type === "npc"
    ? actor.getFlag?.(MODULE_ID, "stealthHideoutDice")
    : null;
  const hideout = actor?.type === "npc"
    ? (Array.isArray(npcHideout) ? npcHideout : [])
    : (Array.isArray(systemState.esconderijo) ? systemState.esconderijo : []);
  const state = actor?.type === "npc"
    ? {
        ...systemState,
        esconderijo: hideout,
        testou: Boolean(actor.getFlag?.(MODULE_ID, "stealthHideoutTested"))
      }
    : systemState;
  const advances = Math.max(0, Math.floor(Number(state.avancos) || 0));
  const diceSum = hideout.reduce((sum, die) => sum + (Number(die.valor) || 0), 0);
  return { state, hideout, advances, diceSum };
}

function stealthPreparationContext(actor) {
  const tracker = ui?.combat;
  const candidates = [
    tracker?._patDisplayedCombat,
    tracker?._patCombatForPartsRender,
    tracker?.viewed,
    game?.combat
  ].filter(Boolean);
  const combat = candidates.find(candidate =>
    trackerPresentationForCombat(candidate) === "stealth" &&
    nativeCombatantOrder(candidate).some(combatant =>
      actorForDocument(combatant.token ?? combatant.actor)?.uuid === actor?.uuid
    )
  ) ?? null;

  if (combat) {
    const scene = isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null;
    return {
      isPreparation: scene ? !Boolean(scene.system?.ativa) : !Boolean(combat.started),
      scene,
      combat
    };
  }

  const scene = [...(game?.actors ?? [])].find(candidate =>
    candidate?.type === "cena-acao" &&
    candidate.system?.tipo === "furtividade" &&
    (candidate.system?.participantes ?? []).some(uuid =>
      resolveActor(uuid, candidate)?.uuid === actor?.uuid
    )
  ) ?? null;
  return {
    isPreparation: Boolean(scene && !scene.system?.ativa),
    scene,
    combat: null
  };
}

async function markTrackerPreparedStealthHideout(actor) {
  if (!actor?.setFlag || !stealthPreparationContext(actor).isPreparation) return false;
  const progress = stealthActorProgress(actor);
  await actor.setFlag(MODULE_ID, "stealthPreparedHideout", {
    hideout: foundry.utils.deepClone(progress.hideout),
    tested: Boolean(progress.state?.testou)
  });
  return true;
}

async function restoreTrackerPreparedStealthHideout(actor, prepared = null) {
  if (!actor) return false;
  const saved = prepared ?? actor.getFlag?.(MODULE_ID, "stealthPreparedHideout");
  if (!saved || !Array.isArray(saved.hideout)) return false;

  if (actor.type === "npc") {
    await actor.setFlag(MODULE_ID, "stealthHideoutDice", foundry.utils.deepClone(saved.hideout));
    await actor.setFlag(MODULE_ID, "stealthHideoutTested", Boolean(saved.tested));
  } else {
    await actor.update({
      "system.estado.furtividade.esconderijo": foundry.utils.deepClone(saved.hideout),
      "system.estado.furtividade.testou": Boolean(saved.tested)
    });
  }
  if (actor.getFlag?.(MODULE_ID, "stealthPreparedHideout") !== undefined) {
    await actor.unsetFlag(MODULE_ID, "stealthPreparedHideout");
  }
  return true;
}

function sortStealthRows(rows) {
  let order = "alphabetical";
  try {
    order = game.settings.get(MODULE_ID, "stealthSortOrder") ?? "alphabetical";
  } catch (_) {}
  return [...rows].sort((a, b) => {
    if (order === "advances" && b.advances !== a.advances) return b.advances - a.advances;
    if (order === "hideoutSum" && b.hideoutSum !== a.hideoutSum) return b.hideoutSum - a.hideoutSum;
    return ACTOR_NAME_COLLATOR.compare(a.name, b.name) || a.uuid.localeCompare(b.uuid);
  });
}

function stealthParticipantRow({
  actor, uuid, combatantId = "", img = "", isHidden = false, isDefeated = false,
  isActed = false, phaseKey = "aliados", waiting = false, order = 0, threshold = 0,
  tokenDataVisible = false, started = true
}) {
  if (!actor) return null;
  const { state, hideout, advances, diceSum } = stealthActorProgress(actor);
  // Native Combatants and Action Scene participants use the same dead-state
  // resolver, including Active Effects added outside this tracker.
  isDefeated = Boolean(isDefeated || actorHasDefeatedStatus(actor));
  const canViewData = canViewStealthHideout(actor) && tokenDataVisible;
  const playerColor = stealthPlayerColor(actor);
  const hideoutDice = canViewData ? hideout.map((die, index) => ({
    dado: String(die.dado ?? "d4").toLowerCase(),
    valor: Number(die.valor) || 0,
    index,
    playerColor
  })) : [];
  const conditionKeys = [...(actor.system?.estado?.condicoes ?? [])];
  const conditions = conditionKeys.map(condition =>
    game.i18n.localize("OP2.Condicao." + condition)
  );
  const effects = effectDisplay(actor);
  const waitingStatusItems = [
    ...conditionKeys.map((condition, index) => ({
      name: conditions[index],
      iconClass: STEALTH_CONDITION_ICONS[conditionKeys[index]] ?? "fa-solid fa-circle-exclamation",
      img: ""
    })),
    ...effects.visibleEffects.map(effect => ({
      name: effect.name,
      img: effect.img,
      iconClass: ""
    }))
  ];
  const isStealthAlly = actor.type === "personagem" && phaseKey === "aliados" && !waiting;
  const canRollStealthHideout = Boolean(canViewData && isStealthAlly && !isDefeated && (game.user?.isGM || actor.isOwner));
  const hasRolledStealthHideout = Boolean(state.testou);
  const isReady = Boolean(started && !isDefeated && threshold && advances >= threshold && !waiting && isStealthAlly);
  return {
    uuid,
    actorUuid: actor.uuid,
    combatantId,
    name: actor.name ?? "Participante",
    img: img || actor.prototypeToken?.texture?.src || actor.img || "icons/svg/mystery-man.svg",
    isActed,
    isHidden,
    isDefeated,
    conditions,
    ...effects,
    waitingStatusItems,
    canDrag: Boolean(game.user?.isGM),
    canControl: Boolean(game.user?.isGM),
    canEditStealthData: Boolean(actor.type === "personagem" && (game.user?.isGM || actor.isOwner)),
    canRollStealthHideout,
    hasRolledStealthHideout,
    showInitialStealthHideoutRoll: Boolean(started && canRollStealthHideout && !hasRolledStealthHideout),
    isStealthAlly,
    isStealthNoHideout: Boolean(started && !isDefeated && isStealthAlly && canViewData && hideout.length === 0),
    isStealthReady: isReady,
    stealthDataVisible: canViewData,
    hideoutDice,
    advanceSegments: started ? Array.from({ length: Math.min(advances, 60) }, (_value, index) => ({ index })) : [],
    advances: started ? advances : 0,
    hideoutSum: canViewData ? diceSum : 0,
    playerColor,
    isWaiting: waiting,
    order,
    actedTitle: isActed ? "Desmarcar como já agiu" : "Marcar como já agiu",
    hiddenTitle: isHidden ? "Mostrar no Combat Tracker para os jogadores" : "Ocultar no Combat Tracker para os jogadores",
    defeatedTitle: isDefeated ? "Desmarcar como derrotado" : "Marcar como derrotado"
  };
}

function prepareStealthActionSceneContext(scene, combat) {
  const layout = stealthSceneLayout(scene);
  const participantUuids = [
    ...STEALTH_PHASES.flatMap(phase => layout.phases[phase.key] ?? []),
    ...layout.waiting
  ];
  const tokenIndex = participantTokenDocumentIndex(scene, participantUuids);
  const acted = new Set((scene.system.agiram ?? []).map(entry => entry.ator));
  const mirrorCombatants = new Map();
  for (const combatant of combat?.combatants ?? []) {
    const uuid = combatant.getFlag?.(MODULE_ID, "participantUuid");
    if (uuid) mirrorCombatants.set(uuid, combatant);
  }
  const savedStates = scene.getFlag(MODULE_ID, "participantStates") ?? {};
  const buildRow = (uuid, phaseKey, waiting = false, index = 0) => {
    const actor = resolveActor(uuid, scene);
    if (!actor) return null;
    const state = getParticipantState(scene, uuid, actor, savedStates, tokenIndex);
    if (!game.user?.isGM && state.hidden) return null;
    const mirrorCombatant = mirrorCombatants.get(uuid);
    const tokenDocuments = participantTokenDocuments(uuid, actor, tokenIndex);
    const token = tokenDocuments.find(document =>
      document.parent?.id === canvas?.scene?.id
    );
    return stealthParticipantRow({
      actor,
      uuid,
      combatantId: mirrorCombatant?.id ?? "",
      img: mirrorCombatant?.token?.texture?.src
        ?? token?.texture?.src
        ?? mirrorCombatant?.texture?.src
        ?? mirrorCombatant?.img
        ?? "",
      isHidden: state.hidden,
      isDefeated: state.defeated,
      isActed: acted.has(uuid),
      phaseKey,
      waiting,
      order: index,
      threshold: stealthHideoutThreshold(scene, null),
      tokenDataVisible: participantTokenDocumentsVisibleToCurrentUser(tokenDocuments),
      started: Boolean(scene.system.ativa)
    });
  };
  const phases = STEALTH_PHASES.map(phase => {
    const participants = sortStealthRows((layout.phases[phase.key] ?? [])
      .map((uuid, index) => buildRow(uuid, phase.key, false, index))
      .filter(Boolean));
    return {
      key: phase.key,
      label: phase.label,
      isCurrent: (scene.system.fase === "criaturas" ? "inimigos" : "aliados") === phase.key,
      count: participants.length,
      participants
    };
  });
  const waitingParticipants = sortStealthRows(layout.waiting
    .map((uuid, index) => buildRow(uuid, "esperando", true, index))
    .filter(Boolean));
  const currentPhaseKey = scene.system.fase === "criaturas" ? "inimigos" : "aliados";
  return {
    hasScene: true,
    isStealth: true,
    initiativeIcon: nativeInitiativeIcon(),
    isNativeCombat: false,
    isStealthStarted: Boolean(scene.system.ativa),
    isCombatStarted: Boolean(scene.system.ativa),
    canControl: Boolean(game.user?.isGM),
    sceneName: scene.name,
    brandName: scene.name || "ACTION TRACKER",
    round: scene.system.rodada,
    currentPhaseKey,
    currentPhaseLabel: STEALTH_PHASE_LABELS[currentPhaseKey],
    isFirstPhase: currentPhaseKey === "aliados",
    isLastPhase: currentPhaseKey === "inimigos",
    isFirstRound: Number(scene.system.rodada) <= 1,
    phases,
    waitingParticipants,
    waitingCount: waitingParticipants.length,
    dragHint: game.user?.isGM
      ? "Arraste os participantes entre Aliados, Inimigos e a faixa superior."
      : ""
  };
}

function prepareNativeStealthContext(combat) {
  const layout = stealthNativeLayout(combat);
  const currentPhase = stealthNativePhase(combat);
  const round = Math.max(0, Number(combat?.round) || 0);
  const actedRecord = combat?.getFlag?.(MODULE_ID, "stealthActed") ?? {};
  const acted = new Set(
    actedRecord.round === round && Array.isArray(actedRecord.ids) ? actedRecord.ids : []
  );
  const combatantsById = new Map(layout.combatants.map(combatant => [combatant.id, combatant]));
  const buildRow = (id, phaseKey, waiting = false, index = 0) => {
    const combatant = combatantsById.get(id);
    if (!combatant) return null;
    const actor = combatant.actor ?? null;
    if (!actor || (!game.user?.isGM && combatant.hidden)) return null;
    return stealthParticipantRow({
      actor,
      uuid: combatant.id,
      actorUuid: combatant.token?.uuid ?? actor.uuid,
      combatantId: combatant.id,
      img: combatant.texture?.src ?? combatant.img ?? "",
      isHidden: Boolean(combatant.hidden),
      isDefeated: Boolean(combatant.defeated),
      isActed: acted.has(combatant.id),
      phaseKey,
      waiting,
      order: index,
      threshold: stealthHideoutThreshold(null, combat),
      tokenDataVisible: combatantTokenVisibleToCurrentUser(combatant),
      started: Boolean(combat?.started)
    });
  };
  const phases = STEALTH_PHASES.map(phase => {
    const participants = sortStealthRows((layout.phases[phase.key] ?? [])
      .map((id, index) => buildRow(id, phase.key, false, index))
      .filter(Boolean));
    return {
      key: phase.key,
      label: phase.label,
      isCurrent: currentPhase === phase.key,
      count: participants.length,
      participants
    };
  });
  const waitingParticipants = sortStealthRows(layout.waiting
    .map((id, index) => buildRow(id, "esperando", true, index))
    .filter(Boolean));
  return {
    hasScene: true,
    isStealth: true,
    initiativeIcon: nativeInitiativeIcon(),
    isNativeCombat: true,
    isNativeStarted: Boolean(combat?.started),
    isStealthStarted: Boolean(combat?.started),
    isCombatStarted: Boolean(combat?.started),
    canControl: Boolean(game.user?.isGM),
    sceneName: combat?.name ?? "Furtividade",
    brandName: "ACTION TRACKER",
    round,
    currentPhaseKey: currentPhase,
    currentPhaseLabel: STEALTH_PHASE_LABELS[currentPhase],
    isFirstPhase: currentPhase === "aliados",
    isLastPhase: currentPhase === "inimigos",
    isFirstRound: round <= 1,
    phases,
    waitingParticipants,
    waitingCount: waitingParticipants.length,
    dragHint: game.user?.isGM
      ? "Arraste os participantes entre Aliados, Inimigos e a faixa superior."
      : ""
  };
}

async function saveStealthSceneMove(scene, uuid, targetPhase, targetIndex = 0) {
  if (!game.user?.isGM || !scene || !(scene.system.participantes ?? []).includes(uuid)) return;
  if (!["aliados", "inimigos", "esperando"].includes(targetPhase)) return;
  const layout = stealthSceneLayout(scene);
  const sourceWasWaiting = layout.waiting.includes(uuid);
  layout.waiting = layout.waiting.filter(value => value !== uuid);
  for (const phase of STEALTH_PHASES) {
    layout.phases[phase.key] = layout.phases[phase.key].filter(value => value !== uuid);
  }
  const destinationKey = targetPhase === "esperando"
    ? "esperando"
    : sourceWasWaiting ? "aliados" : targetPhase;
  const destination = destinationKey === "esperando"
    ? layout.waiting
    : layout.phases[destinationKey];
  if (!destination.includes(uuid)) {
    const index = Math.max(0, Math.min(Number(targetIndex) || 0, destination.length));
    destination.splice(index, 0, uuid);
  }
  await scene.setFlag(MODULE_ID, "stealthTrackerLayout", {
    aliados: layout.phases.aliados,
    inimigos: layout.phases.inimigos,
    waiting: layout.waiting
  });
  const movedActor = resolveActor(uuid, scene);
  if (
    movedActor?.type === "personagem" &&
    movedActor.system?.estado?.furtividade &&
    Boolean(movedActor.system.estado.furtividade.esperando) !== (destinationKey === "esperando")
  ) {
    await movedActor.update({
      "system.estado.furtividade.esperando": destinationKey === "esperando"
    });
  }
  refreshStealthTokenOverlays(movedActor);
  const mirror = [...(game.combats ?? [])].find(candidate =>
    isMirrorCombat(candidate) && candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  );
  refreshActivePhaseTurnMarkers(mirror);
  scheduleTrackerRender(0);
}

async function saveStealthNativeMove(combat, combatantId, targetPhase, targetIndex = 0) {
  if (!game.user?.isGM || !combat || !combatantId) return;
  if (!["aliados", "inimigos", "esperando"].includes(targetPhase)) return;
  const layout = stealthNativeLayout(combat);
  if (!layout.combatants.some(combatant => combatant.id === combatantId)) return;
  const sourceWasWaiting = layout.waiting.includes(combatantId);
  layout.waiting = layout.waiting.filter(value => value !== combatantId);
  for (const phase of STEALTH_PHASES) {
    layout.phases[phase.key] = layout.phases[phase.key].filter(value => value !== combatantId);
  }
  const destinationKey = targetPhase === "esperando"
    ? "esperando"
    : sourceWasWaiting ? "aliados" : targetPhase;
  const destination = destinationKey === "esperando"
    ? layout.waiting
    : layout.phases[destinationKey];
  if (!destination.includes(combatantId)) {
    const index = Math.max(0, Math.min(Number(targetIndex) || 0, destination.length));
    destination.splice(index, 0, combatantId);
  }
  await combat.setFlag(MODULE_ID, "stealthTrackerLayout", {
    aliados: layout.phases.aliados,
    inimigos: layout.phases.inimigos,
    waiting: layout.waiting
  });
  const movedCombatant = layout.combatants.find(entry => entry.id === combatantId);
  const movedActor = movedCombatant?.actor ?? null;
  if (
    movedActor?.type === "personagem" &&
    movedActor.system?.estado?.furtividade &&
    Boolean(movedActor.system.estado.furtividade.esperando) !== (destinationKey === "esperando")
  ) {
    await movedActor.update({
      "system.estado.furtividade.esperando": destinationKey === "esperando"
    });
  }
  refreshStealthTokenOverlays(movedActor);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function markAsStealthCombat(combat) {
  if (!game.user?.isGM || !combat || isMirrorCombat(combat)) return;
  await combat.setFlag(MODULE_ID, "trackerPresentation", "stealth");
  const actors = [...(combat.combatants ?? [])]
    .map(combatant => combatant.actor)
    .filter(actor => actor?.type === "personagem" && !actor.system?.estado?.furtividade);
  await Promise.all(actors.map(ensureStealthActorState));
  const layout = stealthNativeLayout(combat);
  await combat.setFlag(MODULE_ID, "stealthTrackerLayout", {
    aliados: layout.phases.aliados,
    inimigos: layout.phases.inimigos,
    waiting: layout.waiting
  });
  await combat.setFlag(MODULE_ID, "stealthCurrentPhase", "aliados");
  await combat.setFlag(MODULE_ID, "stealthPhaseRound", Math.max(0, Number(combat.round) || 0));
  await combat.setFlag(MODULE_ID, "stealthActed", {
    round: Math.max(0, Number(combat.round) || 0),
    ids: []
  });
}

async function advanceStealthSceneIfComplete(scene) {
  if (!game.user?.isGM || !scene?.system?.ativa || AUTO_ADVANCE_PENDING.has(scene)) return false;
  const phaseKey = scene.system.fase === "criaturas" ? "inimigos" : "aliados";
  const layout = stealthSceneLayout(scene);
  const current = layout.phases[phaseKey] ?? [];
  if (!current.length) return false;
  const acted = new Set((scene.system.agiram ?? []).map(entry => entry.ator));
  const complete = current.every(uuid => {
    if (acted.has(uuid)) return true;
    const actor = resolveActor(uuid, scene);
    return getParticipantState(scene, uuid, actor).defeated;
  });
  if (!complete || typeof game.op2?.avancarCena !== "function") return false;
  AUTO_ADVANCE_PENDING.add(scene);
  try {
    await game.op2.avancarCena(scene);
    return true;
  } finally {
    AUTO_ADVANCE_PENDING.delete(scene);
  }
}

async function toggleStealthSceneActed(scene, uuid) {
  if (!game.user?.isGM || !scene || !(scene.system.participantes ?? []).includes(uuid)) return;
  const current = scene.system.agiram ?? [];
  const hasActed = current.some(entry => entry.ator === uuid);
  const next = hasActed
    ? current.filter(entry => entry.ator !== uuid)
    : [...current, { ator: uuid, fase: scene.system.fase ?? "personagens" }];
  await scene.update({ "system.agiram": next });
  await advanceStealthSceneIfComplete(scene);
  const mirror = [...(game.combats ?? [])].find(candidate =>
    isMirrorCombat(candidate) && candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  );
  refreshActivePhaseTurnMarkers(mirror);
  scheduleTrackerRender(0);
}

async function advanceNativeStealthPhaseIfComplete(combat) {
  if (!game.user?.isGM || !combat || AUTO_ADVANCE_PENDING.has(combat)) return false;
  const phase = stealthNativePhase(combat);
  const layout = stealthNativeLayout(combat);
  const ids = layout.phases[phase] ?? [];
  if (!ids.length) return false;
  const round = Math.max(0, Number(combat.round) || 0);
  const record = combat.getFlag(MODULE_ID, "stealthActed") ?? {};
  const acted = new Set(record.round === round && Array.isArray(record.ids) ? record.ids : []);
  const byId = new Map(layout.combatants.map(combatant => [combatant.id, combatant]));
  const complete = ids.every(id => {
    const combatant = byId.get(id);
    return Boolean(combatant && (acted.has(id) || combatant.defeated));
  });
  if (!complete) return false;
  AUTO_ADVANCE_PENDING.add(combat);
  try {
    if (phase === "aliados") {
      await combat.setFlag(MODULE_ID, "stealthCurrentPhase", "inimigos");
    } else {
      await setNativeCombatRound(combat, 1);
    }
    refreshActivePhaseTurnMarkers(combat);
    scheduleTrackerRender(0);
    return true;
  } finally {
    AUTO_ADVANCE_PENDING.delete(combat);
  }
}

async function toggleNativeStealthActed(combat, combatantId) {
  if (!game.user?.isGM || !combat || !combatantId) return;
  const round = Math.max(0, Number(combat.round) || 0);
  const stored = combat.getFlag(MODULE_ID, "stealthActed") ?? {};
  const acted = new Set(stored.round === round && Array.isArray(stored.ids) ? stored.ids : []);
  if (acted.has(combatantId)) acted.delete(combatantId);
  else acted.add(combatantId);
  await combat.setFlag(MODULE_ID, "stealthActed", { round, ids: [...acted] });
  await advanceNativeStealthPhaseIfComplete(combat);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function ensureStealthActorState(actor) {
  if (actor?.type !== "personagem" || actor.system?.estado?.furtividade) return;
  await actor.update({
    "system.estado.furtividade": {
      esconderijo: [],
      testou: false,
      avancos: 0,
      usosEsconder: 0,
      trilha: false,
      esperando: false
    }
  });
}

async function updateStealthActor(actor, updates) {
  if (!actor || (!game.user?.isGM && !actor.isOwner)) return;

  if (actor.type === "npc") {
    const npcUpdates = { ...updates };
    if (Object.prototype.hasOwnProperty.call(npcUpdates, "system.estado.furtividade.esconderijo")) {
      await actor.setFlag(
        MODULE_ID,
        "stealthHideoutDice",
        foundry.utils.deepClone(npcUpdates["system.estado.furtividade.esconderijo"] ?? [])
      );
      delete npcUpdates["system.estado.furtividade.esconderijo"];
    }
    if (Object.prototype.hasOwnProperty.call(npcUpdates, "system.estado.furtividade.testou")) {
      await actor.setFlag(
        MODULE_ID,
        "stealthHideoutTested",
        Boolean(npcUpdates["system.estado.furtividade.testou"])
      );
      delete npcUpdates["system.estado.furtividade.testou"];
    }
    if (Object.keys(npcUpdates).length) await actor.update(npcUpdates);
    refreshStealthTokenOverlays(actor);
    scheduleTrackerRender(0);
    return;
  }

  await ensureStealthActorState(actor);
  await actor.update(updates);
}

async function addStealthAdvance(actor) {
  if (!actor || (!game.user?.isGM && !actor.isOwner)) return;
  const current = stealthActorProgress(actor).advances;
  await updateStealthActor(actor, { "system.estado.furtividade.avancos": current + 1 });
  await moveStealthActorToWaiting(actor);
}

async function removeStealthAdvancesFrom(actor, index) {
  if (!actor || (!game.user?.isGM && !actor.isOwner)) return;
  const current = stealthActorProgress(actor).advances;
  if (!Number.isInteger(index) || index < 0 || index >= current) return;
  // The clicked segment is zero-based: clicking segment 2 keeps only the two
  // advances before it and discards this one plus every later advance.
  await updateStealthActor(actor, { "system.estado.furtividade.avancos": index });
}

async function removeStealthHideoutDie(actor, index) {
  if (!actor || (!game.user?.isGM && !actor.isOwner)) return;
  const hideout = [...stealthActorProgress(actor).hideout];
  if (!Number.isInteger(index) || index < 0 || index >= hideout.length) return;
  hideout.splice(index, 1);
  await updateStealthActor(actor, { "system.estado.furtividade.esconderijo": hideout });
  await markTrackerPreparedStealthHideout(actor);
}

async function addManualStealthHideoutDie(actor) {
  if (!actor || stealthActorIsDefeated(actor) || (!game.user?.isGM && !actor.isOwner)) return;
  await ensureStealthActorState(actor);
  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Adicionar dado de esconderijo" },
    content: '<div class="form-group"><label>Dado<select name="dado"><option>d4</option><option>d6</option><option>d8</option><option>d10</option><option>d12</option></select></label><label>Resultado<input name="valor" type="number" min="1" max="12" value="1"></label></div>',
    ok: {
      callback: (_event, button) => ({
        dado: button.form.elements.dado.value,
        valor: Number(button.form.elements.valor.value)
      })
    },
    rejectClose: false
  });
  if (!result || !["d4", "d6", "d8", "d10", "d12"].includes(result.dado)) return;
  const faces = Number(result.dado.slice(1));
  if (!Number.isInteger(result.valor) || result.valor < 1 || result.valor > faces) {
    ui.notifications.warn("O resultado precisa estar dentro do valor máximo do dado.");
    return;
  }
  const hideout = [...stealthActorProgress(actor).hideout, result];
  await updateStealthActor(actor, { "system.estado.furtividade.esconderijo": hideout });
  await markTrackerPreparedStealthHideout(actor);
}

function activeStealthHideoutTestDialog() {
  const windows = Object.values(ui?.windows ?? {});
  return windows.find(application =>
    application?.options?.id === "op2-teste-dialog" ||
    application?.id === "op2-teste-dialog" ||
    application?.element?.classList?.contains("op2-teste-dialog")
  ) ?? document.querySelector("#op2-teste-dialog, .op2-teste-dialog") ?? null;
}

function op2RollHideoutDice(roll) {
  if (Array.isArray(roll?.dados) && roll.dados.length) return roll.dados;
  const components = roll?.options?.componentes;
  const terms = roll?.dice;
  if (!Array.isArray(components) || !Array.isArray(terms) || !terms.length) return [];
  const dados = terms.map((term, index) => ({
    indice: index,
    dado: "d" + term.faces,
    resultado: Number(term.results?.[0]?.result) || 0,
    contado: term.results?.[0]?.active !== false,
    pavor: components[index]?.tipo === "pavor",
    componente: components[index] ?? null
  }));
  const pavor = dados.find(die => die.pavor);
  if (!pavor) return dados;
  return dados.map(die => {
    if (die.pavor) return { ...die, contado: false };
    return die.resultado < pavor.resultado
      ? { ...die, anulado: true, contado: false }
      : die;
  });
}

function op2RollForActorInChatMessage(message, actor) {
  if (isBlindChatMessage(message)) return null;
  const rolls = Array.isArray(message?.rolls) ? message.rolls : [];
  return rolls.find(roll =>
    roll?.options?.atorId === actor?.id &&
    Array.isArray(roll?.options?.componentes) &&
    op2RollHideoutDice(roll).length > 0
  ) ?? null;
}

function isCriticalOp2Roll(roll, dice) {
  if (typeof roll?.resultado?.critico === "boolean") return roll.resultado.critico;
  const minimum = Number(roll?.options?.minimoCritico) || 6;
  let eligible = dice.filter(die => !die.pavor);
  if (roll?.options?.escopoCritico === "contados") {
    eligible = eligible.filter(die => die.contado && !die.anulado);
  } else if (roll?.options?.escopoCritico === "semMenor" && eligible.length >= 4) {
    const lowest = eligible.reduce((minimumDie, die) =>
      die.resultado < minimumDie.resultado ? die : minimumDie
    );
    eligible = eligible.filter(die => die !== lowest);
  }
  const counts = new Map();
  for (const die of eligible) {
    if (die.resultado < minimum) continue;
    counts.set(die.resultado, (counts.get(die.resultado) ?? 0) + 1);
  }
  return [...counts.values()].some(count => count >= 2);
}

function actorFromStealthChatMessage(message) {
  const speaker = message?.speaker ?? {};
  const sceneId = speaker.scene ?? speaker.sceneId;
  const tokenId = speaker.token;
  const tokenDocument = sceneId && tokenId
    ? game.scenes?.get(sceneId)?.tokens?.get(tokenId)
    : null;
  const tokenActor = tokenDocument?.actor ?? tokenDocument?.object?.actor ?? null;
  if (tokenActor) return tokenActor;

  const actorId = message?.getFlag?.("ordem-paranormal-2e", "atorId")
    ?? speaker.actor;
  return actorId ? game.actors?.get(actorId) ?? null : null;
}

function stealthEncounterContainsActor(actor) {
  if (actor?.type !== "personagem") return false;
  const scene = activeStealthScene();
  if (scene && (scene.system.participantes ?? []).some(uuid =>
    resolveActor(uuid, scene)?.uuid === actor.uuid
  )) return true;

  const tracker = ui?.combat;
  const candidates = [
    tracker?._patDisplayedCombat,
    tracker?._patCombatForPartsRender,
    tracker?.viewed,
    game?.combats?.viewed,
    game?.combat
  ].filter(Boolean);
  return candidates.some(combat =>
    isSelectableTrackerCombat(combat) &&
    trackerPresentationForCombat(combat) === "stealth" &&
    nativeCombatantOrder(combat).some(combatant =>
      actorForDocument(combatant.token ?? combatant.actor)?.uuid === actor.uuid
    )
  );
}

function stealthSkillRollFromMessage(message, actor) {
  if (isBlindChatMessage(message)) return null;
  if (message?.getFlag?.("ordem-paranormal-2e", "tipo") !== "teste") return null;
  const flaggedActorId = message.getFlag("ordem-paranormal-2e", "atorId");
  if (flaggedActorId && flaggedActorId !== actor?.id) return null;
  const nativeHideoutActionLabels = new Set([
    game.i18n.localize("OP2.Furtividade.Esconder"),
    game.i18n.localize("OP2.Furtividade.Distrair")
  ]);
  const roll = (Array.isArray(message.rolls) ? message.rolls : []).find(candidate => {
    const components = candidate?.options?.componentes;
    return Array.isArray(components) &&
      !nativeHideoutActionLabels.has(candidate?.options?.rotulo) &&
      components.some(component => component?.tipo === "pericia") &&
      op2RollHideoutDice(candidate).some(die =>
        Number(die.resultado ?? die.valor) > 0
      );
  });
  return roll ?? null;
}

/**
 * The generic "Usar como Esconderijo" action follows OP2's Distrair/Esconder-se
 * selection rule: one counted die is chosen from the roll, not every counted die.
 */
async function chooseStealthHideoutDie(roll) {
  const dice = op2RollHideoutDice(roll)
    .filter(die => die.contado && !die.pavor && !die.anulado)
    .map(die => {
      const dado = String(die.dado ?? ("d" + die.faces)).toLowerCase();
      const valor = Number(die.resultado ?? die.valor) || 0;
      const faces = Number(dado.match(/^d(\d+)$/)?.[1]) || 0;
      return { dado, valor, faces };
    })
    .filter(die => die.faces > 0 && Number.isInteger(die.valor) && die.valor >= 1 && die.valor <= die.faces)
    .map(({ dado, valor }) => ({ dado, valor }));

  if (!dice.length) return null;
  if (dice.length === 1) return dice[0];

  const options = dice.map((die, index) => {
    const label = foundry.utils.escapeHTML(`${die.dado} [${die.valor}]`);
    return `<option value="${index}">${label}</option>`;
  }).join("");
  const selectedIndex = await foundry.applications.api.DialogV2.prompt({
    window: { title: game.i18n.localize("OP2.Furtividade.EscolherDado") },
    content: `<div class="form-group"><select name="d">${options}</select></div>`,
    ok: { callback: (_event, button) => Number(button.form.elements.d.value) },
    rejectClose: false
  });
  if (selectedIndex === null || selectedIndex === undefined) return null;
  return dice[Number(selectedIndex)] ?? null;
}

async function addSkillChatRollToStealthHideout(message, actor, roll, button) {
  // Revalidate here as well as when rendering the action: a blind result must
  // never be copied into public Actor data, even if the handler is invoked directly.
  if (isBlindChatMessage(message)) return false;
  if (!message?.id || !actor || actor.type !== "personagem") return false;
  if (!game.user?.isGM && !actor.isOwner) {
    ui.notifications.warn("Você não tem permissão para alterar os dados de esconderijo deste personagem.");
    return false;
  }
  if (!stealthEncounterContainsActor(actor) || stealthActorIsDefeated(actor)) return false;

  const usedIds = actor.getFlag(MODULE_ID, "stealthHideoutChatMessages") ?? [];
  if (usedIds.includes(message.id)) {
    button?.classList.add("op2-botao--usado");
    if (button) {
      button.disabled = true;
      button.textContent = "Usado como Esconderijo";
    }
    return false;
  }

  const selectedDie = await chooseStealthHideoutDie(roll);
  if (!selectedDie) return false;
  const added = [selectedDie];

  await ensureStealthActorState(actor);
  const existing = stealthActorProgress(actor).hideout;
  await actor.update({
    "system.estado.furtividade.esconderijo": [...existing, ...added],
    ["flags." + MODULE_ID + ".stealthHideoutChatMessages"]: [...usedIds, message.id].slice(-100)
  });
  await markTrackerPreparedStealthHideout(actor);

  if (button) {
    button.disabled = true;
    button.classList.add("op2-botao--usado");
    button.textContent = "Usado como Esconderijo";
  }
  refreshStealthTokenOverlays(actor);
  scheduleTrackerRender(0);
  ui.notifications.info("O dado " + added[0].dado + " [" + added[0].valor + "] foi adicionado ao esconderijo de " + actor.name + ".");
  return true;
}

function renderStealthSkillRollAction(message, html) {
  if (!message?.getFlag || !html?.querySelector || isBlindChatMessage(message)) return;
  if (message.getFlag("ordem-paranormal-2e", "tipo") !== "teste") return;

  const actor = actorFromStealthChatMessage(message);
  if (!actor || !stealthEncounterContainsActor(actor)) return;
  if (!game.user?.isGM && !actor.isOwner) return;

  const roll = stealthSkillRollFromMessage(message, actor);
  if (!roll) return;
  const usedIds = actor.getFlag(MODULE_ID, "stealthHideoutChatMessages") ?? [];
  if (usedIds.includes(message.id)) return;

  const actions = html.querySelector(".op2-card__acoes");
  if (!actions || actions.querySelector("[data-pat-stealth-chat-roll]")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "op2-botao op2-botao--pequeno";
  button.dataset.patStealthChatRoll = message.id;
  button.textContent = "Usar como Esconderijo";
  button.title = "Escolher um dado desta rolagem para adicionar ao esconderijo";
  button.addEventListener("click", async event => {
    event.preventDefault();
    event.stopPropagation();
    if (button.disabled) return;
    button.disabled = true;
    try {
      const applied = await addSkillChatRollToStealthHideout(message, actor, roll, button);
      if (!applied) button.disabled = false;
    } catch (error) {
      button.disabled = false;
      console.error(MODULE_ID + " | não foi possível usar a rolagem como esconderijo.", error);
      ui.notifications.error("Não foi possível adicionar os dados ao esconderijo. Consulte o console.");
    }
  });
  actions.append(button);
}

async function applyChatHideoutRoll(actor, roll, existingHideout = null) {
  const dice = op2RollHideoutDice(roll);
  const dados = dice
    .filter(die => die.contado && !die.pavor && !die.anulado)
    .map(die => ({ dado: String(die.dado).toLowerCase(), valor: Number(die.resultado) }));
  if (isCriticalOp2Roll(roll, dice) && dados.length) {
    const extra = await new Roll("1" + dados[0].dado).evaluate();
    dados.push({ dado: dados[0].dado, valor: extra.total });
  }
  await ensureStealthActorState(actor);
  const existing = Array.isArray(existingHideout)
    ? existingHideout
    : stealthActorProgress(actor).hideout;
  const combined = [...existing, ...dados];
  await actor.update({
    "system.estado.furtividade.esconderijo": combined,
    "system.estado.furtividade.testou": true
  });
  await markTrackerPreparedStealthHideout(actor);
  refreshStealthTokenOverlays(actor);
  scheduleTrackerRender(0);
  ui.notifications.info("Resultado do chat usado como dado(s) de esconderijo de " + actor.name + ".");
  return combined;
}

async function rollStealthHideoutForNpc(actor, { rapido = false } = {}) {
  const rollTest = game.op2?.rolarTeste;
  if (typeof rollTest !== "function" || typeof actor?.system?.resolverChave !== "function") {
    ui.notifications.warn("A rolagem de perícia do Ordem Paranormal 2 não está disponível para este NPC.");
    return null;
  }
  if (!actor.system.resolverChave("furtividade")) {
    ui.notifications.warn(actor.name + " não possui a perícia Furtividade e não pode rolar esconderijo.");
    return null;
  }

  const roll = await rollTest(actor, {
    chavePericia: "furtividade",
    semDT: true,
    rapido,
    contexto: game.i18n.localize("OP2.Furtividade.Teste")
  });
  if (!roll) return null;

  const dados = op2RollHideoutDice(roll)
    .filter(die => die.contado && !die.pavor && !die.anulado)
    .map(die => ({ dado: String(die.dado ?? "d4").toLowerCase(), valor: Number(die.resultado) || 0 }));
  if (roll.resultado?.critico && dados.length) {
    const extra = await new Roll("1" + dados[0].dado).evaluate();
    dados.push({ dado: dados[0].dado, valor: extra.total });
  }

  const existing = stealthActorProgress(actor).hideout;
  const combined = [...existing, ...dados];
  await actor.setFlag(MODULE_ID, "stealthHideoutDice", combined);
  await actor.setFlag(MODULE_ID, "stealthHideoutTested", true);
  await markTrackerPreparedStealthHideout(actor);
  refreshStealthTokenOverlays(actor);
  scheduleTrackerRender(0);
  return combined;
}

async function rollStealthHideout(actor, { rapido = false } = {}) {
  if (!actor || stealthActorIsDefeated(actor) || (!game.user?.isGM && !actor.isOwner)) return;
  if (actor.type === "npc") return rollStealthHideoutForNpc(actor, { rapido });
  if (actor.type !== "personagem") return;
  await ensureStealthActorState(actor);

  // The OP2 system's testeDeEsconderijo writes its result directly to the Actor,
  // replacing the previous array. Keep a snapshot so tracker-triggered rerolls
  // can append the new result without losing any hideout dice already stored.
  const previousHideout = foundry.utils.deepClone(stealthActorProgress(actor).hideout);

  const systemRoll = game.op2?.vigilia?.testeDeEsconderijo;
  if (typeof systemRoll !== "function") {
    ui.notifications.warn("O teste de esconderijo do sistema Ordem Paranormal 2 não está disponível.");
    return;
  }

  let selectedChatRoll = null;
  const chatRoot = document.getElementById("chat-log");
  const captureChatRoll = event => {
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("button, a, input, select, summary")) return;
    const messageElement = target?.closest(".message[data-message-id], [data-message-id].message");
    const messageId = messageElement?.dataset.messageId;
    if (!messageId) return;
    const message = game.messages?.get(messageId);
    if (!message) return;
    const speakerActorId = message.speaker?.actor;
    if (speakerActorId && speakerActorId !== actor.id) return;
    const candidate = op2RollForActorInChatMessage(message, actor);
    if (!candidate) return;

    selectedChatRoll = candidate;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    const dialog = activeStealthHideoutTestDialog();
    if (dialog?.close) {
      void dialog.close({ animate: false });
    } else {
      document.querySelector("#op2-teste-dialog .window-header button.close, .op2-teste-dialog .window-header button.close")
        ?.click();
    }
  };

  if (!rapido) chatRoot?.addEventListener("click", captureChatRoll, true);
  try {
    const result = await systemRoll(actor, { rapido });
    if (result !== null && result !== undefined) {
      // Current OP2 returns the newly rolled hideout dice (including its
      // critical bonus) after having written them as a replacement on the Actor.
      let added = Array.isArray(result) ? foundry.utils.deepClone(result) : null;

      // Compatibility fallback for system versions that don't return the dice
      // array but still expose the clicked OP2 chat roll.
      if (!added && !rapido && selectedChatRoll) {
        return await applyChatHideoutRoll(actor, selectedChatRoll, previousHideout);
      }

      // If a compatible system version returns another value, recover the
      // replacement array only when it actually changed during this roll.
      if (!added) {
        const currentHideout = stealthActorProgress(actor).hideout;
        if (JSON.stringify(currentHideout) !== JSON.stringify(previousHideout)) {
          added = foundry.utils.deepClone(currentHideout);
        }
      }

      if (added) {
        const combined = [...previousHideout, ...added];
        await actor.update({
          "system.estado.furtividade.esconderijo": combined,
          "system.estado.furtividade.testou": true
        });
        await markTrackerPreparedStealthHideout(actor);
        refreshStealthTokenOverlays(actor);
        scheduleTrackerRender(0);
        return combined;
      }

      await markTrackerPreparedStealthHideout(actor);
    }
    return result;
  } finally {
    if (!rapido) chatRoot?.removeEventListener("click", captureChatRoll, true);
  }
}
async function moveStealthActorToWaiting(actor) {
  if (!game.user?.isGM || actor?.type !== "personagem") return;
  const tracker = ui?.combat;
  const combat = tracker?._patDisplayedCombat ?? viewedCombatForTrackerFallback();
  const scene = combat
    ? (isMirrorCombat(combat) ? actionSceneForCombat(combat) : null)
    : activeStealthScene();
  const threshold = stealthHideoutThreshold(scene, !scene ? combat : null);
  if (!threshold || stealthActorProgress(actor).advances < threshold) return;

  if (scene?.system?.tipo === "furtividade" && (scene.system.participantes ?? []).includes(actor.uuid)) {
    const layout = stealthSceneLayout(scene);
    if (layout.waiting.includes(actor.uuid) || !layout.phases.aliados.includes(actor.uuid)) return;
    await saveStealthSceneMove(scene, actor.uuid, "esperando", layout.waiting.length);
    return;
  }
  if (combat && !isMirrorCombat(combat) && trackerPresentationForCombat(combat) === "stealth") {
    const layout = stealthNativeLayout(combat);
    const combatant = layout.combatants.find(entry =>
      actorForDocument(entry.token ?? entry.actor)?.uuid === actor.uuid
    );
    if (!combatant || layout.waiting.includes(combatant.id) || !layout.phases.aliados.includes(combatant.id)) return;
    await saveStealthNativeMove(combat, combatant.id, "esperando", layout.waiting.length);
  }
}

async function synchronizeStealthWaitingState(actor) {
  if (!game.user?.isGM || actor?.type !== "personagem") return;
  const tracker = ui?.combat;
  const combat = tracker?._patDisplayedCombat ?? viewedCombatForTrackerFallback();
  const scene = combat
    ? (isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null)
    : activeStealthScene();
  const desiredWaiting = actor.system?.estado?.furtividade?.esperando === true;

  if (scene?.system?.tipo === "furtividade" && (scene.system.participantes ?? []).includes(actor.uuid)) {
    const stored = scene.getFlag?.(MODULE_ID, "stealthTrackerLayout") ?? {};
    const savedWaiting = Array.isArray(stored.waiting) && stored.waiting.includes(actor.uuid);
    const layout = stealthSceneLayout(scene);
    if (desiredWaiting && !savedWaiting) {
      await saveStealthSceneMove(scene, actor.uuid, "esperando", layout.waiting.length);
    } else if (!desiredWaiting && savedWaiting) {
      await saveStealthSceneMove(scene, actor.uuid, "aliados", layout.phases.aliados.length);
    }
    return;
  }

  if (combat && !isMirrorCombat(combat) && trackerPresentationForCombat(combat) === "stealth") {
    const stored = combat.getFlag?.(MODULE_ID, "stealthTrackerLayout") ?? {};
    const combatant = nativeCombatantOrder(combat).find(entry =>
      actorForDocument(entry.token ?? entry.actor)?.uuid === actor.uuid
    );
    if (!combatant) return;
    const savedWaiting = Array.isArray(stored.waiting) && stored.waiting.includes(combatant.id);
    const layout = stealthNativeLayout(combat);
    if (desiredWaiting && !savedWaiting) {
      await saveStealthNativeMove(combat, combatant.id, "esperando", layout.waiting.length);
    } else if (!desiredWaiting && savedWaiting) {
      await saveStealthNativeMove(combat, combatant.id, "aliados", layout.phases.aliados.length);
    }
  }
}

function stealthActorsForEncounter(tracker) {
  const combat = tracker?._patDisplayedCombat ?? viewedCombatForTrackerFallback();
  const scene = combat
    ? (isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null)
    : activeStealthScene();

  if (scene?.system?.tipo === "furtividade") {
    const layout = stealthSceneLayout(scene);
    const participantUuids = [
      ...STEALTH_PHASES.flatMap(phase => layout.phases[phase.key] ?? []),
      ...layout.waiting
    ];
    return [...new Set(participantUuids)]
      .map(uuid => resolveActor(uuid, scene))
      .filter(Boolean);
  }

  if (combat && !isMirrorCombat(combat) && trackerPresentationForCombat(combat) === "stealth") {
    return nativeCombatantOrder(combat)
      .map(combatant => actorForDocument(combatant.token ?? combatant.actor))
      .filter(Boolean);
  }
  return [];
}

function canRollStealthHideoutForActor(actor) {
  return Boolean(
    actor &&
    ["personagem", "npc"].includes(actor.type) &&
    typeof actor.system?.resolverChave === "function" &&
    actor.system.resolverChave("furtividade")
  );
}

function hasRolledStealthHideout(actor) {
  const progress = stealthActorProgress(actor);
  return progress.hideout.length > 0 || progress.state?.testou === true;
}

async function rollMissingStealthHideout(tracker, { npcsOnly = false } = {}) {
  if (!game.user?.isGM || !tracker || STEALTH_BATCH_ROLLS_PENDING.has(tracker)) return;
  STEALTH_BATCH_ROLLS_PENDING.add(tracker);
  const rollActions = '[data-pat-action="roll-stealth-all"], [data-pat-action="roll-stealth-npcs"]';
  tracker.element?.querySelectorAll(rollActions).forEach(button => { button.disabled = true; });

  try {
    const candidates = stealthActorsForEncounter(tracker);
    const seen = new Set();
    const eligible = candidates.filter(actor => {
      if (!actor?.uuid || seen.has(actor.uuid)) return false;
      seen.add(actor.uuid);
      if (!canRollStealthHideoutForActor(actor)) return false;
      if (hasRolledStealthHideout(actor)) return false;
      if (stealthActorIsDefeated(actor)) return false;
      if (npcsOnly && actor.hasPlayerOwner) return false;
      return true;
    });

    if (!eligible.length) {
      ui.notifications.info(npcsOnly
        ? "Não há NPCs sem rolagem de esconderijo pendente."
        : "Todos os participantes elegíveis já rolaram o esconderijo.");
      return;
    }

    let rolled = 0;
    let failed = 0;
    for (const actor of eligible) {
      // Recheck immediately before the roll: another user or action may have
      // supplied hideout dice after the initial candidate list was built.
      if (hasRolledStealthHideout(actor)) continue;
      try {
        const result = await rollStealthHideout(actor, { rapido: true });
        if (result === null || result === undefined) {
          failed += 1;
          continue;
        }
        rolled += 1;
      } catch (error) {
        failed += 1;
        console.error(MODULE_ID + " | falha ao rolar esconderijo em lote.", {
          actorUuid: actor.uuid,
          actorName: actor.name,
          error
        });
        ui.notifications.error("Não foi possível rolar esconderijo para " + actor.name + ".");
      }
    }

    if (rolled) {
      ui.notifications.info(
        "Dados de esconderijo rolados para " + rolled + " participante(s). " +
        "Resultados anteriores foram preservados."
      );
    }
    if (failed) {
      ui.notifications.warn("Não foi possível concluir " + failed + " rolagem(ns) de esconderijo.");
    }
  } catch (error) {
    console.error(MODULE_ID + " | falha na execução de Roll All/Roll NPCs da Furtividade.", error);
    ui.notifications.error("Não foi possível concluir a rolagem em massa de esconderijo. Consulte o console.");
  } finally {
    STEALTH_BATCH_ROLLS_PENDING.delete(tracker);
    tracker.element?.querySelectorAll(rollActions).forEach(button => { button.disabled = false; });
  }
}
async function configureStealthWaitingThreshold(tracker) {
  if (!game.user?.isGM) return;
  const combat = tracker?._patDisplayedCombat ?? viewedCombatForTrackerFallback();
  const scene = combat
    ? (isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null)
    : activeStealthScene();
  const current = stealthHideoutThreshold(scene, !scene ? combat : null);
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Configurar faixa Esperando" },
    content: '<div class="form-group"><label>Avanços necessários<input name="threshold" type="number" min="0" max="99" value="' + current + '"></label><p class="hint">Use 0 para desativar a movimentação automática.</p></div>',
    ok: { callback: (_event, button) => Number(button.form.elements.threshold.value) },
    rejectClose: false
  });
  if (value === null || !Number.isFinite(value) || value < 0) return;
  const threshold = Math.min(99, Math.floor(value));
  if (scene) await scene.setFlag(MODULE_ID, "stealthWaitingThreshold", threshold);
  else if (combat) await combat.setFlag(MODULE_ID, "stealthWaitingThreshold", threshold);
  if (threshold > 0) {
    const layout = scene ? stealthSceneLayout(scene) : stealthNativeLayout(combat);
    const allies = scene ? layout.phases.aliados : layout.phases.aliados;
    const actorUuids = scene
      ? allies
      : allies.map(id => {
          const combatant = layout.combatants.find(entry => entry.id === id);
          return actorForDocument(combatant?.token ?? combatant?.actor)?.uuid;
        }).filter(Boolean);
    for (const uuid of actorUuids) {
      const actor = scene ? resolveActor(uuid, scene) : fromUuidSync(uuid);
      if (actor && stealthActorProgress(actor).advances >= threshold) {
        await moveStealthActorToWaiting(actor);
      }
    }
  }
  scheduleTrackerRender(0);
}

function actionSceneDocumentForCombat(combat) {
  if (!combat) return null;
  const linkedUuids = [
    combat.getFlag?.(MODULE_ID, "sourceSceneUuid"),
    combat.getFlag?.(MODULE_ID, "actionSceneUuid")
  ].filter(Boolean);
  for (const uuid of linkedUuids) {
    try {
      const scene = fromUuidSync(uuid);
      if (scene?.type === "cena-acao") return scene;
    } catch (error) {
      console.warn(MODULE_ID + " | não foi possível resolver a ficha vinculada ao Combat.", error);
    }
  }
  return game.actors?.find(actor =>
    actor.type === "cena-acao" &&
    actor.getFlag?.(MODULE_ID, "sourceCombatUuid") === combat.uuid
  ) ?? null;
}

async function createActionSceneFromCombat(combat) {
  if (!game.user?.isGM || !combat || game.system?.id !== SYSTEM_ID) return null;
  const existing = actionSceneDocumentForCombat(combat);
  if (existing) return existing;

  const presentation = trackerPresentationForCombat(combat);
  const isPursuit = presentation === "pursuit";
  const isStealth = presentation === "stealth";
  const combatants = isPursuit
    ? pursuitCombatantRows(combat).map(row => row.combatant)
    : nativeCombatantOrder(combat);
  const phaseLayout = !isPursuit && !isStealth ? nativeCombatPhaseLayout(combat) : null;
  const stealthLayout = isStealth ? stealthNativeLayout(combat) : null;
  const participantUuidsByCombatant = new Map();
  const combatantByParticipant = new Map();

  for (const combatant of combatants) {
    const document = combatant.token ?? combatant.actor;
    const actor = actorForDocument(document) ?? combatant.actor ?? null;
    // The OP2 system stores Actor UUIDs in system.participantes. A Token UUID
    // is not interchangeable with its represented Actor UUID here.
    const uuid = actor?.uuid;
    if (!uuid || !["personagem", "npc"].includes(actor.type)) continue;
    participantUuidsByCombatant.set(combatant.id, uuid);
    if (!combatantByParticipant.has(uuid)) combatantByParticipant.set(uuid, combatant);
  }

  const participants = [...new Set(participantUuidsByCombatant.values())];
  const phases = blankPhases();
  const placed = new Set();
  if (isStealth) {
    const savedIds = [
      ...(stealthLayout.phases.aliados ?? []),
      ...(stealthLayout.phases.inimigos ?? []),
      ...(stealthLayout.waiting ?? [])
    ];
    for (const id of savedIds) {
      const uuid = participantUuidsByCombatant.get(id);
      if (uuid) placed.add(uuid);
    }
  }
  if (!isPursuit && !isStealth) {
    for (const phase of PHASES) {
      phases[phase.key] = (phaseLayout.phases[phase.key] ?? [])
        .map(id => participantUuidsByCombatant.get(id))
        .filter(uuid => {
          if (!uuid || placed.has(uuid)) return false;
          placed.add(uuid);
          return true;
        });
    }
  }
  for (const uuid of participants) {
    if (placed.has(uuid)) continue;
    if (isStealth) {
      const combatant = combatantByParticipant.get(uuid);
      const actor = actorForDocument(combatant?.token ?? combatant?.actor) ?? fromUuidSync(uuid);
      const phase = combatant
        ? stealthDispositionPhase(combatant)
        : actor?.type === "personagem" ? "aliados" : "inimigos";
      const combatantId = [...participantUuidsByCombatant.entries()]
        .find(([, participantUuid]) => participantUuid === uuid)?.[0];
      if (combatantId) {
        stealthLayout.phases[phase].push(combatantId);
        placed.add(uuid);
      }
    } else if (!isPursuit) {
      phases.geral.push(uuid);
      placed.add(uuid);
    }
  }

  const toStealthParticipantUuids = ids => [...new Set((ids ?? [])
    .map(id => participantUuidsByCombatant.get(id))
    .filter(uuid => participants.includes(uuid)))];
  const stealthTrackerLayout = isStealth ? {
    aliados: toStealthParticipantUuids(stealthLayout.phases.aliados),
    inimigos: toStealthParticipantUuids(stealthLayout.phases.inimigos),
    waiting: toStealthParticipantUuids(stealthLayout.waiting)
  } : null;

  const combatName = typeof combat.name === "string" ? combat.name.trim() : "";
  const fallbackName = game.i18n.localize("OP2.CenaAcao.NovaCenaPadrao");
  const sceneName = combatName || (fallbackName && fallbackName !== "OP2.CenaAcao.NovaCenaPadrao"
    ? fallbackName
    : (isPursuit ? "Cena de Perseguição" : isStealth ? "Cena de Furtividade" : "Cena de Combate"));
  const pursuitSettings = isPursuit ? pursuitEncounterSettings(combat) : null;
  const pursuitCuts = isPursuit
    ? Object.entries(pursuitSettings.roundRequirements)
        .map(([rodada, minimo]) => ({ rodada: Number(rodada), minimo: Number(minimo) || 0 }))
        .filter(corte => Number.isInteger(corte.rodada) && corte.rodada > 0)
    : [];
  if (isPursuit) {
    const finalCut = pursuitCuts.find(corte => corte.rodada === pursuitSettings.duration);
    if (finalCut) finalCut.minimo = Math.max(finalCut.minimo, pursuitSettings.totalAdvances);
    else pursuitCuts.push({ rodada: pursuitSettings.duration, minimo: pursuitSettings.totalAdvances });
    pursuitCuts.sort((a, b) => a.rodada - b.rodada);
  }
  const pursuitParams = isPursuit ? {
    rodadas: pursuitSettings.duration,
    cortes: pursuitCuts,
    dt: 10
  } : undefined;

  const configuredFolderId = game.settings.get(MODULE_ID, "actionSceneFolder") ?? "";
  const configuredFolder = configuredFolderId ? game.folders?.get(configuredFolderId) : null;
  const folder = configuredFolder?.type === "Actor" ? configuredFolder.id : null;

  // This conversion is reachable only through the GM's explicit "Abrir ficha de Cena" menu.
  const scene = await Actor.create({
    name: sceneName,
    type: "cena-acao",
    folder,
    system: {
      tipo: isPursuit ? "perseguicao" : isStealth ? "furtividade" : "combate",
      participantes: participants,
      ...(isPursuit ? { perseguicao: pursuitParams } : {})
    },
    flags: {
      [MODULE_ID]: {
        sourceCombatUuid: combat.uuid,
        ...(isStealth
          ? { stealthTrackerLayout }
          : isPursuit
            ? {}
            : { phaseLayout: { round: 1, phases } })
      }
    }
  });
  if (!scene) throw new Error("Actor.create não retornou a ficha de Cena.");

  let participantStates = {};
  for (const [uuid, combatant] of combatantByParticipant) {
    participantStates = writeParticipantState(participantStates, uuid, {
      hidden: Boolean(combatant.hidden),
      defeated: Boolean(combatant.defeated ?? combatant.isDefeated)
    });
  }
  if (Object.keys(participantStates).length) {
    await scene.setFlag(MODULE_ID, "participantStates", participantStates);
  }
  await combat.setFlag(MODULE_ID, "actionSceneUuid", scene.uuid);
  return scene;
}
async function openActionSceneForCombat(combat = null) {
  if (!game.user?.isGM) return;
  try {
    let scene = combat ? actionSceneDocumentForCombat(combat) : activeScene();
    if (!scene && combat) scene = await createActionSceneFromCombat(combat);
    if (!scene) {
      ui.notifications.warn("Não foi possível localizar ou criar a ficha de Cena.");
      return;
    }
    if (!scene.sheet?.render) {
      ui.notifications.warn("A ficha de Cena de Ação não está disponível. Verifique se o sistema Ordem Paranormal 2 está carregado.");
      return;
    }
    await scene.sheet.render(true);
  } catch (error) {
    console.error(MODULE_ID + " | não foi possível criar ou abrir a ficha de Cena para o Combat selecionado.", {
      combatId: combat?.id ?? null,
      combatName: combat?.name ?? null,
      error
    });
    ui.notifications.error("Paranormal Action Tracker: não foi possível criar a ficha de Cena. Consulte o console para ver o erro.");
  }
}


async function editTrackerCombatName(combat) {
  if (!game.user?.isGM || !combat) return;
  const linkedScene = isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null;
  const target = linkedScene ?? combat;
  const currentName = String(target.name ?? combat.name ?? "");
  const escapedName = currentName.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
  const name = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Editar nome" },
    content: '<div class="form-group"><label>Nome<input name="name" type="text" value="' + escapedName + '"></label></div>',
    ok: {
      callback: (_event, button) => String(button.form.elements.name.value ?? "").trim()
    },
    rejectClose: false
  });
  if (typeof name !== "string" || !name || name === currentName) return;

  await target.update({ name });
  if (linkedScene && combat.name !== name) await combat.update({ name });
  scheduleTrackerRender(0);
}
async function saveNativeCombatMove(combat, combatantId, targetPhase, targetIndex) {
  if (trackerPresentationForCombat(combat) === "pursuit") {
    return savePursuitDropOrder(combat, combatantId, targetIndex);
  }
  if (trackerPresentationForCombat(combat) === "stealth") {
    return saveStealthNativeMove(combat, combatantId, targetPhase, targetIndex);
  }
  if (!game.user?.isGM || !combat || !combatantId || !PHASE_LABELS[targetPhase]) return;
  const layout = nativeCombatPhaseLayout(combat);
  if (!layout.combatants.some(combatant => combatant.id === combatantId)) return;

  for (const phase of PHASES) {
    layout.phases[phase.key] = layout.phases[phase.key].filter(id => id !== combatantId);
  }
  const destination = layout.phases[targetPhase];
  const index = Math.max(0, Math.min(Number(targetIndex) || 0, destination.length));
  destination.splice(index, 0, combatantId);

  await combat.setFlag(MODULE_ID, "improvisedPhaseLayout", {
    round: layout.round,
    phases: layout.phases
  });
  await advanceNativeCombatPhaseIfComplete(combat);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function advanceNativeCombatPhaseIfComplete(combat) {
  if (!game.user?.isGM || !combat?.started || AUTO_ADVANCE_PENDING.has(combat)) return false;
  const startingRound = Math.max(0, Number(combat?.round) || 0);
  let transitions = 0;
  AUTO_ADVANCE_PENDING.add(combat);
  try {
    // Skip empty/all-defeated phases, but never chain into a second round.
    while (transitions < PHASES.length && combat.started) {
      const layout = nativeCombatPhaseLayout(combat);
      const phase = nativeCombatPhase(combat);
      const combatantIds = layout.phases[phase] ?? [];
      const actedRecord = combat.getFlag(MODULE_ID, "improvisedActed") ?? {};
      const acted = new Set(
        actedRecord.round === layout.round && Array.isArray(actedRecord.ids)
          ? actedRecord.ids
          : []
      );
      const combatantsById = new Map(layout.combatants.map(combatant => [combatant.id, combatant]));
      const complete = combatantIds.every(id => {
        const combatant = combatantsById.get(id);
        return Boolean(combatant && (acted.has(id) || combatant.defeated));
      });
      if (!complete) break;

      await advanceNativeCombatPhase(combat);
      transitions += 1;
      if (Math.max(0, Number(combat?.round) || 0) !== startingRound) break;
    }
    return transitions > 0;
  } finally {
    AUTO_ADVANCE_PENDING.delete(combat);
  }
}

async function toggleNativeCombatActed(combat, combatantId) {
  if (trackerPresentationForCombat(combat) === "stealth") {
    return toggleNativeStealthActed(combat, combatantId);
  }
  if (!game.user?.isGM || !combat || !combatantId) return;
  const round = Math.max(0, Number(combat?.round) || 0);
  const stored = combat.getFlag(MODULE_ID, "improvisedActed") ?? {};
  const acted = new Set(stored.round === round && Array.isArray(stored.ids) ? stored.ids : []);
  const phases = stored.round === round && stored.phases && typeof stored.phases === "object"
    ? { ...stored.phases }
    : {};
  if (acted.has(combatantId)) {
    acted.delete(combatantId);
    delete phases[combatantId];
  } else {
    acted.add(combatantId);
    phases[combatantId] = nativeCombatPhase(combat);
  }

  await combat.setFlag(MODULE_ID, "improvisedActed", {
    round,
    ids: [...acted],
    phases
  });
  await advanceNativeCombatPhaseIfComplete(combat);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function startStealthActionScene(scene) {
  if (!game.user?.isGM || scene?.type !== "cena-acao") {
    return game.op2.iniciarCena(scene);
  }

  const preparedRound = Math.max(0, Number(scene.system?.rodada) || 0);
  const preparedPhaseLayout = foundry.utils.deepClone(scene.getFlag?.(MODULE_ID, "phaseLayout") ?? null);
  const preparedStealthLayout = scene.system?.tipo === "furtividade"
    ? foundry.utils.deepClone(scene.getFlag?.(MODULE_ID, "stealthTrackerLayout") ?? null)
    : null;
  const preparedParticipants = (scene.system.participantes ?? []).map(uuid => ({
    uuid,
    actor: resolveActor(uuid, scene)
  })).filter(entry => entry.actor);
  const preparedHideout = scene.system?.tipo === "furtividade"
    ? preparedParticipants.map(({ uuid, actor }) => ({
        uuid,
        actor,
        saved: foundry.utils.deepClone(actor.getFlag?.(MODULE_ID, "stealthPreparedHideout") ?? null)
      })).filter(entry => entry.saved && Array.isArray(entry.saved.hideout))
    : [];

  const result = await game.op2.iniciarCena(scene);
  const startedRound = Math.max(1, Number(scene.system?.rodada) || 1);

  // Action Scene phase layout is keyed to the pre-start round (usually 0).
  // Rebase only the Tracker-authored layout so its positions remain valid on round 1.
  if (preparedPhaseLayout?.phases && preparedPhaseLayout.round === preparedRound) {
    await scene.setFlag(MODULE_ID, "phaseLayout", {
      ...preparedPhaseLayout,
      round: startedRound
    });
  }

  if (preparedStealthLayout) {
    await scene.setFlag(MODULE_ID, "stealthTrackerLayout", preparedStealthLayout);
    const waitingUuids = new Set(Array.isArray(preparedStealthLayout.waiting)
      ? preparedStealthLayout.waiting
      : []);
    await Promise.all(preparedParticipants
      .filter(({ uuid, actor }) => actor.type === "personagem" && waitingUuids.has(uuid))
      .map(({ actor }) => actor.update({ "system.estado.furtividade.esperando": true })));
  }

  // Restore only dice explicitly marked as rolled/edited through the Tracker.
  // Unmarked Actor-sheet values remain subject to OP2's normal scene initialization.
  await Promise.all(preparedHideout.map(({ actor, saved }) =>
    restoreTrackerPreparedStealthHideout(actor, saved)
  ));
  return result;
}

async function startNativeCombat(combat) {
  if (!game.user?.isGM || !combat || combat.started) return;
  if (typeof combat.startCombat !== "function") {
    throw new Error("Combat.startCombat() não está disponível nesta versão do Foundry.");
  }

  const presentation = trackerPresentationForCombat(combat);
  const preparedRound = Math.max(0, Number(combat.round) || 0);
  const preparedPhaseLayout = presentation === "op2"
    ? foundry.utils.deepClone(combat.getFlag?.(MODULE_ID, "improvisedPhaseLayout") ?? null)
    : null;
  const preparedStealthLayout = presentation === "stealth"
    ? foundry.utils.deepClone(combat.getFlag?.(MODULE_ID, "stealthTrackerLayout") ?? null)
    : null;

  await ensurePhaseClockCombatants(combat);
  await combat.startCombat();
  const round = Math.max(1, Number(combat.round) || 1);

  // Native Combat phase placement is Tracker-owned. Carry its round-scoped
  // layout forward rather than allowing the round 0 -> 1 transition to discard it.
  if (preparedPhaseLayout?.phases && preparedPhaseLayout.round === preparedRound) {
    await combat.setFlag(MODULE_ID, "improvisedPhaseLayout", {
      ...preparedPhaseLayout,
      round
    });
  }

  if (presentation === "pursuit") {
    const actors = [...(combat.combatants ?? [])]
      .map(combatant => combatant.actor)
      .filter(actor => actor?.type === "personagem");
    await Promise.all(actors.map(actor => actor.update({
      "system.estado.perseguicao.avanco": 0,
      "system.estado.perseguicao.folego": initialPursuitBreath(actor),
      "system.estado.perseguicao.esforcos": 0,
      "system.estado.perseguicao.periciasUsadas": [],
      "system.estado.perseguicao.derrubado": false,
      "system.estado.perseguicao.obstaculo": false,
      "system.estado.perseguicao.avisado": false
    })));
    await combat.setFlag(MODULE_ID, "pursuitActed", { round, ids: [] });
    // The previously saved Tracker initiative scores and custom order remain on
    // Combatant/Combat flags; apply their native sort only after Combat is live.
    await applyPursuitRoundOrder(combat, { force: true });
  } else if (presentation === "stealth") {
    const waitingIds = new Set(Array.isArray(preparedStealthLayout?.waiting)
      ? preparedStealthLayout.waiting
      : []);
    const combatants = [...(combat.combatants ?? [])];
    const actorsByWaitingState = combatants
      .filter(combatant => combatant.actor?.type === "personagem")
      .map(combatant => ({
        actor: combatant.actor,
        waiting: waitingIds.has(combatant.id)
      }));
    await Promise.all(actorsByWaitingState.map(({ actor, waiting }) => actor.update({
      "system.estado.furtividade.avancos": 0,
      "system.estado.furtividade.usosEsconder": 0,
      "system.estado.furtividade.trilha": false,
      // Preserve only the Waiting placement saved by the Tracker before Start.
      "system.estado.furtividade.esperando": waiting
    })));
    if (preparedStealthLayout) {
      await combat.setFlag(MODULE_ID, "stealthTrackerLayout", preparedStealthLayout);
    }
    await combat.setFlag(MODULE_ID, "stealthCurrentPhase", "aliados");
    await combat.setFlag(MODULE_ID, "stealthPhaseRound", round);
    await combat.setFlag(MODULE_ID, "stealthActed", { round, ids: [] });

    // Native Combat does not clear the hideout result, so remove only the
    // one-time preparation marker and leave the stored roll untouched.
    await Promise.all(actorsByWaitingState.map(({ actor }) =>
      actor.getFlag?.(MODULE_ID, "stealthPreparedHideout") !== undefined
        ? actor.unsetFlag(MODULE_ID, "stealthPreparedHideout")
        : Promise.resolve()
    ));
  } else {
    await writeNativePhaseClock(combat, "geral");
    await combat.setFlag(MODULE_ID, "improvisedActed", {
      round,
      ids: []
    });
  }
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

function nativeCombatPhase(combat) {
  const round = Number(combat?.round) || 0;
  const phaseRound = Number(combat?.getFlag?.(MODULE_ID, "improvisedPhaseRound"));
  return phaseRound === round
    ? combat?.getFlag?.(MODULE_ID, "improvisedCurrentPhase") ?? "geral"
    : "geral";
}

async function previousNativeCombatPhase(combat) {
  if (!game.user?.isGM || !combat?.started) return;
  if (trackerPresentationForCombat(combat) === "stealth") {
    const phase = stealthNativePhase(combat);
    if (phase === "inimigos") {
      await combat.setFlag(MODULE_ID, "stealthCurrentPhase", "aliados");
      refreshActivePhaseTurnMarkers(combat);
      scheduleTrackerRender(0);
    } else {
      await setNativeCombatRound(combat, -1);
    }
    return;
  }
  const current = nativeCombatPhase(combat);
  const index = PHASES.findIndex(phase => phase.key === current);

  if (index > 0) {
    await writeNativePhaseClock(combat, PHASES[index - 1].key);
  } else {
    // Previous Phase wraps to the prior round's last phase. At round one,
    // use the same Foundry Previous Round behavior and return to round zero
    // (the unstarted state) while preserving every Combatant.
    await setNativeCombatRound(combat, -1);
    return;
  }

  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function advanceNativeCombatPhase(combat) {
  if (!game.user?.isGM || !combat?.started) return;
  if (trackerPresentationForCombat(combat) === "stealth") {
    const phase = stealthNativePhase(combat);
    if (phase === "aliados") {
      await combat.setFlag(MODULE_ID, "stealthCurrentPhase", "inimigos");
      refreshActivePhaseTurnMarkers(combat);
      scheduleTrackerRender(0);
    } else {
      await setNativeCombatRound(combat, 1);
    }
    return;
  }
  const current = nativeCombatPhase(combat);
  const index = PHASES.findIndex(phase => phase.key === current);
  const next = PHASES[index + 1];

  if (!next) {
    // Next Phase behaves like Foundry's Next Turn: wrap from Corpo a Corpo
    // to Geral in the following round.
    await setNativeCombatRound(combat, 1);
    return;
  }

  await writeNativePhaseClock(combat, next.key);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function setNativeCombatRound(combat, direction) {
  if (!game.user?.isGM || !combat?.started || ![-1, 1].includes(direction)) return;

  // Use Foundry's own round API, as main does, so native round lifecycle
  // hooks run normally. The phase is metadata; after the round transition,
  // select an actual participant as Combat.turn.
  if (direction < 0) await combat.previousRound();
  else await combat.nextRound();

  const round = Math.max(0, Number(combat.round) || 0);
  if (trackerPresentationForCombat(combat) === "stealth") {
    await combat.setFlag(MODULE_ID, "stealthCurrentPhase", direction < 0 && round > 0 ? "inimigos" : "aliados");
    await combat.setFlag(MODULE_ID, "stealthPhaseRound", round);
    await combat.setFlag(MODULE_ID, "stealthActed", { round, ids: [] });
  } else {
    const phase = direction < 0 && round > 0
      ? PHASES[PHASES.length - 1].key
      : PHASES[0].key;
    await combat.setFlag(MODULE_ID, "improvisedCurrentPhase", phase);
    await combat.setFlag(MODULE_ID, "improvisedPhaseRound", round);
    await combat.setFlag(MODULE_ID, "improvisedActed", { round, ids: [] });
  }

  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function previousActionScenePhase(scene) {
  if (!game.user?.isGM || !scene?.system?.ativa) return;
  if (scene.system.tipo === "furtividade") {
    if (scene.system.fase === "criaturas") {
      await scene.update({ "system.fase": "personagens" });
    } else {
      const round = Math.max(1, Number(scene.system.rodada) || 1);
      if (round <= 1) {
        await scene.setFlag(MODULE_ID, "preparedForRestart", true);
        await scene.update({
          "system.ativa": false,
          "system.rodada": 0,
          "system.fase": "",
          "system.agiram": []
        });
      } else {
        await scene.update({
          "system.rodada": round - 1,
          "system.fase": "criaturas",
          "system.agiram": []
        });
      }
    }
    const mirror = [...(game.combats ?? [])].find(entry =>
      isMirrorCombat(entry) && entry.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
    );
    refreshActivePhaseTurnMarkers(mirror);
    scheduleTrackerRender(0);
    return;
  }
  const index = PHASES.findIndex(phase => phase.key === scene.system.fase);

  if (index > 0) {
    await scene.update({ "system.fase": PHASES[index - 1].key });
  } else {
    // Previous Phase wraps to the prior round's last phase. At round one,
    // use the same setup rewind as Previous Round, preserving participants.
    await setActionSceneRound(scene, -1);
    return;
  }

  const mirror = [...(game.combats ?? [])].find(entry =>
    isMirrorCombat(entry) && entry.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  );
  refreshActivePhaseTurnMarkers(mirror);
  scheduleTrackerRender(0);
}

async function nextActionScenePhase(scene) {
  if (!game.user?.isGM || !scene?.system?.ativa) return;
  if (scene.system.tipo === "furtividade") {
    if (typeof game.op2?.avancarCena !== "function") {
      throw new Error("A função de avanço da Cena de Furtividade não está disponível.");
    }
    await game.op2.avancarCena(scene);
    scheduleTrackerRender(0);
    return;
  }
  const index = PHASES.findIndex(phase => phase.key === scene.system.fase);
  if (index < 0) return;
  if (typeof game.op2?.avancarCena !== "function") {
    throw new Error("A função de avanço da Cena de Ação não está disponível.");
  }

  // The system owns phase transitions and full end-of-round processing.
  // At Corpo a Corpo, avancarCena naturally starts the next round in Geral.
  await game.op2.avancarCena(scene);
  scheduleTrackerRender(0);
}

async function setActionSceneRound(scene, direction) {
  if (!game.user?.isGM || !scene?.system?.ativa || ![-1, 1].includes(direction)) return;

  // Rewinding an Action Scene must also rewind its native Combat clock through
  // Foundry's API. The Combat bridge updates the OP2 Scene after the native
  // round transition, avoiding a direct system.rodada/Combat.round assignment.
  if (direction < 0) {
    const linkedMirror = [...(game.combats ?? [])].find(entry =>
      isMirrorCombat(entry) && entry.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
    );
    if (linkedMirror?.previousRound) {
      await linkedMirror.previousRound();
      refreshActivePhaseTurnMarkers(linkedMirror);
      scheduleTrackerRender(0);
      return;
    }
  }

  if (scene.system.tipo === "furtividade") {
    if (direction < 0) {
      const currentRound = Math.max(1, Number(scene.system.rodada) || 1);
      if (currentRound <= 1) {
        await scene.setFlag(MODULE_ID, "preparedForRestart", true);
        await scene.update({
          "system.ativa": false,
          "system.rodada": 0,
          "system.fase": "",
          "system.agiram": []
        });
      } else {
        await scene.update({
          "system.rodada": currentRound - 1,
          "system.fase": "criaturas",
          "system.agiram": []
        });
      }
    } else {
      await scene.update({ "system.fase": "criaturas" });
      if (typeof game.op2?.avancarCena !== "function") {
        throw new Error("A função de avanço da Cena de Furtividade não está disponível.");
      }
      await game.op2.avancarCena(scene);
    }
    const stealthMirror = [...(game.combats ?? [])].find(entry =>
      isMirrorCombat(entry) && entry.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
    );
    refreshActivePhaseTurnMarkers(stealthMirror);
    scheduleTrackerRender(0);
    return;
  }
  if (direction < 0) {
    const currentRound = Number(scene.system.rodada) || 0;
    if (currentRound <= 1) {
      // Distinguish a rewind to setup from an Action Scene ended through its
      // own menu. The mirror-sync hook runs on scene.update, so write this flag
      // first to preserve the roster only for this explicit rewind path.
      await scene.setFlag(MODULE_ID, "preparedForRestart", true);
      await scene.update({
        "system.ativa": false,
        "system.rodada": 0,
        "system.fase": "",
        "system.agiram": []
      });
    } else {
      await scene.update({
        "system.rodada": currentRound - 1,
        "system.fase": PHASES[PHASES.length - 1].key,
        "system.agiram": []
      });
    }
  } else {
    // Reuse the system's full end-of-round processing (conditions, effects,
    // announcements and acted reset) rather than only incrementing the number.
    await scene.update({ "system.fase": PHASES[PHASES.length - 1].key });
    if (typeof game.op2?.avancarCena !== "function") {
      throw new Error("A função de avanço da Cena de Ação não está disponível.");
    }
    await game.op2.avancarCena(scene);
  }

  const mirror = [...(game.combats ?? [])].find(entry =>
    isMirrorCombat(entry) && entry.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  );
  refreshActivePhaseTurnMarkers(mirror);
  scheduleTrackerRender(0);
}

const COMBAT_RUNTIME_FLAGS = Object.freeze([
  "improvisedPhaseLayout",
  "improvisedPhaseRound",
  "improvisedCurrentPhase",
  "improvisedActed",
  "stealthTrackerLayout",
  "stealthPhaseRound",
  "stealthCurrentPhase",
  "stealthActed",
  "stealthWaitingThreshold",
  // Pursuit-specific runtime flags; future modes register their encounter-only
  // flags here so every tracker shares one cleanup path.
  "pursuitSettings",
  "pursuitOrder",
  "pursuitOrderRound",
  "pursuitInitiative",
  "pursuitActed",
  "pursuitCurrentTurn",
  "pursuitRoundRequirements",
  "pursuitLastAdvanceRoll"
]);

/**
 * End Combat leaves the Combat document in the world but ends the encounter.
 * Remove only temporary tracker state. Keep trackerPresentation (the per-Combat
 * view preference) and all Actor-owned progress untouched.
 */
async function clearCombatTrackerEncounterState(combat) {
  if (!combat?.unsetFlag) return;
  for (const key of COMBAT_RUNTIME_FLAGS) {
    if (combat.getFlag?.(MODULE_ID, key) === undefined) continue;
    await combat.unsetFlag(MODULE_ID, key);
  }
}

async function finalizeIndependentTrackerCombat(combat, tracker = ui?.combat) {
  if (!combat || isMirrorCombat(combat)) return false;
  if (trackerPresentationForCombat(combat) === "native") return false;
  const remaining = combat.combatants?.size ?? [...(combat.combatants ?? [])].length;
  if (remaining > 0) return false;

  await clearCombatTrackerEncounterState(combat);
  if (game.combats?.get?.(combat.id) === combat) {
    await combat.setFlag(MODULE_ID, "ended", true);
  }
  clearEndedCombatSelection(tracker, combat);
  return true;
}



function clearEndedCombatSelection(tracker, combat) {
  if (!combat?.id) return;
  if (tracker?._patDisplayedCombat?.id === combat.id) tracker._patDisplayedCombat = null;
  if (tracker?._patCombatForPartsRender?.id === combat.id) tracker._patCombatForPartsRender = null;
  if (combatForPartsRender?.id === combat.id) combatForPartsRender = null;
}

function clearEndedActionSceneSelection(tracker, scene = null, combat = null) {
  const matches = candidate => {
    if (!isMirrorCombat(candidate)) return false;
    if (scene && candidate.getFlag(MODULE_ID, "sourceSceneUuid") !== scene.uuid) return false;
    if (combat && candidate.id !== combat.id) return false;
    return Boolean(scene || combat) || !actionSceneForCombat(candidate, true);
  };

  // These are independent render/selection caches. Clear each one separately:
  // the first property may refer to a different Combat than the second.
  if (matches(tracker?._patDisplayedCombat)) tracker._patDisplayedCombat = null;
  if (matches(tracker?._patCombatForPartsRender)) tracker._patCombatForPartsRender = null;
  if (matches(combatForPartsRender)) combatForPartsRender = null;
}

async function endSelectedEncounter(tracker, combat, scene) {
  if (!game.user?.isGM) return;

  const linkedScene = scene ?? (isMirrorCombat(combat)
    ? actionSceneForCombat(combat, true)
    : null);

  if (linkedScene) {
    await endActionSceneCombat(linkedScene);
    // Keep the current selection when the native confirmation is cancelled.
    // Once the source Action Scene is inactive, release every cached reference
    // so a second click cannot call End Combat on an already-ended mirror.
    if (!linkedScene.system?.ativa) {
      clearEndedActionSceneSelection(tracker, linkedScene, combat);
      scheduleTrackerRender(0);
    }
    return;
  }

  if (isMirrorCombat(combat)) {
    // An empty/inactive mirror can outlive its Action Scene for a short time
    // while hooks and document deletion settle. It is not an encounter.
    clearEndedActionSceneSelection(tracker, null, combat);
    scheduleTrackerRender(0);
    return;
  }

  if (!combat?.endCombat) return;
  await combat.endCombat();
  await finalizeIndependentTrackerCombat(combat, tracker);
  scheduleTrackerRender(0);
}

async function clearParanormalCombat(combat) {
  if (!game.user?.isGM || !combat) return false;

  const presentation = trackerPresentationForCombat(combat);
  if (presentation === "op2") {
    if (isMirrorCombat(combat)) {
      const scene = actionSceneForCombat(combat, true);
      if (scene?.system?.tipo !== "combate") return false;

      const participants = [...new Set(scene.system.participantes ?? [])];
      const participantSet = new Set(participants);
      const layout = phaseLayout(scene);
      const phases = blankPhases();
      phases.geral = participants;

      // Match the per-participant Clear action: reopen actions and return
      // everyone in this Action Scene to Geral without advancing the phase.
      await scene.update({
        "system.agiram": (scene.system.agiram ?? []).filter(entry => !participantSet.has(entry.ator))
      });
      await scene.setFlag(MODULE_ID, "phaseLayout", {
        round: layout.round,
        phases
      });
    } else {
      const layout = nativeCombatPhaseLayout(combat);
      const phases = blankPhases();
      phases.geral = layout.combatants.map(combatant => combatant.id);

      // Native Combat in the Paranormal Combat presentation stores phase and
      // acted state in module flags, not in Foundry initiative values.
      await combat.setFlag(MODULE_ID, "improvisedPhaseLayout", {
        round: layout.round,
        phases
      });
      await combat.setFlag(MODULE_ID, "improvisedActed", {
        round: layout.round,
        ids: [],
        phases: {}
      });
    }

    ui.notifications.info("Todos os participantes foram movidos para a fase Geral.");
  } else if (presentation === "pursuit") {
    const combatants = [...(combat.combatants ?? [])];
    const actors = [...new Map(combatants
      .map(combatant => combatant.actor)
      .filter(actor => actor?.type === "personagem")
      .map(actor => [actor.uuid ?? actor.id, actor])).values()];
    await Promise.all(actors.map(actor => actor.update({
      "system.estado.perseguicao.avanco": 0,
      "system.estado.perseguicao.folego": initialPursuitBreath(actor),
      "system.estado.perseguicao.esforcos": 0,
      "system.estado.perseguicao.periciasUsadas": [],
      "system.estado.perseguicao.derrubado": false,
      "system.estado.perseguicao.obstaculo": false,
      "system.estado.perseguicao.avisado": false
    })));

    // Reset restores any initiative values replaced by the Tracker, then removes
    // the custom roll data so every participant can roll again.
    if (!isMirrorCombat(combat)) await restorePursuitInitiatives(combat);
    for (const combatant of combatants) {
      await combatant.unsetFlag(MODULE_ID, "pursuitInitiative");
      await combatant.unsetFlag(MODULE_ID, "pursuitLastAdvanceRoll");
      if (isMirrorCombat(combat)) {
        await combatant.unsetFlag(MODULE_ID, "pursuitOriginalInitiative");
      }
    }
    for (const key of ["pursuitOrder", "pursuitOrderRound", "pursuitCurrentTurn"]) {
      if (combat.getFlag?.(MODULE_ID, key) !== undefined) await combat.unsetFlag(MODULE_ID, key);
    }
    await combat.setFlag(MODULE_ID, "pursuitActed", {
      round: Math.max(0, Number(combat.round) || 0),
      ids: []
    });
    ui.notifications.info("Progresso e iniciativas da Perseguição foram reiniciados.");
  } else if (presentation === "stealth") {
    let actors = [];
    if (isMirrorCombat(combat)) {
      const scene = actionSceneForCombat(combat, true);
      if (scene?.system?.tipo !== "furtividade") return false;
      actors = (scene.system.participantes ?? []).map(uuid => resolveActor(uuid, scene));
    } else {
      actors = [...(combat.combatants ?? [])].map(combatant => combatant.actor);
    }

    // Apply exactly the individual Stealth Clear behavior to every distinct
    // Actor in this Combat. Preserve advances and other Stealth state.
    const uniqueActors = new Map(
      actors
        .filter(actor => ["personagem", "npc"].includes(actor?.type))
        .map(actor => [actor.uuid ?? actor.id, actor])
    );
    await Promise.all([...uniqueActors.values()].map(actor => updateStealthActor(actor, {
      "system.estado.furtividade.esconderijo": [],
      "system.estado.furtividade.testou": false
    })));

    refreshStealthTokenOverlays();
    ui.notifications.info("Dados de esconderijo de todos os participantes foram removidos.");
  } else {
    // Never replace Reset Initiative for the Foundry-native presentation.
    return false;
  }

  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
  return true;
}

const PURSUIT_PHASE = { key: "perseguicao", label: "Perseguição" };
const PURSUIT_ORDER_LABELS = {
  initiative: "Rolagem de Iniciativa",
  advances: "Maior número de Avanços",
  alphabetical: "Ordem alfabética",
  narrative: "Narrativa"
};

function pursuitOrderMode() {
  try {
    const value = game.settings.get(MODULE_ID, "pursuitSortOrder");
    return Object.hasOwn(PURSUIT_ORDER_LABELS, value) ? value : "advances";
  } catch (_) { return "advances"; }
}

function pursuitEncounterSettings(combat) {
  const stored = combat?.getFlag?.(MODULE_ID, "pursuitSettings") ?? {};
  const storedTotal = stored.totalAdvances === undefined || stored.totalAdvances === null || stored.totalAdvances === ""
    ? 25
    : Number(stored.totalAdvances);
  return {
    duration: Math.max(1, Math.floor(Number(stored.duration) || 4)),
    totalAdvances: Number.isFinite(storedTotal) ? Math.max(0, Math.floor(storedTotal)) : 25,
    roundRequirements: stored.roundRequirements && typeof stored.roundRequirements === "object" ? stored.roundRequirements : {}
  };
}

function pursuitRoundRequirement(combat, round = combat?.round) {
  const settings = pursuitEncounterSettings(combat);
  return Math.max(0, Math.floor(Number(settings.roundRequirements?.[String(round)]) || 0));
}

function actionScenePursuitRoundRequirement(scene, round = scene?.system?.rodada) {
  if (scene?.system?.tipo !== "perseguicao") return 0;
  const currentRound = Math.max(1, Math.floor(Number(round) || 1));
  const cuts = Array.isArray(scene.system?.perseguicao?.cortes)
    ? scene.system.perseguicao.cortes
    : [];
  const cut = cuts.find(entry => Number(entry?.rodada) === currentRound);
  return Math.max(0, Math.floor(Number(cut?.minimo) || 0));
}

function pursuitEncounterRoundRequirement(combat, scene = null, round = null) {
  if (scene?.system?.tipo === "perseguicao") {
    return actionScenePursuitRoundRequirement(scene, round ?? scene.system?.rodada);
  }
  return pursuitRoundRequirement(combat, round ?? combat?.round);
}

function pursuitActedState(combat) {
  const round = Math.max(0, Number(combat?.round) || 0);
  const saved = combat?.getFlag?.(MODULE_ID, "pursuitActed") ?? {};
  return new Set(saved.round === round && Array.isArray(saved.ids) ? saved.ids : []);
}

function pursuitCombatantRows(combat) {
  const combatants = nativeCombatantOrder(combat);
  const scene = isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null;
  const participantUuids = combatants
    .map(combatant => combatant.getFlag?.(MODULE_ID, "participantUuid"))
    .filter(Boolean);
  // Build one Canvas-token index for the whole mirror, not one canvas scan
  // per row. Native Combats already provide the exact Combatant Token.
  const tokenIndex = scene
    ? participantTokenDocumentIndex(scene, participantUuids)
    : null;
  return combatants.map(combatant => {
    const actor = actorForDocument(combatant.token ?? combatant.actor) ?? combatant.actor ?? null;
    if (!actor || !["personagem", "npc"].includes(actor.type)) return null;
    const state = actor.system?.estado?.perseguicao ?? {};
    const participantUuid = combatant.getFlag?.(MODULE_ID, "participantUuid") ?? null;
    const tokenDocuments = participantUuid
      ? tokenIndex
        ? participantTokenDocuments(participantUuid, actor, tokenIndex)
        : combatant.token ? [combatant.token] : []
      : combatant.token ? [combatant.token] : [];
    const breathVisible = participantTokenDocumentsVisibleToCurrentUser(tokenDocuments);
    const initiativeData = combatant.getFlag?.(MODULE_ID, "pursuitInitiative") ?? {};
    return {
      actor,
      combatant,
      uuid: combatant.id,
      participantUuid,
      breathVisible,
      combatantId: combatant.id,
      actorUuid: combatant.token?.uuid ?? actor.uuid ?? "",
      name: combatant.name ?? actor.name ?? "Combatente",
      img: combatant.texture?.src ?? combatant.img ?? actor.img ?? "icons/svg/mystery-man.svg",
      hidden: Boolean(combatant.hidden),
      defeated: combatantIsDefeated(combatant),
      advances: Math.max(0, Math.floor(Number(state.avanco) || 0)),
      breath: actor.type === "personagem" ? Math.max(0, Math.floor(Number(state.folego) || 0)) : 0,
      initiative: combatant.initiative,
      initiativeData: { ...initiativeData },
      lastAdvanceRoll: combatant.getFlag?.(MODULE_ID, "pursuitLastAdvanceRoll") ?? null,
      playerColor: stealthPlayerColor(actor),
      canEdit: Boolean(game.user?.isGM || actor.isOwner)
    };
  }).filter(Boolean).filter(row => game.user?.isGM || !row.hidden);
}

function pursuitRowsForMode(combat, mode = pursuitOrderMode()) {
  const rows = pursuitCombatantRows(combat);
  if (mode === "initiative") return sortPursuitRows(rows, "initiative");

  if (mode === "narrative" || mode === "advances") {
    const saved = combat.getFlag?.(MODULE_ID, "pursuitOrder");
    const savedRound = Number(combat.getFlag?.(MODULE_ID, "pursuitOrderRound"));
    const currentRound = Math.max(0, Number(combat?.round) || 0);
    if (Array.isArray(saved) && (mode === "narrative" || savedRound === currentRound)) {
      const byId = new Map(rows.map(row => [row.combatantId, row]));
      const ordered = saved.map(id => byId.get(id)).filter(Boolean);
      const placed = new Set(ordered.map(row => row.combatantId));
      return [...ordered, ...rows.filter(row => !placed.has(row.combatantId))];
    }
    return mode === "advances" ? sortPursuitRows(rows, "advances") : rows;
  }
  return sortPursuitRows(rows, mode);
}

async function savePursuitOrder(combat, rows, {
  round = combat?.round,
  applyInitiative = Boolean(combat?.started),
  mode = pursuitOrderMode()
} = {}) {
  if (!game.user?.isGM || !combat) return;
  const ordered = [...rows];
  await combat.setFlag(MODULE_ID, "pursuitOrder", ordered.map(row => row.combatantId));
  await combat.setFlag(MODULE_ID, "pursuitOrderRound", Math.max(0, Number(round) || 0));
  if (!applyInitiative) return;

  // Preserve the active participant by identity. Rewriting Combatant.initiative
  // one document at a time repeatedly sorts Combat.turns and can move the
  // current turn during a simple Tracker sort change.
  const activeCombatantId = combat.combatant?.id ?? null;
  const count = ordered.length;
  const updates = [];
  for (let index = 0; index < count; index += 1) {
    const combatant = ordered[index].combatant;
    if (!combatant) continue;

    const update = { _id: combatant.id };
    const original = combatant.getFlag?.(MODULE_ID, "pursuitOriginalInitiative");
    if (original === undefined) {
      update["flags." + MODULE_ID + ".pursuitOriginalInitiative"] = {
        value: combatant.initiative ?? null
      };
    }

    // In Initiative mode, the rolled score controls native turn flow. Other
    // modes use the visible Tracker order. PA remains separate from initiative.
    const score = Number(ordered[index].initiativeData?.score ?? 0);
    const nativeValue = mode === "initiative"
      ? score * 1000 + (count - index)
      : count - index;
    if (combatant.initiative !== nativeValue || original === undefined) {
      update.initiative = nativeValue;
      updates.push(update);
    }
  }

  // One embedded-document update means Foundry performs one turn-list rebuild
  // instead of re-sorting once per participant.
  if (updates.length) await combat.updateEmbeddedDocuments("Combatant", updates);

  if (activeCombatantId) {
    const activeTurnIndex = [...(combat.turns ?? [])]
      .findIndex(combatant => combatant.id === activeCombatantId);
    if (activeTurnIndex >= 0 && Number(combat.turn) !== activeTurnIndex) {
      await combat.update({ turn: activeTurnIndex });
    }
  }
}

async function restorePursuitInitiatives(combat, { includeUnstartedMirror = false } = {}) {
  if (
    !game.user?.isGM ||
    !combat ||
    (isMirrorCombat(combat) && !(includeUnstartedMirror && !combat.started))
  ) return;
  const updates = [];
  const originals = [];
  for (const combatant of combat.combatants ?? []) {
    const saved = combatant.getFlag?.(MODULE_ID, "pursuitOriginalInitiative");
    if (saved === undefined) continue;
    updates.push({ _id: combatant.id, initiative: saved?.value ?? null });
    originals.push(combatant);
  }
  if (updates.length) await combat.updateEmbeddedDocuments("Combatant", updates);
  for (const combatant of originals) await combatant.unsetFlag(MODULE_ID, "pursuitOriginalInitiative");
}

async function clearPursuitCombatantInitiative(combat, combatant) {
  if (!combatant) return false;
  const original = combatant.getFlag?.(MODULE_ID, "pursuitOriginalInitiative");
  if (!isMirrorCombat(combat) && original !== undefined) {
    await combat.updateEmbeddedDocuments("Combatant", [{
      _id: combatant.id,
      initiative: original?.value ?? null
    }]);
  }
  await combatant.unsetFlag(MODULE_ID, "pursuitInitiative");
  await combatant.unsetFlag(MODULE_ID, "pursuitLastAdvanceRoll");
  if (original !== undefined) await combatant.unsetFlag(MODULE_ID, "pursuitOriginalInitiative");
  return true;
}

async function applyPursuitInitiativeOrder(combat) {
  if (!game.user?.isGM || !combat || isMirrorCombat(combat) || !combat.started) return;
  const rows = sortPursuitRows(pursuitCombatantRows(combat), "initiative");
  await savePursuitOrder(combat, rows, {
    round: Math.max(0, Number(combat.round) || 0),
    applyInitiative: true,
    mode: "initiative"
  });
}

async function savePursuitDropOrder(combat, combatantId, targetIndex) {
  if (!game.user?.isGM || !combat || !combatantId) return;
  const mode = pursuitOrderMode();
  if (!["initiative", "narrative"].includes(mode)) return;
  const rows = pursuitRowsForMode(combat, mode);
  const sourceIndex = rows.findIndex(row => row.combatantId === combatantId);
  if (sourceIndex < 0) return;
  const [moved] = rows.splice(sourceIndex, 1);
  const index = Math.max(0, Math.min(Math.floor(Number(targetIndex) || 0), rows.length));
  rows.splice(index, 0, moved);

  if (mode === "initiative") {
    const above = rows[index - 1];
    const below = rows[index + 1];
    const aboveScore = Number(above?.initiativeData?.score);
    const belowScore = Number(below?.initiativeData?.score);
    let score;
    if (above && Number.isFinite(aboveScore) && (!below || !Number.isFinite(belowScore) || aboveScore - 1 > belowScore)) {
      score = aboveScore - 1;
    } else if (below && Number.isFinite(belowScore) && (!above || !Number.isFinite(aboveScore) || belowScore + 1 < aboveScore)) {
      score = belowScore + 1;
    } else if (above && Number.isFinite(aboveScore)) {
      score = aboveScore - 0.5;
    } else if (below && Number.isFinite(belowScore)) {
      score = belowScore + 1;
    } else {
      score = Number(moved.initiativeData?.score) || 0;
    }
    const previous = moved.combatant.getFlag?.(MODULE_ID, "pursuitInitiative") ?? {};
    const updated = { ...previous, score };
    await moved.combatant.setFlag(MODULE_ID, "pursuitInitiative", updated);
    moved.initiativeData = updated;
  }

  await savePursuitOrder(combat, rows, {
    round: Math.max(0, Number(combat.round) || 0),
    applyInitiative: Boolean(combat.started),
    mode
  });
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function applyPursuitRoundOrder(combat, { force = false } = {}) {
  if (!game.user?.isGM || !combat || isMirrorCombat(combat)) return;
  const round = Math.max(0, Number(combat.round) || 0);
  const mode = pursuitOrderMode();
  const storedRound = Number(combat.getFlag?.(MODULE_ID, "pursuitOrderRound"));
  if (!force && storedRound === round && mode === "advances") return;
  const rows = pursuitRowsForMode(combat, mode);
  await savePursuitOrder(combat, rows, {
    round,
    applyInitiative: Boolean(combat.started),
    mode
  });
}

async function markAsPursuitCombat(combat) {
  if (!game.user?.isGM || !combat || isMirrorCombat(combat)) return;
  await combat.setFlag(MODULE_ID, "trackerPresentation", "pursuit");
  if (!combat.getFlag(MODULE_ID, "pursuitSettings")) {
    await combat.setFlag(MODULE_ID, "pursuitSettings", { duration: 4, totalAdvances: 25, roundRequirements: {} });
  }
  await combat.setFlag(MODULE_ID, "pursuitActed", {
    round: Math.max(0, Number(combat.round) || 0),
    ids: []
  });
  await applyPursuitRoundOrder(combat, { force: true });
}

function prepareNativePursuitContext(combat) {
  const mode = pursuitOrderMode();
  const settings = pursuitEncounterSettings(combat);
  const round = Math.max(0, Number(combat?.round) || 0);
  const acted = pursuitActedState(combat);
  const activeId = combat?.combatant?.id ?? null;
  const roundRequirement = pursuitRoundRequirement(combat, round);
  const participants = pursuitRowsForMode(combat, mode).map((row, index) => {
    const breathDice = row.breathVisible
      ? Array.from({ length: row.breath }, (_value, dieIndex) => ({
          index: dieIndex,
          playerColor: row.playerColor
        }))
      : [];
    return {
      uuid: row.participantUuid ?? row.combatantId,
      participantUuid: row.participantUuid,
      actorUuid: row.actorUuid,
      combatantId: row.combatantId,
      name: row.name,
      img: row.img,
      isHidden: row.hidden,
      isDefeated: row.defeated,
      isActed: acted.has(row.combatantId),
      isCurrent: row.combatantId === activeId,
      advances: row.advances,
      breathDice,
      breathCount: row.breathVisible ? row.breath : 0,
      initiativeValue: row.initiativeData && Number.isFinite(Number(row.initiativeData.score))
        ? row.initiativeData.score
        : "—",
      hasPursuitInitiative: row.initiativeData?.score !== undefined &&
        row.initiativeData?.score !== null &&
        Number.isFinite(Number(row.initiativeData.score)),
      canRollPursuitInitiative: mode === "initiative" &&
        (row.initiativeData?.score === undefined || row.initiativeData?.score === null) &&
        Boolean(game.user?.isGM || row.actor.isOwner),
      canEditPursuitInitiative: Boolean(game.user?.isGM),
      canTogglePursuitActed: Boolean(row.canEdit),
      isBelowRoundRequirement: roundRequirement > 0 && row.advances < roundRequirement,
      canEditPursuit: Boolean(row.canEdit && row.actor.type === "personagem"),
      canEditPursuitBreath: Boolean(row.canEdit && row.actor.type === "personagem" && row.breathVisible),
      canDrag: Boolean(game.user?.isGM && ["initiative", "narrative"].includes(mode)),
      canControl: Boolean(game.user?.isGM),
      playerColor: row.playerColor,
      hiddenTitle: row.hidden ? "Mostrar no Combat Tracker para os jogadores" : "Ocultar no Combat Tracker para os jogadores",
      defeatedTitle: row.defeated ? "Desmarcar como derrotado" : "Marcar como derrotado",
      actedTitle: acted.has(row.combatantId) ? "Desmarcar como já agiu" : "Marcar como já agiu",
      ...effectDisplay(row.actor),
      order: index
    };
  });
  const current = participants.find(row => row.isCurrent);
  return {
    hasScene: true,
    isNativeCombat: true,
    isPursuit: true,
    initiativeIcon: nativeInitiativeIcon(),
    isPursuitStarted: Boolean(combat?.started),
    isNativeStarted: Boolean(combat?.started),
    isCombatStarted: Boolean(combat?.started),
    canControl: Boolean(game.user?.isGM),
    sceneName: combat?.name ?? "Perseguição",
    brandName: "ACTION TRACKER",
    round,
    remainingRounds: Math.max(0, settings.duration - round + 1),
    duration: settings.duration,
    totalAdvances: settings.totalAdvances,
    roundRequirement,
    currentTurnLabel: current?.name ?? "—",
    currentPhaseKey: "perseguicao",
    currentPhaseLabel: "Perseguição",
    pursuitOrderMode: mode,
    pursuitOrderLabel: PURSUIT_ORDER_LABELS[mode],
    isNarrativePursuit: mode === "narrative",
    isInitiativePursuit: mode === "initiative",
    isPursuitNarrativeOrAlphabetical: ["narrative", "alphabetical"].includes(mode),
    showsPursuitAdvanceHeader: ["initiative", "advances"].includes(mode),
    showsPursuitActedHeader: ["narrative", "alphabetical"].includes(mode) && Boolean(combat?.started),
    phases: [{
      key: PURSUIT_PHASE.key,
      label: PURSUIT_PHASE.label,
      isCurrent: true,
      count: participants.length,
      participants
    }],
    dragHint: game.user?.isGM && ["initiative", "narrative"].includes(mode)
      ? "Arraste os cards para reorganizar a ordem de ação."
      : ""
  };
}

function prepareActionScenePursuitContext(scene, combat) {
  // The Action Scene is authoritative for its round and pursuit parameters.
  // Its mirror may be inactive by design, so do not derive the started state
  // or the mission's round requirements from Combat.started/module flags.
  const fallbackCombat = combat ?? {
    round: Math.max(1, Number(scene?.system?.rodada) || 1),
    turns: [],
    combatants: [],
    started: false,
    combatant: null,
    getFlag: () => null
  };
  const context = prepareNativePursuitContext(fallbackCombat);
  const sceneActed = new Set((scene?.system?.agiram ?? []).map(entry => entry?.ator).filter(Boolean));
  for (const phase of context.phases ?? []) {
    for (const participant of phase.participants ?? []) {
      participant.isActed = sceneActed.has(participant.participantUuid ?? participant.uuid);
      participant.actedTitle = participant.isActed ? "Desmarcar como já agiu" : "Marcar como já agiu";
      // The Action Scene owns the acted state. Keep manual changes GM-only;
      // player actions through OP2 itself write system.agiram via its socket.
      participant.canTogglePursuitActed = Boolean(game.user?.isGM);
    }
  }
  const params = scene?.system?.perseguicao ?? {};
  const round = Math.max(1, Math.floor(Number(scene?.system?.rodada) || 1));
  const duration = Math.max(1, Math.floor(Number(params.rodadas) || 4));
  const cuts = Array.isArray(params.cortes) ? params.cortes : [];
  const roundRequirement = actionScenePursuitRoundRequirement(scene, round);
  const finalCut = [...cuts]
    .filter(cut => Number.isInteger(Number(cut?.rodada)) && Number(cut.rodada) > 0)
    .sort((a, b) => Number(a.rodada) - Number(b.rodada)
      || Number(a.minimo) - Number(b.minimo))
    .at(-1) ?? null;
  context.isNativeCombat = false;
  context.isActionScenePursuit = true;
  context.isPursuitStarted = Boolean(scene?.system?.ativa);
  context.isNativeStarted = Boolean(scene?.system?.ativa);
  context.isCombatStarted = Boolean(scene?.system?.ativa);
  // The OP2 Action Scene has no native initiative/turn clock. Keep the
  // configured card order, but use the official Scene advancement control.
  context.isInitiativePursuit = false;
  context.isPursuitNarrativeOrAlphabetical =
    ["narrative", "alphabetical"].includes(context.pursuitOrderMode);
  context.showsPursuitAdvanceHeader = ["initiative", "advances"].includes(context.pursuitOrderMode);
  context.showsPursuitActedHeader =
    ["narrative", "alphabetical"].includes(context.pursuitOrderMode)
    && Boolean(scene?.system?.ativa);
  context.sceneName = scene?.name ?? context.sceneName;
  context.round = round;
  context.duration = duration;
  context.remainingRounds = Math.max(0, duration - round + 1);
  context.roundRequirement = roundRequirement;
  context.totalAdvances = finalCut
    ? Math.max(0, Math.floor(Number(finalCut.minimo) || 0))
    : "—";

  for (const phase of context.phases ?? []) {
    for (const participant of phase.participants ?? []) {
      participant.isBelowRoundRequirement =
        roundRequirement > 0 && participant.advances < roundRequirement;
    }
  }
  return context;
}

function prepareNativeCombatContext(combat) {
  const turns = nativeCombatantOrder(combat);
  const layout = nativeCombatPhaseLayout(combat);
  const currentPhase = nativeCombatPhase(combat);
  const actedRecord = combat?.getFlag?.(MODULE_ID, "improvisedActed") ?? {};
  const acted = new Set(
    actedRecord.round === layout.round && Array.isArray(actedRecord.ids)
      ? actedRecord.ids
      : []
  );
  const combatantsById = new Map(turns.map(combatant => [combatant.id, combatant]));

  const phases = PHASES.map(phase => {
    const participants = layout.phases[phase.key].map((id, index) => {
      const combatant = combatantsById.get(id);
      if (!combatant) return null;
      const actor = combatant.actor ?? null;
      const hidden = Boolean(combatant.hidden);
      if (!game.user?.isGM && hidden) return null;

      const hasActed = acted.has(combatant.id);
      const defeated = Boolean(combatant.defeated || actorHasDefeatedStatus(actor));

      return {
        // For native encounters the row identity is the Combatant ID, not the
        // Actor UUID: the same Actor may appear multiple times in one Combat.
        uuid: combatant.id,
        actorUuid: combatant.token?.uuid ?? actor?.uuid ?? "",
        combatantId: combatant.id,
        name: combatant.name ?? actor?.name ?? "Combatente",
        img: combatant.texture?.src
          ?? combatant.img
          ?? actor?.img
          ?? "icons/svg/mystery-man.svg",
        isActed: hasActed,
        isCurrent: false,
        isHidden: hidden,
        isDefeated: defeated,
        ...effectDisplay(actor),
        canDrag: Boolean(game.user?.isGM),
        canControl: Boolean(game.user?.isGM),
        actedTitle: hasActed ? "Desmarcar como já agiu" : "Marcar como já agiu",
        hiddenTitle: hidden
          ? "Mostrar no Combat Tracker para os jogadores"
          : "Ocultar no Combat Tracker para os jogadores",
        defeatedTitle: defeated
          ? "Desmarcar como derrotado"
          : "Marcar como derrotado",
        order: index
      };
    }).filter(Boolean).sort((a, b) =>
      ACTOR_NAME_COLLATOR.compare(a.name, b.name) ||
      a.combatantId.localeCompare(b.combatantId)
    );

    return {
      key: phase.key,
      label: phase.label,
      isCurrent: phase.key === currentPhase,
      count: participants.length,
      participants
    };
  });

  const phaseIndex = PHASES.findIndex(phase => phase.key === currentPhase);
  return {
    hasScene: true,
    isNativeCombat: true,
    isNativeStarted: Boolean(combat?.started),
    isCombatStarted: Boolean(combat?.started),
    canControl: Boolean(game.user?.isGM),
    sceneName: combat?.name ?? "Combate improvisado",
    brandName: "ACTION TRACKER",
    round: layout.round,
    currentPhaseKey: currentPhase,
    currentPhaseLabel: PHASE_LABELS[currentPhase] ?? PHASE_LABELS.geral,
    isFirstPhase: phaseIndex <= 0,
    isLastPhase: phaseIndex === PHASES.length - 1,
    isFirstRound: layout.round <= 1,
    phases,
    dragHint: game.user?.isGM
      ? "Arraste para mudar de fase. Use os ícones para marcar ação, ocultar dos jogadores, derrotar ou pingar participantes."
      : ""
  };
}

async function persistActionSceneStateFromCombatant(combatant, key, value) {
  const combat = combatant?.parent ?? null;
  if (!isMirrorCombat(combat) || !["hidden", "defeated"].includes(key)) return;

  const scene = actionSceneForCombat(combat);
  const uuid = combatant.getFlag?.(MODULE_ID, "participantUuid");
  if (!scene || !uuid || !(scene.system.participantes ?? []).includes(uuid)) return;

  const states = writeParticipantState(
    scene.getFlag(MODULE_ID, "participantStates") ?? {},
    uuid,
    { [key]: Boolean(value) }
  );
  await scene.setFlag(MODULE_ID, "participantStates", states);
}

const PURSUIT_SKILLS = ["atletismo", "acrobacia", "sobrevivencia", "percepcao", "furtividade", "intuicao"];

function pursuitActorFromUuid(uuid) {
  if (!uuid) return null;
  const document = fromUuidSync(uuid);
  return actorForDocument(document) ?? document ?? null;
}

function pursuitActorCanEdit(actor) {
  return Boolean(actor?.type === "personagem" && (game.user?.isGM || actor.isOwner));
}

async function addPursuitBreath(actor) {
  if (!pursuitActorCanEdit(actor)) return false;
  const current = Math.max(0, Math.floor(Number(actor.system?.estado?.perseguicao?.folego) || 0));
  await actor.update({ "system.estado.perseguicao.folego": current + 1 });
  refreshStealthTokenOverlays(actor);
  scheduleTrackerRender(0);
  return true;
}

async function removePursuitBreath(actor) {
  if (!pursuitActorCanEdit(actor)) return false;
  const current = Math.max(0, Math.floor(Number(actor.system?.estado?.perseguicao?.folego) || 0));
  if (current <= 0) return false;
  await actor.update({ "system.estado.perseguicao.folego": current - 1 });
  refreshStealthTokenOverlays(actor);
  scheduleTrackerRender(0);
  return true;
}

async function editPursuitAdvances(actor) {
  if (!pursuitActorCanEdit(actor)) return;
  const current = Math.max(0, Math.floor(Number(actor.system?.estado?.perseguicao?.avanco) || 0));
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Editar Avanço" },
    content: '<div class="form-group"><label>Avanço (PA)<input name="avanco" type="number" min="0" step="1" value="' + current + '"></label></div>',
    ok: { callback: (_event, button) => Math.max(0, Math.floor(Number(button.form.elements.avanco.value) || 0)) },
    rejectClose: false
  });
  if (value === null || value === undefined) return;
  await actor.update({ "system.estado.perseguicao.avanco": value });
  scheduleTrackerRender(0);
}


async function editPursuitInitiative(combat, combatant) {
  if (!game.user?.isGM || !combat || !combatant) return;
  const currentData = combatant.getFlag?.(MODULE_ID, "pursuitInitiative") ?? {};
  const current = Number.isFinite(Number(currentData.score)) ? Number(currentData.score) : 0;
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Editar Iniciativa" },
    content: '<div class="form-group"><label>Iniciativa (INI)<input name="initiative" type="number" min="0" step="1" value="' + current + '" autofocus></label></div>',
    ok: {
      callback: (_event, button) => {
        const parsed = Number(button.form.elements.initiative.value);
        return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : null;
      }
    },
    rejectClose: false
  });
  if (value === null || value === undefined) return;

  await combatant.setFlag(MODULE_ID, "pursuitInitiative", {
    ...currentData,
    score: value,
    manuallyEdited: true
  });
  await applyPursuitInitiativeOrder(combat);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function choosePursuitSkill(actor, title = "Escolher Perícia") {
  const options = PURSUIT_SKILLS.map(skill =>
    '<option value="' + skill + '">' + game.i18n.localize("OP2.Pericia." + skill) + '</option>'
  ).join("");
  return foundry.applications.api.DialogV2.prompt({
    window: { title },
    content: '<div class="form-group"><label>Perícia para o teste<select name="pericia">' + options + '</select></label></div>',
    ok: { callback: (_event, button) => String(button.form.elements.pericia.value || "atletismo") },
    rejectClose: false
  });
}

async function rollPursuitInitiative(combat, combatant, { skill = null, rapid = false } = {}) {
  const actor = actorForDocument(combatant?.token ?? combatant?.actor) ?? combatant?.actor ?? null;
  if (!actor || (!game.user?.isGM && !actor.isOwner)) return null;
  if (typeof game.op2?.rolarTeste !== "function") {
    ui.notifications.error("A rolagem de teste do sistema Ordem Paranormal 2 não está disponível.");
    return null;
  }
  const selectedSkill = skill ?? await choosePursuitSkill(actor, "Iniciativa da Perseguição");
  if (!selectedSkill) return null;

  const roll = await game.op2.rolarTeste(actor, {
    chavePericia: selectedSkill,
    semDT: true,
    rapido: Boolean(rapid),
    contexto: "Iniciativa da Perseguição"
  });
  if (!roll?.resultado) return null;

  const summary = pursuitDiceSummary(roll);
  const initiativeData = {
    ...summary,
    score: Number(roll.resultado.total) || 0,
    skill: selectedSkill
  };
  const original = combatant.getFlag?.(MODULE_ID, "pursuitOriginalInitiative");
  if (original === undefined) {
    await combatant.setFlag(MODULE_ID, "pursuitOriginalInitiative", {
      value: combatant.initiative ?? null
    });
  }
  await combatant.setFlag(MODULE_ID, "pursuitInitiative", initiativeData);
  await applyPursuitInitiativeOrder(combat);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
  return roll;
}

async function rollPursuitInitiativeBatch(combat, { npcsOnly = false } = {}) {
  if (!game.user?.isGM || !combat) return;
  const rows = pursuitCombatantRows(combat).filter(row =>
    (row.initiativeData?.score === undefined || row.initiativeData?.score === null) &&
    (npcsOnly ? row.actor.type === "npc" : row.actor.type === "personagem")
  );
  if (!rows.length) {
    ui.notifications.info("Não há participantes sem iniciativa para rolar.");
    return;
  }
  // One skill choice applies to the requested batch; every Actor still receives
  // its own official OP2 test and its own RA/dice tie-break data.
  const skill = await choosePursuitSkill(rows[0].actor, npcsOnly ? "Iniciativa dos NPCs" : "Iniciativa dos personagens");
  if (!skill) return;
  for (const row of rows) {
    await rollPursuitInitiative(combat, row.combatant, { skill, rapid: false });
  }
}

async function createPursuitEffortDamageCard(actor, formula) {
  const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
  const title = game.i18n.localize("OP2.Perseguicao.EsforcoTitulo");
  const buttonLabel = game.i18n.format("OP2.Perseguicao.DanoFisico", {
    ator: actor.name,
    dano: formula
  });
  const content = '<div class="op2 op2-card op2-card--investigacao">' +
    '<header class="op2-card__topo"><span class="op2-tag op2-tag--pequena">' + escape(title) + '</span></header>' +
    '<div class="op2-card__acoes"><button type="button" class="op2-botao op2-botao--pequeno" ' +
    'data-op2-acao="vigilia-rolar-dano" data-ator-uuid="' + escape(actor.uuid) + '" ' +
    'data-formula="' + escape(formula) + '" data-recurso="pv">' + escape(buttonLabel) + '</button></div></div>';
  return ChatMessage.create({
    content,
    speaker: ChatMessage.getSpeaker({ actor }),
    flags: { [SYSTEM_ID]: { tipo: "vigilia" } }
  });
}

async function rollPursuitAdvance(actor, combat) {
  if (!pursuitActorCanEdit(actor) || !combat || typeof game.op2?.rolarTeste !== "function") return null;
  const state = actor.system?.estado?.perseguicao ?? {};
  const breath = Math.max(0, Math.floor(Number(state.folego) || 0));
  const usedSkills = Array.isArray(state.periciasUsadas) ? state.periciasUsadas : [];
  const availableSkills = PURSUIT_SKILLS.filter(skill => skill === "atletismo" || !usedSkills.includes(skill));
  const skillOptions = availableSkills.map(skill =>
    '<option value="' + skill + '">' + game.i18n.localize("OP2.Pericia." + skill) + '</option>'
  ).join("");
  const effortCount = Math.max(0, Math.floor(Number(state.esforcos) || 0));
  const effortFormula = (effortCount + 1) + "d4";
  const breathLabel = foundry.utils.escapeHTML(game.i18n.format("OP2.Perseguicao.Folego", { n: breath }));
  const effortLabel = foundry.utils.escapeHTML(game.i18n.format("OP2.Perseguicao.Esforco", { formula: effortFormula }));
  const choice = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Avançar — " + foundry.utils.escapeHTML(actor.name) },
    content: '<div class="form-group"><label>Perícia<select name="pericia">' + skillOptions + '</select></label></div>' +
      '<div class="form-group"><label>' + breathLabel + '<input name="folego" type="number" min="0" max="' + Math.min(2, breath) + '" value="0"></label></div>' +
      '<label class="op2-campo op2-campo--inline"><input type="checkbox" name="esforco"><span>' + effortLabel + '</span></label>',
    ok: {
      callback: (_event, button) => ({
        skill: String(button.form.elements.pericia.value || "atletismo"),
        breath: Math.max(0, Math.min(2, breath, Math.floor(Number(button.form.elements.folego.value) || 0))),
        effort: Boolean(button.form.elements.esforco.checked)
      })
    },
    rejectClose: false
  });
  if (!choice) return null;

  const extras = Array.from({ length: choice.breath }, (_value, index) => ({
    chave: "folego." + index,
    rotulo: "Dado de Fôlego",
    tipo: "extra",
    dado: "d6"
  }));
  const roll = await game.op2.rolarTeste(actor, {
    chavePericia: choice.skill,
    dt: 10,
    passos: choice.effort ? 1 : 0,
    dadosExtras: extras,
    contexto: "Avançar — Perseguição"
  });
  if (!roll?.resultado) return null;

  const points = pursuitPointsFromTest(roll.resultado);
  const currentAdvances = Math.max(0, Math.floor(Number(state.avanco) || 0));
  const newAdvances = currentAdvances + points;
  const nextUsedSkills = choice.skill === "atletismo"
    ? usedSkills
    : [...new Set([...usedSkills, choice.skill])];
  const updates = {
    "system.estado.perseguicao.avanco": newAdvances,
    "system.estado.perseguicao.folego": Math.max(0, breath - choice.breath),
    "system.estado.perseguicao.periciasUsadas": nextUsedSkills
  };
  if (choice.effort) updates["system.estado.perseguicao.esforcos"] = effortCount + 1;

  await actor.update(updates);
  if (choice.effort) await createPursuitEffortDamageCard(actor, effortFormula);

  const combatant = [...(combat.combatants ?? [])].find(entry =>
    (actorForDocument(entry.token ?? entry.actor) ?? entry.actor)?.uuid === actor.uuid
  );
  if (combatant) {
    await combatant.setFlag(MODULE_ID, "pursuitLastAdvanceRoll", {
      ...pursuitDiceSummary(roll),
      success: Boolean(roll.resultado.sucesso),
      points,
      skill: choice.skill
    });
  }
  refreshStealthTokenOverlays(actor);
  scheduleTrackerRender(0);
  return { roll, points, advances: newAdvances };
}

async function performPursuitAdvance(actor, combat, scene = null) {
  const actionScene = scene ?? (isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null);
  if (actionScene?.system?.tipo === "perseguicao" && typeof game.op2?.vigilia?.avancar === "function") {
    return game.op2.vigilia.avancar(actor, actionScene);
  }
  return rollPursuitAdvance(actor, combat);
}

async function togglePursuitActed(combat, combatantId) {
  if (!combat || !combatantId) return;
  const combatant = combat.combatants?.get?.(combatantId)
    ?? [...(combat.combatants ?? [])].find(entry => entry.id === combatantId);
  const actor = actorForDocument(combatant?.token ?? combatant?.actor) ?? combatant?.actor ?? null;
  if (!actor || (!game.user?.isGM && !actor.isOwner)) return;
  const round = Math.max(0, Number(combat.round) || 0);
  const acted = pursuitActedState(combat);
  if (acted.has(combatantId)) acted.delete(combatantId);
  else acted.add(combatantId);
  await combat.setFlag(MODULE_ID, "pursuitActed", { round, ids: [...acted] });
  scheduleTrackerRender(0);
}

async function navigatePursuitTurn(combat, direction = "next") {
  if (!game.user?.isGM || !combat?.started || !["next", "previous"].includes(direction)) return;

  const startingRound = Math.max(0, Number(combat.round) || 0);
  const previousCurrentId = combat.combatant?.id ?? null;
  const acted = pursuitActedState(combat);

  if (direction === "previous") {
    await combat.previousTurn();
  } else {
    if (previousCurrentId) acted.add(previousCurrentId);
    await combat.setFlag(MODULE_ID, "pursuitActed", {
      round: startingRound,
      ids: [...acted]
    });
    await combat.nextTurn();
  }

  const currentRound = Math.max(0, Number(combat.round) || 0);
  const currentId = combat.combatant?.id ?? null;
  if (currentRound !== startingRound) {
    await combat.setFlag(MODULE_ID, "pursuitActed", { round: currentRound, ids: [] });
  } else {
    const currentActed = pursuitActedState(combat);
    if (direction === "previous" && currentId) currentActed.delete(currentId);
    await combat.setFlag(MODULE_ID, "pursuitActed", {
      round: currentRound,
      ids: [...currentActed]
    });
  }

  await combat.setFlag(MODULE_ID, "pursuitCurrentTurn", currentId);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function navigatePursuitRound(combat, direction = "next") {
  if (!game.user?.isGM || !combat?.started || !["next", "previous"].includes(direction)) return;
  const startingRound = Math.max(0, Number(combat.round) || 0);
  if (direction === "previous") await combat.previousRound();
  else await combat.nextRound();

  const currentRound = Math.max(0, Number(combat.round) || 0);
  if (currentRound === startingRound) return;
  await combat.setFlag(MODULE_ID, "pursuitActed", { round: currentRound, ids: [] });
  await combat.setFlag(MODULE_ID, "pursuitCurrentTurn", combat.combatant?.id ?? null);
  refreshActivePhaseTurnMarkers(combat);
  scheduleTrackerRender(0);
}

async function configureActionScenePursuitDuration(scene) {
  if (!game.user?.isGM || scene?.type !== "cena-acao" || scene.system?.tipo !== "perseguicao") return;
  const params = scene.system?.perseguicao ?? {};
  const current = Math.max(1, Math.floor(Number(params.rodadas) || 4));
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Duração da Perseguição" },
    content: '<div class="form-group"><label>Rodadas<input name="duration" type="number" min="1" step="1" value="' + current + '"></label></div>',
    ok: { callback: (_event, button) => Math.max(1, Math.floor(Number(button.form.elements.duration.value) || 1)) },
    rejectClose: false
  });
  if (value === null || value === undefined) return;
  await scene.update({ "system.perseguicao.rodadas": value });
  scheduleTrackerRender(0);
}

async function configureActionScenePursuitAdvances(scene) {
  if (!game.user?.isGM || scene?.type !== "cena-acao" || scene.system?.tipo !== "perseguicao") return;
  const params = scene.system?.perseguicao ?? {};
  const firstRound = Math.max(1, Number(scene.system?.rodada) || 1);
  const duration = Math.max(1, Math.floor(Number(params.rodadas) || 4));
  const lastRound = Math.max(firstRound, duration);
  const currentCuts = Array.isArray(params.cortes) ? params.cortes : [];
  const roundFields = [];

  for (let round = firstRound; round <= lastRound; round += 1) {
    const requirement = Math.max(
      0,
      Math.floor(Number(currentCuts.find(cut => Number(cut?.rodada) === round)?.minimo) || 0)
    );
    roundFields.push(
      '<div class="form-group pat-pursuit-requirement-field">' +
        '<label>Avanço mínimo ao final da rodada ' + round +
          '<input name="round_' + round + '" type="number" min="0" step="1" value="' + requirement + '">' +
        '</label>' +
      '</div>'
    );
  }

  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Avanço necessário por rodada" },
    content:
      '<fieldset class="pat-pursuit-requirements"><legend>Rodadas restantes</legend>' +
        roundFields.join("") +
      '</fieldset>',
    ok: {
      callback: (_event, button) => {
        const updatedCuts = currentCuts.filter(cut => {
          const round = Number(cut?.rodada);
          return !Number.isInteger(round) || round < firstRound || round > lastRound;
        });
        for (let round = firstRound; round <= lastRound; round += 1) {
          const field = button.form.elements.namedItem("round_" + round);
          const previous = currentCuts.find(cut => Number(cut?.rodada) === round) ?? {};
          updatedCuts.push({
            ...previous,
            rodada: round,
            minimo: Math.max(0, Math.floor(Number(field?.value) || 0))
          });
        }
        updatedCuts.sort((a, b) => Number(a.rodada) - Number(b.rodada));
        return updatedCuts;
      }
    },
    rejectClose: false
  });
  if (!Array.isArray(result)) return;
  await scene.update({ "system.perseguicao.cortes": result });
  scheduleTrackerRender(0);
}

async function configurePursuitDuration(combat) {
  if (!game.user?.isGM || !combat) return;
  const settings = pursuitEncounterSettings(combat);
  const value = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Duração da Perseguição" },
    content: '<div class="form-group"><label>Rodadas<input name="duration" type="number" min="1" step="1" value="' + settings.duration + '"></label></div>',
    ok: { callback: (_event, button) => Math.max(1, Math.floor(Number(button.form.elements.duration.value) || 1)) },
    rejectClose: false
  });
  if (value === null || value === undefined) return;
  await combat.setFlag(MODULE_ID, "pursuitSettings", { ...settings, duration: value });
  scheduleTrackerRender(0);
}

async function configurePursuitAdvances(combat) {
  if (!game.user?.isGM || !combat) return;
  const settings = pursuitEncounterSettings(combat);
  const firstRound = Math.max(1, Number(combat.round) || 1);
  const lastRound = Math.max(firstRound, settings.duration);
  const roundFields = [];

  for (let round = firstRound; round <= lastRound; round += 1) {
    const requirement = Math.max(
      0,
      Math.floor(Number(settings.roundRequirements?.[String(round)]) || 0)
    );
    roundFields.push(
      '<div class="form-group pat-pursuit-requirement-field">' +
        '<label>Avanço mínimo ao final da rodada ' + round +
          '<input name="round_' + round + '" type="number" min="0" step="1" value="' + requirement + '">' +
        '</label>' +
      '</div>'
    );
  }

  const result = await foundry.applications.api.DialogV2.prompt({
    window: { title: "Avanço necessário por rodada" },
    content:
      '<div class="form-group"><label>Avanço total para chegar a um local seguro' +
        '<input name="total" type="number" min="0" step="1" value="' + settings.totalAdvances + '">' +
      '</label></div>' +
      '<fieldset class="pat-pursuit-requirements"><legend>Rodadas restantes</legend>' +
        roundFields.join("") +
      '</fieldset>',
    ok: {
      callback: (_event, button) => {
        const roundRequirements = { ...settings.roundRequirements };
        for (let round = firstRound; round <= lastRound; round += 1) {
          const field = button.form.elements.namedItem("round_" + round);
          roundRequirements[String(round)] = Math.max(
            0,
            Math.floor(Number(field?.value) || 0)
          );
        }
        return {
          total: Math.max(0, Math.floor(Number(button.form.elements.total.value) || 0)),
          roundRequirements
        };
      }
    },
    rejectClose: false
  });
  if (!result) return;
  await combat.setFlag(MODULE_ID, "pursuitSettings", {
    ...settings,
    totalAdvances: result.total,
    roundRequirements: result.roundRequirements
  });
  scheduleTrackerRender(0);
}

function initialPursuitBreath(actor) {
  const vigorDie = actor?.system?.pericias?.vigor?.dadoEfetivo;
  const faces = Number(String(vigorDie ?? "").match(/\d+/)?.[0]);
  if (Number.isFinite(faces) && faces > 0) return Math.floor(faces / 2);
  return Math.max(0, Math.floor(Number(actor?.system?.estado?.perseguicao?.folego) || 0));
}

function combatantIsDefeated(combatant, scene = null) {
  if (!combatant) return false;
  if (Boolean(combatant.defeated) || actorHasDefeatedStatus(combatant.actor)) return true;

  const participantUuid = scene
    ? combatant.getFlag?.(MODULE_ID, "participantUuid")
    : null;
  if (!participantUuid) return false;
  const actor = combatant.actor ?? resolveActor(participantUuid, scene);
  return getParticipantState(scene, participantUuid, actor).defeated;
}

function activePhaseCombatantIds(combat) {
  if (!combat) return new Set();

  if (trackerPresentationForCombat(combat) === "pursuit") {
    const active = combat?.combatant ?? null;
    return active && !combatantIsDefeated(active) ? new Set([active.id]) : new Set();
  }

  if (trackerPresentationForCombat(combat) === "stealth") {
    if (isMirrorCombat(combat)) {
      const scene = actionSceneForCombat(combat);
      if (!scene) return new Set();
      const layout = stealthSceneLayout(scene);
      const phaseKey = scene.system.fase === "criaturas" ? "inimigos" : "aliados";
      const participantUuids = new Set(layout.phases[phaseKey] ?? []);
      const acted = new Set((scene.system.agiram ?? []).map(entry => entry.ator));
      return new Set(
        [...(combat.combatants ?? [])]
          .filter(combatant => {
            const uuid = combatant.getFlag?.(MODULE_ID, "participantUuid");
            return participantUuids.has(uuid) &&
              !acted.has(uuid) &&
              !combatantIsDefeated(combatant, scene);
          })
          .map(combatant => combatant.id)
      );
    }

    const layout = stealthNativeLayout(combat);
    const phaseKey = stealthNativePhase(combat);
    const round = Math.max(0, Number(combat.round) || 0);
    const record = combat.getFlag?.(MODULE_ID, "stealthActed") ?? {};
    const acted = new Set(
      record.round === round && Array.isArray(record.ids) ? record.ids : []
    );
    const combatantsById = new Map(
      [...(combat.combatants ?? [])].map(combatant => [combatant.id, combatant])
    );
    return new Set(
      (layout.phases[phaseKey] ?? []).filter(id =>
        !acted.has(id) && !combatantIsDefeated(combatantsById.get(id))
      )
    );
  }

  if (isMirrorCombat(combat)) {
    const scene = actionSceneForCombat(combat);
    if (!scene) return new Set();
    const phase = scene.system.fase;
    const participantUuids = new Set(phaseLayout(scene).phases[phase] ?? []);
    // OP2 has one standard action per participant per round. Once a
    // participant acts in any phase, their turn marker must stay hidden in
    // every later phase until the next round clears system.agiram.
    const actedThisRound = new Set((scene.system.agiram ?? []).map(entry => entry.ator));
    return new Set(
      [...(combat.combatants ?? [])]
        .filter(combatant => {
          const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
          return participantUuids.has(uuid) &&
            !actedThisRound.has(uuid) &&
            !combatantIsDefeated(combatant, scene);
        })
        .map(combatant => combatant.id)
    );
  }

  const layout = nativeCombatPhaseLayout(combat);
  const currentPhase = nativeCombatPhase(combat);
  const actedRecord = combat.getFlag(MODULE_ID, "improvisedActed") ?? {};
  const actedThisRound = new Set(
    actedRecord.round === layout.round && Array.isArray(actedRecord.ids)
      ? actedRecord.ids
      : []
  );
  const combatantsById = new Map(layout.combatants.map(combatant => [combatant.id, combatant]));
  return new Set(
    (layout.phases[currentPhase] ?? []).filter(id =>
      !actedThisRound.has(id) && !combatantIsDefeated(combatantsById.get(id))
    )
  );
}

/**
 * Let Foundry's own Token._refreshTurnMarker render its normal marker for each
 * member of the currently active OP2 phase. We temporarily override only the
 * viewed Combat accessor during each synchronous token refresh, then restore
 * it immediately. This reuses the core marker animation, tint, visibility,
 * and token-specific settings.
 */
const PAT_TOKEN_MARKER_ADAPTER = Symbol.for("paranormal-action-tracker.token-marker-adapter");

function installTokenTurnMarkerAdapter() {
  const tokenConfig = globalThis.CONFIG?.Token;
  const BaseToken = tokenConfig?.objectClass;
  if (typeof BaseToken !== "function") {
    console.warn(MODULE_ID + " | CONFIG.Token.objectClass indisponível; não foi possível instalar o adaptador de marcador.");
    return false;
  }
  if (BaseToken[PAT_TOKEN_MARKER_ADAPTER]) return true;

  class ParanormalActionToken extends BaseToken {
    patRefreshTurnMarker() {
      if (typeof this._refreshTurnMarker !== "function") return false;
      this._refreshTurnMarker();
      return true;
    }
  }

  Object.defineProperty(ParanormalActionToken, PAT_TOKEN_MARKER_ADAPTER, { value: true });
  tokenConfig.objectClass = ParanormalActionToken;
  return true;
}

function isStableCanvasTokenForVisualRefresh(token, sceneId) {
  const document = token?.document;
  const mesh = token?.mesh;
  return Boolean(
    document &&
    document.parent?.id === sceneId &&
    mesh &&
    !mesh.destroyed &&
    Number.isFinite(mesh.width) &&
    mesh.width > 0 &&
    Number.isFinite(mesh.height) &&
    mesh.height > 0 &&
    !token.destroyed &&
    !token.isDragged &&
    !token.isPreview &&
    !(token.animationContexts?.size) &&
    typeof token.renderFlags?.set === "function"
  );
}

/**
 * Ask Foundry's RenderFlags pipeline to reconcile each idle Token's geometry
 * after a Canvas load. This deliberately does not update TokenDocument x/y or
 * texture data: it only reapplies the current document state to the placeable
 * and its PIXI mesh using the v14 render lifecycle.
 */
let canvasVisualReconciliationSceneId = null;
let canvasVisualReconciliationGeneration = 0;

function scheduleCanvasFrame(callback) {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(callback);
  else setTimeout(callback, 16);
}

/**
 * Reconcile token position after Foundry and other modules have completed
 * their Canvas-ready work. Canvas already owns token sizing and mesh creation
 * during the initial draw, so this pass deliberately does not request a
 * refreshSize operation through the RenderFlags ticker.
 *
 * Turn markers are refreshed only after the geometry pass has been processed
 * by the renderer. This avoids creating SVG marker textures while token meshes
 * are still settling during a full page reload.
 */
function queueCanvasTokenVisualReconciliation(sceneId = canvas?.scene?.id) {
  if (!sceneId || !canvas?.ready) return;

  const generation = ++canvasVisualReconciliationGeneration;
  canvasVisualReconciliationSceneId = sceneId;
  const isCurrentCanvas = () => (
    generation === canvasVisualReconciliationGeneration &&
    canvas?.ready &&
    canvas.scene?.id === sceneId
  );
  const clearPending = () => {
    if (generation === canvasVisualReconciliationGeneration) {
      canvasVisualReconciliationSceneId = null;
    }
  };

  // Wait for all synchronous canvasReady hooks and at least one completed
  // browser frame before touching the placeables.
  scheduleCanvasFrame(() => scheduleCanvasFrame(() => {
    if (!isCurrentCanvas()) {
      clearPending();
      return;
    }

    let queued = 0;
    for (const token of canvas.tokens?.placeables ?? []) {
      if (!isStableCanvasTokenForVisualRefresh(token, sceneId)) continue;

      // Only reapply the current position. The Canvas has already created
      // the token dimensions and mesh; requesting refreshSize here re-enters
      // Token._refreshSize from the ticker while placeables may still settle.
      token.renderFlags.set({ refreshPosition: true });
      queued++;
    }

    if (queued) {
      console.debug(MODULE_ID + " | reconciliação de posição dos tokens agendada pelo RenderFlags do Foundry.", {
        sceneId,
        tokenCount: queued
      });
    }

    // Give Foundry's RenderFlags ticker time to apply the geometry changes
    // before the native turn-marker renderer creates or removes SVG textures.
    scheduleCanvasFrame(() => scheduleCanvasFrame(() => {
      if (!isCurrentCanvas()) {
        clearPending();
        return;
      }

      clearPending();
      const tracker = ui?.combat;
      const combat = [
        tracker?.viewed,
        game?.combats?.viewed,
        game?.combat,
        tracker?._patDisplayedCombat,
        tracker?._patCombatForPartsRender,
        combatForPartsRender
      ].find(isSelectableTrackerCombat) ?? null;
      if (isOP2TrackerView(combat)) refreshActivePhaseTurnMarkers(combat);
      else refreshFoundryNativeTurnMarkers(combat);
    }));
  }));
}

function isReadyCanvasTokenForMarker(token, sceneId = canvas?.scene?.id) {
  const document = token?.document;
  const mesh = token?.mesh;
  return Boolean(
    document &&
    document.parent?.id === sceneId &&
    mesh &&
    !mesh.destroyed &&
    typeof token.patRefreshTurnMarker === "function"
  );
}

function suppressNextPursuitMarkerRefresh(tracker, combat) {
  if (!tracker || !combat?.id || trackerPresentationForCombat(combat) !== "pursuit") return;
  tracker._patSkipPursuitMarkerRefreshForCombatId = combat.id;
}

function refreshActivePhaseTurnMarkers(combat = null) {
  if (
    !combat ||
    !isOP2TrackerView(combat) ||
    !canvas?.ready ||
    !canvas.scene ||
    canvasVisualReconciliationSceneId === canvas.scene.id
  ) return;

  const encounters = game?.combats;
  if (!encounters) return;
  const priorViewed = Object.getOwnPropertyDescriptor(encounters, "viewed");
  try {
    Object.defineProperty(encounters, "viewed", {
      configurable: true,
      enumerable: false,
      value: combat
    });
  } catch (error) {
    if (game?.combat?.id !== combat.id) {
      console.warn(MODULE_ID + " | não foi possível selecionar temporariamente o Combat para atualizar os marcadores.", error);
      return;
    }
  }

  const sceneId = canvas.scene.id;
  const fullRefresh = lastTurnMarkerSceneId !== sceneId;
  const previouslyMarkedTokens = lastTurnMarkerTokens;
  const currentMarkerTokens = new Set();
  const phaseCombatantIds = activePhaseCombatantIds(combat);
  const allCombatants = [...(combat.combatants ?? [])];
  const combatantsByTokenId = new Map(
    allCombatants
      .filter(combatant => combatant.tokenId)
      .map(combatant => [combatant.tokenId, combatant])
  );
  // Action Scene participants are often Actor UUIDs rather than Token UUIDs.
  // Their mirror Combatants therefore need an Actor fallback for each placed
  // Token belonging to that Actor.
  const combatantsByActorId = new Map();
  const combatantsByActorUuid = new Map();
  for (const combatant of allCombatants) {
    if (combatant.tokenId) continue;
    const actorId = combatant.actorId ?? combatant.actor?.id;
    if (actorId) {
      const entries = combatantsByActorId.get(actorId) ?? [];
      entries.push(combatant);
      combatantsByActorId.set(actorId, entries);
    }
    const actorUuid = combatant.actor?.uuid;
    if (actorUuid) {
      const entries = combatantsByActorUuid.get(actorUuid) ?? [];
      entries.push(combatant);
      combatantsByActorUuid.set(actorUuid, entries);
    }
  }

  try {
    for (const token of canvas.tokens?.placeables ?? []) {
      if (!isReadyCanvasTokenForMarker(token, sceneId)) continue;
      const tokenDocument = token.document;
      const directCombatant = combatantsByTokenId.get(tokenDocument.id);
      const actorUuid = token.actor?.uuid ?? tokenDocument?.actor?.uuid;
      const actorId = tokenDocument?.actorId ?? token.actor?.id;
      const actorCombatant = (actorUuid && combatantsByActorUuid.get(actorUuid)?.[0])
        ?? (actorId && combatantsByActorId.get(actorId)?.[0])
        ?? null;
      const combatant = directCombatant ?? actorCombatant;
      const isActivePhaseCombatant = Boolean(combatant && phaseCombatantIds.has(combatant.id));

      if (isActivePhaseCombatant) currentMarkerTokens.add(token);
      // On the first pass of each Canvas, retain the complete cleanup behavior.
      // Later passes only refresh active Tokens and those touched by the prior
      // phase/combat, which is enough to set new markers and clear old ones.
      if (!fullRefresh && !isActivePhaseCombatant && !previouslyMarkedTokens.has(token)) continue;

      const priorCombatant = Object.getOwnPropertyDescriptor(combat, "combatant");
      try {
        const markerCombatant = isActivePhaseCombatant
          ? directCombatant
            ? directCombatant
            : new Proxy(actorCombatant, {
                get(target, property, receiver) {
                  if (property === "tokenId") return tokenDocument?.id ?? null;
                  return Reflect.get(target, property, receiver);
                }
              })
          : null;
        Object.defineProperty(combat, "combatant", {
          configurable: true,
          enumerable: false,
          value: markerCombatant
        });
        token.patRefreshTurnMarker?.();
      } catch (error) {
        console.warn(MODULE_ID + " | não foi possível atualizar o marcador de fase do token.", {
          tokenId: token.document?.id,
          error
        });
      } finally {
        if (priorCombatant) Object.defineProperty(combat, "combatant", priorCombatant);
        else delete combat.combatant;
      }
    }
    lastTurnMarkerTokens = currentMarkerTokens;
    lastTurnMarkerSceneId = sceneId;
  } finally {
    if (priorViewed) Object.defineProperty(encounters, "viewed", priorViewed);
    else delete encounters.viewed;
  }
}

function tokenMatchesNativeCombatant(token, combatant) {
  if (!token || !combatant) return false;
  if (combatant.tokenId) return token.document?.id === combatant.tokenId;
  const actor = combatant.actor ?? null;
  const actorUuid = actor?.uuid;
  const actorId = combatant.actorId ?? actor?.id;
  return Boolean(
    (actorUuid && token.actor?.uuid === actorUuid) ||
    (actorId && (
      token.document?.actorId === actorId ||
      token.actor?.id === actorId
    ))
  );
}

function refreshFoundryNativeTurnMarkers(combat = null) {
  if (
    !combat ||
    !canvas?.ready ||
    !canvas.scene ||
    canvasVisualReconciliationSceneId === canvas.scene.id
  ) return;
  const encounters = game?.combats;
  if (!encounters) return;
  const priorViewed = Object.getOwnPropertyDescriptor(encounters, "viewed");
  try {
    Object.defineProperty(encounters, "viewed", {
      configurable: true,
      enumerable: false,
      value: combat
    });

    const sceneId = canvas.scene.id;
    const fullRefresh = lastTurnMarkerSceneId !== sceneId;
    const previouslyMarkedTokens = lastTurnMarkerTokens;
    const currentCombatant = combat.combatant ?? null;
    const currentMarkerTokens = new Set();

    for (const token of canvas.tokens?.placeables ?? []) {
      if (!isReadyCanvasTokenForMarker(token, sceneId)) continue;
      const isCurrentCombatantToken = tokenMatchesNativeCombatant(token, currentCombatant);
      if (isCurrentCombatantToken) currentMarkerTokens.add(token);
      if (!fullRefresh && !isCurrentCombatantToken && !previouslyMarkedTokens.has(token)) continue;
      token.patRefreshTurnMarker();
    }

    lastTurnMarkerTokens = currentMarkerTokens;
    lastTurnMarkerSceneId = sceneId;
  } catch (error) {
    console.warn(MODULE_ID + " | não foi possível restaurar o marcador nativo do Foundry.", error);
  } finally {
    if (priorViewed) Object.defineProperty(encounters, "viewed", priorViewed);
    else delete encounters.viewed;
  }
}

function trackerPresentationForCombat(combat) {
  if (!combat) return "native";
  const saved = combat.getFlag?.(MODULE_ID, "trackerPresentation");
  if (["op2", "stealth", "pursuit", "native"].includes(saved)) return saved;
  if (isMirrorCombat(combat)) {
    const scene = actionSceneForCombat(combat, true);
    if (scene?.system?.tipo === "combate") return "op2";
    if (scene?.system?.tipo === "furtividade") return "stealth";
    if (scene?.system?.tipo === "perseguicao") return "pursuit";
    return "native";
  }
  if (
    combat.getFlag?.(MODULE_ID, "improvisedPhaseLayout") ||
    combat.getFlag?.(MODULE_ID, "improvisedActed")
  ) return "op2";
  return "native";
}

async function markAsImprovisedCombat(combat) {
  if (!game.user?.isGM || !combat || isMirrorCombat(combat)) return;
  await combat.setFlag(MODULE_ID, "trackerPresentation", "op2");
  const round = Math.max(0, Number(combat.round) || 0);
  await ensurePhaseClockCombatants(combat);
  await combat.setFlag(MODULE_ID, "improvisedCurrentPhase", "geral");
  await combat.setFlag(MODULE_ID, "improvisedPhaseRound", round);
  if (!combat.getFlag(MODULE_ID, "improvisedActed")) {
    await combat.setFlag(MODULE_ID, "improvisedActed", { round, ids: [] });
  }
}

function combatsForTracker(tracker) {
  const entries = new Map();
  const add = combat => {
    if (!isSelectableTrackerCombat(combat)) return;
    entries.set(combat.id, combat);
  };
  for (const combat of tracker?.combats ?? []) add(combat);

  // The native tracker getter limits its list to Combats applicable to
  // the viewed canvas Scene. The GM can additionally browse every world
  // Combat; players keep the permission-filtered native tracker list.
  if (game.user?.isGM) {
    for (const combat of game.combats?.contents ?? game.combats ?? []) add(combat);
  }
  return [...entries.values()];
}

function prepareContext(scene, combat) {
  if (!scene) return {
    hasScene: false,
    canControl: game.user.isGM,
    phases: [],
    sceneName: combat?.name ?? "Cena de Ação indisponível",
    brandName: "ACTION TRACKER",
    round: combat?.round ?? 0,
    currentPhaseLabel: "—",
    isLastPhase: false,
    dragHint: ""
  };

  const layout = phaseLayout(scene);
  const acted = scene.system.agiram ?? [];
  const actionsByActor = new Map();
  for (const action of acted) {
    const entries = actionsByActor.get(action.ator) ?? [];
    entries.push(action);
    actionsByActor.set(action.ator, entries);
  }

  const mirrorCombatants = new Map();
  for (const combatant of combat?.combatants ?? []) {
    const uuid = combatant.getFlag(MODULE_ID, "participantUuid");
    if (uuid) mirrorCombatants.set(uuid, combatant);
  }

  const savedStates = scene.getFlag(MODULE_ID, "participantStates") ?? {};
  const phases = PHASES.map(phase => {
    const participants = layout.phases[phase.key].map(uuid => {
      const actor = resolveActor(uuid, scene);
      if (!actor) return null;
      const state = getParticipantState(scene, uuid, actor, savedStates);
      if (!game.user.isGM && state.hidden) return null;
      const actions = actionsByActor.get(uuid) ?? [];
      const actionPhases = [...new Set(actions.map(entry => PHASE_LABELS[entry.fase]).filter(Boolean))];
      const mirrorCombatant = mirrorCombatants.get(uuid);
      // Action Scene participants may be stored as Actor UUIDs while the native
      // Combatant is backed by a placed TokenDocument. Prefer that same token
      // texture so both tracker origins render the exact same portrait source.
      const participantToken = participantTokenDocuments(uuid, actor).find(document =>
        document.parent?.id === canvas?.scene?.id
      ) ?? null;
      return {
        uuid,
        actorUuid: actor.uuid,
        combatantId: mirrorCombatant?.id ?? "",
        name: actor.name ?? "Participante",
        img: mirrorCombatant?.token?.texture?.src
          ?? participantToken?.texture?.src
          ?? mirrorCombatant?.texture?.src
          ?? mirrorCombatant?.img
          ?? actor.prototypeToken?.texture?.src
          ?? actor.img
          ?? "icons/svg/mystery-man.svg",
        isActed: actions.length > 0,
        isHidden: state.hidden,
        isDefeated: state.defeated,
        ...effectDisplay(actor),
        canDrag: game.user.isGM,
        canControl: game.user.isGM,
        actedTitle: actions.length ? "Desmarcar como já agiu" : "Marcar como já agiu",
        hiddenTitle: state.hidden
          ? "Mostrar no Combat Tracker dos jogadores"
          : "Ocultar no Combat Tracker dos jogadores",
        defeatedTitle: state.defeated ? "Desmarcar como derrotado" : "Marcar como derrotado"
      };
    }).filter(Boolean).sort((a, b) =>
      ACTOR_NAME_COLLATOR.compare(a.name, b.name) || a.uuid.localeCompare(b.uuid)
    );
    return {
      key: phase.key,
      label: phase.label,
      isCurrent: scene.system.fase === phase.key,
      count: participants.length,
      participants
    };
  });

  return {
    hasScene: true,
    isCombatStarted: Boolean(scene.system.ativa),
    canControl: game.user.isGM,
    sceneName: scene.name,
    brandName: scene.name || "ACTION TRACKER",
    round: scene.system.rodada,
    currentPhaseKey: scene.system.fase,
    currentPhaseLabel: scene.system.ativa
      ? PHASE_LABELS[scene.system.fase] ?? "Fase não identificada"
      : "Não iniciado",
    isFirstPhase: scene.system.fase === PHASES[0].key,
    isLastPhase: scene.system.fase === PHASES[PHASES.length - 1].key,
    isFirstRound: Number(scene.system.rodada) <= 1,
    phases,
    dragHint: game.user.isGM
      ? "Arraste para mudar de fase. Use os ícones para marcar ação, ocultar dos jogadores, derrotar ou pingar participantes."
      : ""
  };
}

function playerTurnFooterButtons(context, scene, combat) {
  if (game.user?.isGM || !context?.hasScene || !context.isCombatStarted) return [];

  // A player may own several Actors, but their personal turn button belongs
  // only to the Character assigned to their Foundry User account.
  const representedActor = game.user?.character;
  if (representedActor?.type !== "personagem" || !representedActor.isOwner) return [];

  const phaseKey = context.currentPhaseKey ?? scene?.system?.fase ?? null;
  if (!phaseKey) return [];
  const phase = (context.phases ?? []).find(entry => entry.key === phaseKey);
  if (!phase) return [];

  const source = scene ? "scene" : "combat";
  const round = scene
    ? Math.max(0, Number(scene.system?.rodada) || 0)
    : Math.max(0, Number(combat?.round) || 0);

  const participant = (phase.participants ?? []).find(entry => {
    if (entry.isDefeated) return false;

    if (scene) {
      const actor = resolveActor(entry.uuid, scene)
        ?? resolveActor(entry.actorUuid, scene);
      return actor?.uuid === representedActor.uuid;
    }

    if (combat) {
      const combatantId = entry.combatantId ?? entry.uuid;
      const combatant = combat.combatants?.get?.(combatantId)
        ?? [...(combat.combatants ?? [])].find(candidate => candidate.id === combatantId);
      const actor = actorForDocument(combatant?.token ?? combatant?.actor) ?? combatant?.actor ?? null;
      return actor?.uuid === representedActor.uuid;
    }

    return false;
  });

  if (!participant) return [];

  const combatantId = participant.combatantId ?? participant.uuid ?? "";
  const pendingRequest = representedActor.getFlag?.(MODULE_ID, PLAYER_FINISH_TURN_REQUEST_FLAG);
  const isPending = Boolean(
    pendingRequest &&
    pendingRequest.source === source &&
    Number(pendingRequest.round) === round &&
    pendingRequest.phaseKey === phaseKey &&
    (scene
      ? pendingRequest.sceneUuid === scene.uuid &&
        pendingRequest.participantUuid === participant.uuid
      : pendingRequest.combatId === combat?.id &&
        pendingRequest.combatantId === combatantId)
  );
  const isActed = Boolean(participant.isActed);

  return [{
    actorUuid: representedActor.uuid,
    source,
    sceneUuid: scene?.uuid ?? "",
    combatId: combat?.id ?? "",
    participantUuid: scene ? participant.uuid : "",
    combatantId: scene ? "" : combatantId,
    round,
    phaseKey,
    isActed,
    isPending,
    disabled: isActed || isPending
  }];
}

async function saveMove(scene, payload, targetPhase, targetIndex) {
  if (scene?.system?.tipo === "furtividade") {
    return saveStealthSceneMove(scene, payload.uuid, targetPhase, targetIndex);
  }
  if (!game.user.isGM || !PHASE_LABELS[payload.sourcePhase] || !PHASE_LABELS[targetPhase]) return;
  if (!(scene.system.participantes ?? []).includes(payload.uuid)) return;

  const layout = phaseLayout(scene);
  const source = layout.phases[payload.sourcePhase];
  const destination = layout.phases[targetPhase];
  if (!source || !destination || (payload.copy && payload.sourcePhase === targetPhase)) return;
  if (!payload.copy) {
    const oldIndex = source.indexOf(payload.uuid);
    if (oldIndex >= 0) source.splice(oldIndex, 1);
  }
  if (destination.includes(payload.uuid)) return;
  const index = Math.max(0, Math.min(Number(targetIndex) || 0, destination.length));
  destination.splice(index, 0, payload.uuid);
  await scene.setFlag(MODULE_ID, "phaseLayout", { round: Number(scene.system.rodada) || 0, phases: layout.phases });
  await advanceActionScenePhaseIfComplete(scene);
  const mirror = [...(game.combats ?? [])].find(candidate =>
    isMirrorCombat(candidate) &&
    candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
  );
  refreshActivePhaseTurnMarkers(mirror);
  scheduleTrackerRender();
}

function parsePayload(event) {
  try {
    const value = JSON.parse(event.dataTransfer?.getData("text/plain") ?? "null");
    return value?.uuid && (
      PHASE_LABELS[value.sourcePhase] ||
      STEALTH_PHASE_LABELS[value.sourcePhase] ||
      value.sourcePhase === "esperando" ||
      value.sourcePhase === "perseguicao"
    ) ? value : null;
  } catch (_) { return null; }
}

export function registerTracker() {
  installTokenTurnMarkerAdapter();
  registerCombatEndHandler(async (combat, { hadCombatants } = {}) => {
    if (!hadCombatants || !combat || isMirrorCombat(combat)) return;
    await finalizeIndependentTrackerCombat(combat);
    scheduleTrackerRender(0);
  });
  const NativeTracker = CONFIG.ui?.combat;
  if (!NativeTracker) {
    console.error(MODULE_ID + " | CONFIG.ui.combat indisponível; tracker original mantido.");
    return;
  }

  function applicationPart(tracker, partId) {
    const root = tracker.element;
    if (!root) return null;
    return root.querySelector('[data-application-part="' + partId + '"]')
      ?? root.querySelector("#combat-" + partId)
      ?? root.querySelector(".combat-" + partId + "-part")
      ?? null;
  }

  function participantUuid(target) {
    return contextRow(target)?.dataset.participantUuid ?? null;
  }

  // Prefer the Combat the tracker instance is actually displaying. game.combat
  // is a useful fallback while the sidebar is being initialized or re-rendered.
  function viewedCombatFor(tracker) {
    const listed = [
      ...(tracker?.combats ?? []),
      ...(game?.combats?.contents ?? game?.combats ?? [])
    ];
    const candidates = [
      tracker?.viewed,
      ui?.combat?.viewed,
      game?.combat,
      ...listed.filter(combat => combat?.active),
      tracker?._patDisplayedCombat,
      tracker?._patCombatForPartsRender,
      ...listed
    ];
    return candidates.find(isSelectableTrackerCombat) ?? null;
  }

  // Foundry v14's CombatTracker.combats only contains encounters applicable to
  // the currently viewed Canvas Scene. The OP2 selector intentionally lists
  // every encounter for the GM, so temporarily expose the selected document to
  // the native cycle handler when it is outside that scene-filtered collection.
  async function selectCombatThroughNativeCycle(tracker, event, target, combat) {
    if (!tracker || !combat || typeof tracker.patCycleCombat !== "function") {
      throw new Error("O seletor nativo de combates do Foundry não está disponível.");
    }

    const current = [...(tracker.combats ?? [])];
    const selectable = current.some(entry => entry.id === combat.id)
      ? current
      : [...current, combat];
    const priorDescriptor = Object.getOwnPropertyDescriptor(tracker, "combats");
    let installed = false;

    if (!current.some(entry => entry.id === combat.id)) {
      Object.defineProperty(tracker, "combats", {
        configurable: true,
        enumerable: false,
        get: () => selectable
      });
      installed = true;
    }

    try {
      const currentlyViewed = viewedCombatFor(tracker);
      if (currentlyViewed?.id === combat.id) return currentlyViewed;

      const result = await tracker.patCycleCombat(event, target);
      const viewed = result?.id === combat.id ? result : viewedCombatFor(tracker);
      if (viewed?.id !== combat.id) {
        throw new Error("O Foundry não confirmou a seleção do Combat solicitado.");
      }
      return viewed;
    } finally {
      if (installed) {
        if (priorDescriptor) Object.defineProperty(tracker, "combats", priorDescriptor);
        else delete tracker.combats;
      }
    }
  }

  async function setCombatTrackerMode(_combat, mode, sourceTracker = null, event = null) {
    if (!game.user?.isGM || !["op2", "stealth", "pursuit", "native"].includes(mode)) return;

    const tracker = sourceTracker ?? ui?.combat;
    const selectedCandidate = _combat
      ?? viewedCombatFor(tracker)
      ?? tracker?._patDisplayedCombat
      ?? tracker?._patCombatForPartsRender;
    let targetCombat = isSelectableTrackerCombat(selectedCandidate) ? selectedCandidate : null;
    if (selectedCandidate && !targetCombat) {
      if (isMirrorCombat(selectedCandidate)) clearEndedActionSceneSelection(tracker, null, selectedCandidate);
      else clearEndedCombatSelection(tracker, selectedCandidate);
    }

    // Preserve the active system Scene fallback only when no Combat is currently
    // selected. An explicitly displayed native or mirrored Combat always wins.
    if (!selectedCandidate) {
      const scene = activeScene()
        ?? (mode === "stealth" ? activeStealthScene() : null)
        ?? (mode === "pursuit" ? activePursuitScene() : null);
      if (scene) {
        if (mode === "op2") await importNativeParticipantStates(scene);
        targetCombat = await syncCombatMirror();
        targetCombat ??= [...(game.combats ?? [])].find(candidate =>
          isMirrorCombat(candidate) &&
          candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
        ) ?? null;
      }
    }
    if (!targetCombat) {
      if (mode === "stealth" || mode === "pursuit") {
        ui.notifications.info("Selecione ou crie um Combat antes de ativar esse tracker.");
        return;
      }
      // With no selected/active encounter, the choice becomes the world's
      // default tracker view. This keeps the switch usable before the first Combat.
      await game.settings.set(MODULE_ID, "trackerView", mode);
      if (!tracker) return;
      tracker._patDisplayedCombat = null;
      tracker._patCombatForPartsRender = null;
      combatForPartsRender = null;
      await tracker.render({ force: true });
      return;
    }
    if (!tracker) return;

    if (mode === "native" && targetCombat) {
      // Keep the current OP2 tab buttons in the DOM long enough to let the
      // Core CombatTracker cycle method select the exact encounter. Do this
      // before changing the Combat presentation flag or rendering native parts.
      if (targetCombat.scene && targetCombat.scene.id !== canvas?.scene?.id) {
        await targetCombat.scene.view();
      }
      tracker._patDisplayedCombat = targetCombat;
      tracker._patCombatForPartsRender = targetCombat;
      await tracker.render({ force: true });

      const currentlyViewed = viewedCombatFor(tracker);
      if (currentlyViewed?.id !== targetCombat.id) {
        const op2Tab = [...(tracker.element?.querySelectorAll(".pat-combat-tab[data-combat-id]") ?? [])]
          .find(button => button.dataset.combatId === targetCombat.id);
        if (!op2Tab || typeof tracker.patCycleCombat !== "function") {
          throw new Error("A aba OP2 do Combat selecionado não foi encontrada para retornar ao tracker padrão.");
        }

        const bounds = op2Tab.getBoundingClientRect();
        const cycleEvent = new PointerEvent("pointerdown", {
          bubbles: false,
          cancelable: true,
          button: 0,
          buttons: 1,
          clientX: bounds.x + Math.min(4, bounds.width / 2),
          clientY: bounds.y + Math.min(4, bounds.height / 2)
        });
        await selectCombatThroughNativeCycle(tracker, cycleEvent, op2Tab, targetCombat);
      }

      if (!isMirrorCombat(targetCombat)) {
        await restorePhaseClockCombatants(targetCombat);
        await restorePursuitInitiatives(targetCombat);
      }
      await targetCombat.setFlag(MODULE_ID, "trackerPresentation", "native");
      tracker._patDisplayedCombat = targetCombat;
      tracker._patCombatForPartsRender = targetCombat;
      await tracker.render({ force: true });
      refreshStealthTokenOverlays();
      refreshFoundryNativeTurnMarkers(targetCombat);
      return;
    }

    if (trackerPresentationForCombat(targetCombat) === "pursuit" &&
        mode !== "pursuit" && !isMirrorCombat(targetCombat)) {
      await restorePursuitInitiatives(targetCombat);
    }
    if (mode === "op2" && !isMirrorCombat(targetCombat)) {
      await markAsImprovisedCombat(targetCombat);
    } else if (mode === "stealth" && !isMirrorCombat(targetCombat)) {
      await markAsStealthCombat(targetCombat);
    } else if (mode === "pursuit" && !isMirrorCombat(targetCombat)) {
      await markAsPursuitCombat(targetCombat);
    } else {
      await targetCombat.setFlag(MODULE_ID, "trackerPresentation", mode);
    }

    tracker._patDisplayedCombat = targetCombat;
    tracker._patCombatForPartsRender = tracker._patDisplayedCombat;
    await tracker.render({ force: true });
    refreshStealthTokenOverlays();
    if (targetCombat) refreshActivePhaseTurnMarkers(targetCombat);
  }

  function trackerModeMenuOptions(tracker, selectedCombat) {
    const selectMode = mode => () => setCombatTrackerMode(selectedCombat, mode, tracker);
    return [
      { name: "Nativo", label: "Nativo", icon: "fa-solid fa-list", group: "paranormal-action-tracker", onClick: selectMode("native") },
      { name: "Combate", label: "Combate", icon: "fa-solid fa-crosshairs", group: "paranormal-action-tracker", onClick: selectMode("op2") },
      { name: "Perseguição", label: "Perseguição", icon: "fa-solid fa-person-running", group: "paranormal-action-tracker", onClick: selectMode("pursuit") },
      { name: "Furtividade", label: "Furtividade", icon: "fa-solid fa-eye-slash", group: "paranormal-action-tracker", onClick: selectMode("stealth") }
    ];
  }

  function removeTrackerModeMenuDismissListeners(tracker) {
    for (const [property, type] of [
      ["_patTrackerModeMenuOutsideHandler", "pointerdown"],
      ["_patTrackerModeMenuClickHandler", "click"],
      ["_patTrackerModeMenuEscapeHandler", "keydown"]
    ]) {
      const handler = tracker?.[property];
      if (!handler) continue;
      document.removeEventListener(type, handler, true);
      tracker[property] = null;
    }
  }

  async function closeTrackerModeMenu(tracker) {
    const menu = tracker?._patTrackerModeMenu;
    tracker._patTrackerModeMenu = null;
    removeTrackerModeMenuDismissListeners(tracker);
    if (!menu) return;
    const element = menu.element;
    try {
      const closing = menu.close?.({ animate: false });
      closing?.catch?.(error => console.warn(MODULE_ID + " | falha ao fechar o seletor de tracker.", error));
    } catch (error) {
      console.warn(MODULE_ID + " | falha ao fechar o seletor de tracker.", error);
    }
    element?.remove();
  }

  function installTrackerModeMenuDismissListeners(tracker, trigger, menu) {
    removeTrackerModeMenuDismissListeners(tracker);
    const isInside = target => Boolean(
      target instanceof Node && (menu.element?.contains(target) || trigger?.contains(target))
    );
    const dismissOutside = event => {
      if (isInside(event.target)) return;
      void closeTrackerModeMenu(tracker);
    };
    tracker._patTrackerModeMenuOutsideHandler = dismissOutside;
    tracker._patTrackerModeMenuClickHandler = dismissOutside;
    tracker._patTrackerModeMenuEscapeHandler = event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      void closeTrackerModeMenu(tracker);
    };
    document.addEventListener("pointerdown", tracker._patTrackerModeMenuOutsideHandler, true);
    document.addEventListener("click", tracker._patTrackerModeMenuClickHandler, true);
    document.addEventListener("keydown", tracker._patTrackerModeMenuEscapeHandler, true);
  }

  async function openTrackerModeMenu(tracker, trigger, event = null) {
    if (!game.user?.isGM || !tracker || !trigger) return;
    if (tracker._patTrackerModeMenu) {
      await closeTrackerModeMenu(tracker);
      return;
    }
    const candidate = viewedCombatFor(tracker)
      ?? tracker._patDisplayedCombat
      ?? tracker._patCombatForPartsRender;
    const selectedCombat = isSelectableTrackerCombat(candidate) ? candidate : null;
    const ContextMenu = foundry.applications?.ux?.ContextMenu;
    if (!ContextMenu) {
      console.error(MODULE_ID + " | ContextMenu nativo do Foundry indisponível.");
      return;
    }
    try {
      const menu = createStyledContextMenu(
        ContextMenu,
        "pat-tracker-mode-menu",
        document.body,
        ".pat-tracker-switch-trigger",
        trackerModeMenuOptions(tracker, selectedCombat),
        {
          fixed: true,
          relative: "target",
          closeOnSelect: true,
          onClose: () => {
            if (tracker._patTrackerModeMenu === menu) tracker._patTrackerModeMenu = null;
            removeTrackerModeMenuDismissListeners(tracker);
          }
        }
      );
      tracker._patTrackerModeMenu = menu;
      await menu.render(trigger);
      installTrackerModeMenuDismissListeners(tracker, trigger, menu);
    } catch (error) {
      console.error(MODULE_ID + " | não foi possível abrir o seletor de tracker.", error);
      await closeTrackerModeMenu(tracker);
    }
  }

  const op2Parts = {
    header: {
      template: "modules/" + MODULE_ID + "/templates/header.hbs",
      classes: ["pat-op2-header-part"]
    },
    tracker: {
      template: "modules/" + MODULE_ID + "/templates/tracker.hbs",
      classes: ["pat-op2-round-part"],
      // The PART root itself is the scroll container, as in v0.3.13.
      scrollable: [""]
    },
    footer: {
      template: "modules/" + MODULE_ID + "/templates/footer.hbs",
      classes: ["pat-op2-footer-part"]
    }
  };

  function combatForCurrentParts() {
    return combatForPartsRender ?? viewedCombatFor(ui?.combat);
  }

  class ParanormalActionCombatTracker extends NativeTracker {
    static get PARTS() {
      return isOP2TrackerView() ? op2Parts : NativeTracker.PARTS;
    }

    render(options, legacyOptions) {
      combatForPartsRender =
        this._patCombatForPartsRender ?? this._patDisplayedCombat ?? viewedCombatFor(this);
      this._patCombatForPartsRender = null;
      return super.render(options, legacyOptions);
    }

    async _prepareContext(options) {
      if (!isOP2TrackerView()) return super._prepareContext(options);

      // A conventional Combat explicitly selected in Foundry takes priority
      // over an unrelated active Action Scene. This is what makes improvised
      // Combats independent encounters rather than borrowed Scene data.
      const selectedCandidate = viewedCombatFor(this)
        ?? this._patDisplayedCombat
        ?? this._patCombatForPartsRender;
      const staleSelection = selectedCandidate && !isSelectableTrackerCombat(selectedCandidate);
      if (staleSelection) {
        if (isMirrorCombat(selectedCandidate)) clearEndedActionSceneSelection(this, null, selectedCandidate);
        else clearEndedCombatSelection(this, selectedCandidate);
      }
      // Ended Combat documents can remain in the world collection. Resolve the
      // next valid encounter instead of rendering an empty round/phase panel.
      const viewed = staleSelection ? viewedCombatFor(this) : selectedCandidate;
      const selectedNativeCombat = viewed && !isMirrorCombat(viewed) ? viewed : null;
      const selectedMirrorCombat = viewed && isMirrorCombat(viewed) ? viewed : null;
      const scene = selectedNativeCombat
        ? null
        : actionSceneForCombat(selectedMirrorCombat, true)
          ?? activeScene()
          ?? activeStealthScene()
          ?? activePursuitScene();
      const nativeCombat = selectedNativeCombat
        ?? (!scene ? nativeCombatForTracker(this) : null);
      const mirror = !nativeCombat
        ? selectedMirrorCombat ?? (scene
            ? [...(game.combats ?? [])].find(entry =>
                isMirrorCombat(entry) &&
                entry.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
              ) ?? null
            : null)
        : null;

      let context;
      if (nativeCombat) {
        const presentation = trackerPresentationForCombat(nativeCombat);
        context = presentation === "stealth"
          ? prepareNativeStealthContext(nativeCombat)
          : presentation === "pursuit"
            ? prepareNativePursuitContext(nativeCombat)
            : prepareNativeCombatContext(nativeCombat);
        this._patDisplayedCombat = nativeCombat;
        context.combatTabs = combatsForTracker(this).map((entry, index) => ({
          id: entry.id,
          label: String(index + 1),
          isViewed: entry.id === nativeCombat.id,
          title: (isMirrorCombat(entry) ? "OP2 · " : "Foundry · ") + (entry.name ?? ("Combate " + (index + 1))),
          mode: trackerPresentationForCombat(entry),
          presentation: trackerPresentationForCombat(entry),
          isOP2: ["op2", "stealth", "pursuit"].includes(trackerPresentationForCombat(entry))
        }));
      } else if (scene) {
        context = scene.system?.tipo === "furtividade"
          ? prepareStealthActionSceneContext(scene, mirror)
          : scene.system?.tipo === "perseguicao"
            ? prepareActionScenePursuitContext(scene, mirror)
            : prepareContext(scene, mirror);
        this._patDisplayedCombat = mirror;
        context.combatTabs = combatsForTracker(this).map((entry, index) => ({
          id: entry.id,
          label: String(index + 1),
          isViewed: entry.id === mirror?.id,
          title: (isMirrorCombat(entry) ? "OP2 · " : "Foundry · ") + (entry.name ?? ("Combate " + (index + 1))),
          mode: trackerPresentationForCombat(entry),
          presentation: trackerPresentationForCombat(entry),
          isOP2: ["op2", "stealth", "pursuit"].includes(trackerPresentationForCombat(entry))
        }));
      } else {
        context = prepareContext(null, null);
        this._patDisplayedCombat = null;
        context.combatTabs = combatsForTracker(this).map((entry, index) => ({
          id: entry.id,
          label: String(index + 1),
          isViewed: false,
          title: (isMirrorCombat(entry) ? "OP2 · " : "Foundry · ") + (entry.name ?? ("Combate " + (index + 1))),
          presentation: trackerPresentationForCombat(entry),
          isOP2: trackerPresentationForCombat(entry) === "op2"
        }));
      }
      await applyActorFolderImagesToContext(context, {
        combat: nativeCombat,
        scene: nativeCombat ? null : scene
      });
      context.playerTurnButtons = playerTurnFooterButtons(
        context,
        nativeCombat ? null : scene,
        nativeCombat
      );
      return context;
    }

    async _getCombatantThumbnail(combatant) {
      if (useActorFolderImages()) {
        const actorImage = await actorFolderImageForCombatant(combatant);
        if (actorImage) return actorImage;
      }
      return super._getCombatantThumbnail(combatant);
    }

    async _onCombatCycle(event, target) {
      const combat = await super._onCombatCycle(event, target);
      this._patDisplayedCombat = combat ?? viewedCombatFor(this);
      return combat;
    }

    // Public module adapters keep Foundry's protected handlers inside the
    // CombatTracker subclass, as required by Foundry's extension contract.
    patCycleCombat(event, target) {
      return this._onCombatCycle(event, target);
    }

    patPingCombatant(combatant) {
      return this._onPingCombatant?.(combatant);
    }

    patPanToCombatant(combatant) {
      return this._onPanToCombatant?.(combatant);
    }

    patToggleHidden(combatant) {
      return this._onToggleHidden(combatant);
    }

    patToggleDefeatedStatus(combatant) {
      return this._onToggleDefeatedStatus(combatant);
    }

    async _onToggleHidden(combatant) {
      const nextHidden = !Boolean(combatant?.hidden);
      await super._onToggleHidden(combatant);

      // The native tracker normally hides only the Combatant entry. OP2 also
      // hides the actual TokenDocument so players cannot still see the token
      // on the canvas, regardless of which tracker button was clicked.
      const tokenDocument = combatant?.token;
      if (tokenDocument && Boolean(tokenDocument.hidden) !== nextHidden) {
        await tokenDocument.update({ hidden: nextHidden });
      }
      if (combatant && Boolean(combatant.hidden) !== nextHidden) {
        await combatant.update({ hidden: nextHidden });
      }
      await persistActionSceneStateFromCombatant(combatant, "hidden", nextHidden);
    }

    async _onToggleDefeatedStatus(combatant) {
      await super._onToggleDefeatedStatus(combatant);

      // Preserve the Foundry handler's Combatant update and ensure the
      // configured dead status remains as the visible skull token overlay.
      const actor = combatant?.actor;
      const defeated = Boolean(combatant?.defeated);
      if (actor && actorHasDefeatedStatus(actor) !== defeated) {
        await actor.toggleStatusEffect(defeatedStatusId(), {
          active: defeated,
          overlay: true
        });
      }
      await persistActionSceneStateFromCombatant(combatant, "defeated", defeated);
    }

    async _preparePartContext(partId, context, options) {
      if (isOP2TrackerView()) return context;
      return super._preparePartContext(partId, context, options);
    }

    async _onFirstRender(context, options) {
      await super._onFirstRender(context, options);
      if (this._patCombatantContextMenu) return;

      const ContextMenu = foundry.applications?.ux?.ContextMenu;
      if (!ContextMenu) {
        console.error(MODULE_ID + " | ContextMenu nativo do Foundry indisponível.");
        return;
      }

      // Keep the module hook while using a fixed, cursor-anchored menu. This
      // prevents the sidebar's narrow/scrolling container from clipping it.
      const menuItems = this._getPATCombatantContextOptions();
      const menu = createStyledContextMenu(
        ContextMenu,
        "pat-combatant-context-menu",
        this.element,
        ".pat-combatant",
        menuItems,
        {
          eventName: "contextmenu",
          fixed: true,
          relative: "cursor",
          closeOnSelect: true,
        }
      );
      const renderMenu = menu.render.bind(menu);
      menu.render = async (target, renderOptions = {}) => {
        closeParticipantContextMenu(this);
        await renderMenu(target, renderOptions);
        installParticipantContextMenuDismissListeners(this, menu);
      };
      this._patCombatantContextMenu = menu;
    }

    _getCombatContextOptions() {
      let entries = super._getCombatContextOptions?.() ?? [];
      const currentCombat = () => viewedCombatFor(this)
        ?? this._patDisplayedCombat
        ?? this._patCombatForPartsRender
        ?? nativeCombatForTracker(this);
      const viewed = currentCombat();
      const viewingIndependentCombat = Boolean(viewed && !isMirrorCombat(viewed));
      const viewedPresentation = viewed ? trackerPresentationForCombat(viewed) : "native";
      const usesParanormalTracker = ["op2", "stealth", "pursuit"].includes(viewedPresentation);

      if (usesParanormalTracker) {
        const normalize = value => String(value ?? "")
          .replace(/<[^>]*>/g, "")
          .trim()
          .toLocaleLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9]/g, "");
        const valuesFor = entry => [
          entry?.label, entry?.name, entry?.id, entry?.action, entry?.key
        ].map(normalize);
        const isResetAction = entry => valuesFor(entry).some(label =>
          label.endsWith("reset") ||
          label.endsWith("resetinitiative") ||
          label.endsWith("resetcombatinitiative")
        );
        const isEditNameAction = entry => valuesFor(entry).some(label =>
          label.includes("editname") || label.endsWith("editcombat")
        );

        const editNameEntry = entries.find(isEditNameAction);
        if (editNameEntry) {
          editNameEntry.label = "Edit Name";
          editNameEntry.onClick = () => editTrackerCombatName(currentCombat());
        } else {
          entries.push({
            label: "Edit Name",
            icon: "fa-solid fa-pen",
            group: "paranormal-action-tracker",
            visible: () => Boolean(game.user?.isGM && currentCombat()),
            onClick: () => editTrackerCombatName(currentCombat())
          });
        }

        // Reuse one tracker-specific Reset Initiative action in all custom
        // presentations. Core may name its entry COMBAT.Reset rather than
        // COMBAT.ResetInitiative, so match both the localized label and key.
        entries = entries.filter(entry => !isResetAction(entry));
        entries.push({
          label: "Reset Initiative",
          icon: "fa-solid fa-rotate",
          group: "paranormal-action-tracker",
          visible: () => {
            const selected = currentCombat();
            return Boolean(
              game.user?.isGM &&
              selected?.id === viewed?.id &&
              ["op2", "stealth", "pursuit"].includes(trackerPresentationForCombat(selected))
            );
          },
          onClick: async () => {
            const selected = currentCombat();
            if (selected?.id !== viewed?.id) return;
            await clearParanormalCombat(selected);
          }
        });
      }

      const scene = viewingIndependentCombat
        ? null
        : isMirrorCombat(viewed)
          ? actionSceneForCombat(viewed)
          : activeScene();
      const endLinkedScene = Boolean(scene && !viewingIndependentCombat && isMirrorCombat(viewed));

      if (endLinkedScene) {
        const isEndCombatAction = entry => {
          const values = [entry?.label, entry?.name, entry?.id, entry?.action, entry?.key];
          return values.some(value => {
            const label = String(value ?? "")
              .replace(/<[^>]*>/g, "")
              .trim()
              .toLocaleLowerCase()
              .normalize("NFD")
              .replace(/[\u0300-\u036f]/g, "")
              .replace(/[^a-z0-9]/g, "");
            return label.endsWith("end") || label.endsWith("endcombat");
          });
        };
        entries = entries.filter(entry => !isEndCombatAction(entry));
        entries.push({
          label: "End Combat",
          icon: "fa-solid fa-skull",
          group: "paranormal-action-tracker",
          visible: () => Boolean(game.user?.isGM && actionSceneForCombat(viewed)?.uuid === scene.uuid),
          onClick: async () => endSelectedEncounter(this, viewed, scene)
        });
      }

      entries.push({
        label: "Abrir ficha de Cena",
        icon: "fa-solid fa-file-lines",
        group: "paranormal-action-tracker",
        // Context menu entries are prepared on first render and reused.
        // Resolve the displayed Combat at menu-open/click time, not at boot.
        visible: () => Boolean(game.user?.isGM && (currentCombat() || activeScene())),
        onClick: () => openActionSceneForCombat(currentCombat())
      });

      return entries;
    }
    _getEntryContextOptions() {
      const entries = super._getEntryContextOptions?.() ?? [];
      const tracker = this;
      const selectedCombatForRow = () =>
        viewedCombatFor(tracker) ??
        tracker._patDisplayedCombat ??
        tracker._patCombatForPartsRender ??
        nativeCombatForTracker(tracker);
      const currentScene = () => {
        const viewed = selectedCombatForRow();
        if (viewed) return isMirrorCombat(viewed) ? actionSceneForCombat(viewed, true) : null;
        return game.actors?.find(actor =>
          actor?.type === "cena-acao" &&
          actor.system?.ativa &&
          hasActionSceneLifecycle(actor.system?.tipo)
        ) ?? null;
      };
      const currentUuid = target =>
        participantUuid(target) ??
        contextCombatantForRow(target)?.getFlag?.(MODULE_ID, "participantUuid") ??
        null;
      const isActionSceneRow = target => contextRow(target)?.dataset.patSource !== "native-combat";
      const isNativeCombatRow = target => contextRow(target)?.dataset.patSource === "native-combat";
      const nativeCombatForRow = () => {
        const displayed = selectedCombatForRow();
        return displayed && !isMirrorCombat(displayed) ? displayed : nativeCombatForTracker(tracker);
      };
      const nativeCombatantId = target => contextRow(target)?.dataset.combatantId ?? null;
      const isGM = () => Boolean(game.user?.isGM);
      const contextElement = target => {
        if (target instanceof HTMLElement) return target;
        if (target?.[0] instanceof HTMLElement) return target[0];
        return null;
      };
      const contextRowElement = target =>
        contextRow(target) ?? contextElement(target)?.closest(".combatant") ?? null;
      const contextCombatantId = target =>
        contextRowElement(target)?.dataset?.combatantId ??
        contextElement(target)?.dataset?.combatantId ??
        null;
      const contextCombatantForRow = target => {
        const combat = selectedCombatForRow();
        const id = contextCombatantId(target);
        if (!combat || !id) return null;
        return combat.combatants?.get?.(id) ??
          [...(combat.combatants ?? [])].find(combatant => combatant.id === id) ??
          null;
      };
      const actorForContextRow = target => {
        const scene = currentScene();
        const combatant = contextCombatantForRow(target);
        const uuid = currentUuid(target);
        return (uuid && scene ? resolveActor(uuid, scene) : null) ??
          actorForDocument(combatant?.token ?? combatant?.actor) ??
          combatant?.actor ??
          null;
      };
      const trackerModeForRow = target => {
        const scene = currentScene();
        if (["combate", "perseguicao", "furtividade"].includes(scene?.system?.tipo)) {
          return scene.system.tipo;
        }
        const combat = selectedCombatForRow();
        const presentation = combat ? trackerPresentationForCombat(combat) : trackerViewMode();
        if (presentation === "op2") return "combate";
        if (presentation === "stealth") return "furtividade";
        if (presentation === "pursuit") return "perseguicao";
        return null;
      };
      const clearPursuitProgress = async (actor, combat) => {
        if (!actor?.system?.estado?.perseguicao) return;
        await actor.update({
          "system.estado.perseguicao.avanco": 0,
          "system.estado.perseguicao.folego": initialPursuitBreath(actor)
        });
        const combatant = [...(combat?.combatants ?? [])].find(entry =>
          (actorForDocument(entry.token ?? entry.actor) ?? entry.actor)?.uuid === actor.uuid
        );
        if (combatant) {
          await clearPursuitCombatantInitiative(combat, combatant);
          const acted = pursuitActedState(combat);
          acted.delete(combatant.id);
          await combat.setFlag(MODULE_ID, "pursuitActed", {
            round: Math.max(0, Number(combat.round) || 0),
            ids: [...acted]
          });
        }
        scheduleTrackerRender(0);
        ui.notifications.info("Avanço, fôlego e iniciativa de " + actor.name + " foram restaurados.");
      };
      const moveCombatantToGeneral = async target => {
        const scene = currentScene();
        const uuid = currentUuid(target);
        if (scene?.system?.tipo === "combate" && uuid) {
          if (!(scene.system.participantes ?? []).includes(uuid)) return;
          const layout = phaseLayout(scene);
          for (const phase of PHASES) {
            layout.phases[phase.key] = layout.phases[phase.key].filter(id => id !== uuid);
          }
          layout.phases.geral.push(uuid);

          // Clear reopens the participant's action without advancing the phase.
          // Remove the acted record directly instead of using toggleActed(),
          // whose completion check may advance the encounter.
          await scene.update({
            "system.agiram": (scene.system.agiram ?? []).filter(entry => entry.ator !== uuid)
          });
          await scene.setFlag(MODULE_ID, "phaseLayout", {
            round: Number(scene.system.rodada) || 0,
            phases: layout.phases
          });

          const mirror = [...(game.combats ?? [])].find(candidate =>
            isMirrorCombat(candidate) &&
            candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
          );
          refreshActivePhaseTurnMarkers(mirror);
          scheduleTrackerRender(0);
          return;
        }

        const combat = nativeCombatForRow();
        const combatantId = contextCombatantId(target) ?? nativeCombatantId(target);
        if (!combat || isMirrorCombat(combat) || !combatantId) return;
        const layout = nativeCombatPhaseLayout(combat);
        if (!layout.combatants.some(combatant => combatant.id === combatantId)) return;

        for (const phase of PHASES) {
          layout.phases[phase.key] = layout.phases[phase.key].filter(id => id !== combatantId);
        }
        layout.phases.geral.push(combatantId);

        const round = layout.round;
        const stored = combat.getFlag(MODULE_ID, "improvisedActed") ?? {};
        const acted = new Set(
          stored.round === round && Array.isArray(stored.ids) ? stored.ids : []
        );
        const phases = stored.round === round && stored.phases && typeof stored.phases === "object"
          ? { ...stored.phases }
          : {};
        acted.delete(combatantId);
        delete phases[combatantId];

        // Persist both changes without running phase/round auto-advance.
        await combat.setFlag(MODULE_ID, "improvisedPhaseLayout", {
          round,
          phases: layout.phases
        });
        await combat.setFlag(MODULE_ID, "improvisedActed", {
          round,
          ids: [...acted],
          phases
        });
        refreshActivePhaseTurnMarkers(combat);
        scheduleTrackerRender(0);
      };
      const moveTo = (target, phaseKey) => {
        const row = contextRow(target);
        const uuid = currentUuid(target);
        const scene = currentScene();
        if (!row || !uuid || !scene || !PHASE_LABELS[phaseKey]) return;
        const sourcePhase = row.closest("[data-pat-phase]")?.dataset.patPhase;
        if (!PHASE_LABELS[sourcePhase]) return;
        const destination = phaseLayout(scene).phases[phaseKey];
        void saveMove(scene, { uuid, sourcePhase, copy: false }, phaseKey, destination.length);
      };
      const moveStealthTo = (target, phaseKey) => {
        if (!isGM() || !STEALTH_PHASE_LABELS[phaseKey]) return;
        const uuid = currentUuid(target);
        const scene = currentScene();
        if (scene?.system?.tipo === "furtividade" && uuid) {
          const destination = stealthSceneLayout(scene).phases[phaseKey];
          return saveStealthSceneMove(scene, uuid, phaseKey, destination.length);
        }
        const combat = nativeCombatForRow();
        const combatantId = contextCombatantId(target) ?? nativeCombatantId(target);
        if (!combat || trackerPresentationForCombat(combat) !== "stealth" || !combatantId) return;
        const destination = stealthNativeLayout(combat).phases[phaseKey];
        return saveStealthNativeMove(combat, combatantId, phaseKey, destination.length);
      };

      const contextActionVisible = (action, target) => {
        const mode = trackerModeForRow(target);
        if (!mode) return false;
        const actor = actorForContextRow(target);
        if (action === "reroll") {
          return mode === "furtividade" &&
            ["personagem", "npc"].includes(actor?.type) &&
            Boolean(isGM() || actor.isOwner);
        }
        if (mode === "combate") {
          return Boolean(isGM() && (currentUuid(target) || contextCombatantId(target) || nativeCombatantId(target)));
        }
        if (mode === "perseguicao") {
          return Boolean(actor?.system?.estado?.perseguicao && (isGM() || actor.isOwner));
        }
        return mode === "furtividade" &&
          ["personagem", "npc"].includes(actor?.type) &&
          Boolean(isGM() || actor.isOwner);
      };
      const runContextAction = async (action, event, target) => {
        const mode = trackerModeForRow(target);
        if (!mode) return;
        const actor = actorForContextRow(target);
        if (action === "reroll") {
          if (mode !== "furtividade" ||
              !["personagem", "npc"].includes(actor?.type) ||
              (!isGM() && !actor.isOwner)) return;
          return rollStealthHideout(actor);
        }

        if (mode === "combate") {
          if (!isGM()) return;
          return moveCombatantToGeneral(target);
        }
        if (mode === "perseguicao") {
          if (!actor?.system?.estado?.perseguicao || (!isGM() && !actor.isOwner)) return;
          return clearPursuitProgress(actor, selectedCombatForRow());
        }
        if (mode === "furtividade") {
          if (!["personagem", "npc"].includes(actor?.type) ||
              (!isGM() && !actor.isOwner)) return;
          await updateStealthActor(actor, {
            "system.estado.furtividade.esconderijo": [],
            "system.estado.furtividade.testou": false
          });
          ui.notifications.info("Dados de esconderijo de " + actor.name + " removidos.");
        }
      };
      const nativeEntries = [
        {
          label: "Limpar (Paranormal Tracker)",
          icon: "fa-solid fa-eraser",
          group: "paranormal-action-tracker",
          classes: "pat-context-action-clear",
          visible: target => contextActionVisible("clear", target),
          onClick: (event, target) => runContextAction("clear", event, target)
        },
        {
          label: "Refazer teste de Furtividade",
          icon: "fa-solid fa-dice",
          group: "paranormal-action-tracker",
          classes: "pat-context-action-reroll",
          visible: target => contextActionVisible("reroll", target),
          onClick: (event, target) => runContextAction("reroll", event, target)
        }
      ];
      return [
        ...nativeEntries,
        {
          label: "Marcar / desmarcar como já agiu",
          icon: "fa-solid fa-check",
          group: "pat-improvised",
          visible: target => isNativeCombatRow(target) && isGM() && Boolean(nativeCombatantId(target)),
          onClick: (_event, target) => toggleNativeCombatActed(
            nativeCombatForRow(),
            nativeCombatantId(target)
          )
        },
        ...PHASES.map(phase => ({
          label: "Mover para " + phase.label,
          icon: "fa-solid fa-arrows-up-down",
          group: "pat-improvised",
          visible: target => trackerModeForRow(target) === "combate" &&
            isNativeCombatRow(target) && isGM() &&
            Boolean(nativeCombatantId(target)) &&
            contextRow(target)?.closest("[data-pat-phase]")?.dataset.patPhase !== phase.key,
          onClick: async (_event, target) => {
            const row = contextRow(target);
            const combat = nativeCombatForRow();
            const id = nativeCombatantId(target);
            if (!row || !combat || !id) return;
            await saveNativeCombatMove(combat, id, phase.key, nativeCombatPhaseLayout(combat).phases[phase.key].length);
          }
        })),
        {
          label: "Abrir ficha",
          icon: "fa-solid fa-address-card",
          group: "op2-actions",
          visible: target => isActionSceneRow(target) && Boolean(currentUuid(target) && resolveActor(currentUuid(target), currentScene())?.sheet),
          onClick: (_event, target) => resolveActor(currentUuid(target), currentScene())?.sheet?.render(true)
        },
        {
          label: "Marcar / desmarcar como já agiu",
          icon: "fa-solid fa-check",
          group: "op2-actions",
          visible: target => isActionSceneRow(target) && isGM() && Boolean(currentUuid(target)) && isOP2TrackerView(),
          onClick: (_event, target) => {
            const scene = currentScene();
            const uuid = currentUuid(target);
            if (scene && uuid) return toggleActed(scene, uuid);
          }
        },
        {
          label: "Ocultar / mostrar para os jogadores",
          icon: "fa-solid fa-eye-slash",
          group: "op2-actions",
          visible: target => isActionSceneRow(target) && isGM() && Boolean(currentUuid(target)) && isOP2TrackerView(),
          onClick: async (_event, target) => {
            const scene = currentScene();
            const uuid = currentUuid(target);
            if (scene && uuid) return toggleParticipantState(tracker, scene, uuid, "hidden");
          }
        },
        {
          label: "Marcar / desmarcar como derrotado",
          icon: "fa-solid fa-skull",
          group: "op2-actions",
          visible: target => isActionSceneRow(target) && isGM() && Boolean(currentUuid(target)) && isOP2TrackerView(),
          onClick: async (_event, target) => {
            const scene = currentScene();
            const uuid = currentUuid(target);
            if (scene && uuid) return toggleParticipantState(tracker, scene, uuid, "defeated");
          }
        },
        {
          label: "Mover para Geral",
          icon: "fa-solid fa-list",
          group: "op2-phases",
          visible: target => trackerModeForRow(target) === "combate" && isActionSceneRow(target) &&
            isGM() && Boolean(currentUuid(target)) &&
            contextRow(target)?.closest("[data-pat-phase]")?.dataset.patPhase !== "geral",
          onClick: (_event, target) => moveTo(target, "geral")
        },
        {
          label: "Mover para Ataques à Distância",
          icon: "fa-solid fa-crosshairs",
          group: "op2-phases",
          visible: target => trackerModeForRow(target) === "combate" && isActionSceneRow(target) &&
            isGM() && Boolean(currentUuid(target)) &&
            contextRow(target)?.closest("[data-pat-phase]")?.dataset.patPhase !== "distancia",
          onClick: (_event, target) => moveTo(target, "distancia")
        },
        {
          label: "Mover para Corpo a Corpo",
          icon: "fa-solid fa-hand-fist",
          group: "op2-phases",
          visible: target => trackerModeForRow(target) === "combate" && isActionSceneRow(target) &&
            isGM() && Boolean(currentUuid(target)) &&
            contextRow(target)?.closest("[data-pat-phase]")?.dataset.patPhase !== "corpo",
          onClick: (_event, target) => moveTo(target, "corpo")
        },
        ...STEALTH_PHASES.map(phase => ({
          label: "Mover para " + phase.label,
          icon: phase.key === "aliados" ? "fa-solid fa-user-group" : "fa-solid fa-user-ninja",
          group: "pat-stealth-phases",
          visible: target => trackerModeForRow(target) === "furtividade" && isGM() &&
            Boolean(currentUuid(target) || contextCombatantId(target)) &&
            contextRow(target)?.closest("[data-pat-phase]")?.dataset.patPhase !== phase.key,
          onClick: (_event, target) => moveStealthTo(target, phase.key)
        })),
        {
          label: "Remover da Cena de Ação",
          icon: "fa-solid fa-user-minus",
          group: "op2-danger",
          visible: target => isActionSceneRow(target) && isGM() && Boolean(currentUuid(target)) && isOP2TrackerView(),
          onClick: async (_event, target) => {
            const scene = currentScene();
            const uuid = currentUuid(target);
            if (!scene || !uuid) return;
            const actor = resolveActor(uuid, scene);
            const content = "<p>Remover <strong>" +
              foundry.utils.escapeHTML(actor?.name ?? "este participante") +
              "</strong> da Cena de Ação?</p>";
            const confirmed = await foundry.applications.api.DialogV2.confirm({
              window: { title: "Remover participante" },
              content,
              rejectClose: false,
              modal: true
            });
            if (confirmed) await removeParticipantFromScene(scene, uuid);
          }
        }
      ];
    }

    _getPATCombatantContextOptions() {
      const entries = this._getEntryContextOptions();
      Hooks.callAll("getPATCombatantContextOptions", this.element, entries);

      // The Paranormal tracker has its own Clear/Re-roll semantics. Remove
      // Foundry's initiative commands after all menu hooks have contributed,
      // so neither the core entries nor another hook can reintroduce duplicates.
      const normalize = value => String(value ?? "")
        .replace(/<[^>]*>/g, "")
        .trim()
        .toLocaleLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-z0-9]/g, "");
      const isNativeInitiativeAction = entry => {
        if (["pat-context-action-clear", "pat-context-action-reroll"].includes(entry?.classes)) return false;
        const labels = [entry?.label, entry?.name, entry?.id, entry?.action, entry?.key];
        return labels.some(value => {
          const label = normalize(value);
          return label.endsWith("clearinitiative") ||
            label.endsWith("limpariniciativa") ||
            label.endsWith("rerollinitiative") ||
            label.endsWith("rolarnovamenteainiciativa");
        });
      };
      return entries.filter(entry => !isNativeInitiativeAction(entry));
    }

    _syncNativeTrackerSwitch() {
      const root = this.element;
      const existing = root?.querySelector(".pat-native-tracker-switch");
      if (!root) return;
      if (!game.user?.isGM) {
        existing?.remove();
        return;
      }

      const settingsButton = root.querySelector('[data-action="trackerSettings"]');
      if (!settingsButton?.parentElement) {
        existing?.remove();
        return;
      }

      const host = settingsButton.parentElement;
      let wrapper = existing;
      if (!wrapper) {
        wrapper = document.createElement("span");
        wrapper.className = "pat-native-tracker-switch";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "pat-switch-button pat-tracker-switch-trigger";
        button.title = "Trocar de tracker";
        button.setAttribute("aria-label", "Trocar de tracker");
        button.innerHTML = '<i class="fa-solid fa-arrow-right-arrow-left"></i>';
        button.addEventListener("click", event => {
          event.preventDefault();
          event.stopPropagation();
          void openTrackerModeMenu(this, button, event);
        });
        wrapper.append(button);
      }

      // Insert directly beside the real native Settings gear. The native
      // CombatTracker header control menu is a separate UI surface.
      if (wrapper.parentElement !== host || wrapper.nextElementSibling !== settingsButton) {
        host.insertBefore(wrapper, settingsButton);
      }
    }

    async _onRender(context, options) {
      const isOP2Layout = Boolean(
        context &&
        Object.prototype.hasOwnProperty.call(context, "hasScene") &&
        Object.prototype.hasOwnProperty.call(context, "combatTabs")
      );
      // The custom OP2 templates do not provide the native CombatTracker
      // context/parts expected by super._onRender. Run the parent renderer only
      // when the native Foundry parts are actually being rendered.
      if (!isOP2Layout) await super._onRender(context, options);
      if (this._patCombatHeaderMenu) void closeCombatHeaderMenu(this);
      if (this._patTrackerModeMenu) void closeTrackerModeMenu(this);
      if (this._patCombatantContextMenu?.element?.isConnected) closeParticipantContextMenu(this);
      this._syncOP2TabLayout();

      const combat = viewedCombatFor(this);
      if (isOP2Layout) {
        const markerCombat = this._patDisplayedCombat
          ?? (activeScene() ? (isMirrorCombat(combat) ? combat : null) : combat);
        if (markerCombat?.id && this._patSkipPursuitMarkerRefreshForCombatId === markerCombat.id) {
          this._patSkipPursuitMarkerRefreshForCombatId = null;
        } else {
          refreshActivePhaseTurnMarkers(markerCombat);
        }
        this.element?.querySelectorAll(".pat-native-mode-switch, .pat-native-tracker-switch").forEach(el => el.remove());
        if (this._patCombatantContextMenu) {
          this._patCombatantContextMenu.menuItems = this._getPATCombatantContextOptions();
        }
        this._bindPATEvents();
        refreshEffectOverflow(this.element);
      } else {
        refreshFoundryNativeTurnMarkers(combat ?? this._patDisplayedCombat);
        this._syncNativeTrackerSwitch();
      }
    }

    _syncOP2TabLayout() {
      const root = this.element;
      if (!root) return;

      if (!CLEANED_LAYOUT.has(root)) {
        CLEANED_LAYOUT.add(root);
        root.classList.remove(
          "pat-tracker-layout",
          "pat-tracker-header-part",
          "pat-tracker-body-part",
          "pat-tracker-footer-part"
        );
        root.parentElement?.classList.remove("pat-tracker-layout");
        root.querySelectorAll(".pat-tracker-layout, .pat-tracker-header-part, .pat-tracker-body-part, .pat-tracker-footer-part")
          .forEach(part => part.classList.remove(
            "pat-tracker-layout",
            "pat-tracker-header-part",
            "pat-tracker-body-part",
            "pat-tracker-footer-part"
          ));
      }

      // Restore the precise v0.3.13 flex layout only while the OP2 tracker is
      // the active sidebar tab. The inactive tab and popout remain native.
      const enabled = isOP2TrackerView() && this.active && !this.isPopout;
      root.classList.toggle("pat-op2-layout", enabled);
    }

    _onActivate() {
      super._onActivate();
      this._syncOP2TabLayout();
    }

    _onDeactivate() {
      super._onDeactivate();
      this._syncOP2TabLayout();
    }

    _bindPATEvents() {
      const root = this.element;
      if (!root || BOUND.has(root)) return;
      BOUND.add(root);

      root.addEventListener("click", async event => {
        const button = event.target instanceof Element
          ? event.target.closest('[data-pat-action="toggle-pursuit-acted"]')
          : null;
        if (!button) return;

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();

        const pursuitCombat = this._patDisplayedCombat ?? viewedCombatFor(this);
        const pursuitScene = pursuitCombat && isMirrorCombat(pursuitCombat)
          ? actionSceneForCombat(pursuitCombat, true)
          : (!pursuitCombat ? activePursuitScene() : null);
        const combatantId = button.dataset.combatantId;
        const combatant = pursuitCombat?.combatants?.get?.(combatantId)
          ?? [...(pursuitCombat?.combatants ?? [])].find(entry => entry.id === combatantId);
        const participantActor = actorForDocument(combatant?.token ?? combatant?.actor) ?? combatant?.actor ?? null;
        const participantUuid = button.dataset.participantUuid
          ?? combatant?.getFlag?.(MODULE_ID, "participantUuid")
          ?? null;
        try {
          if (pursuitScene?.system?.tipo === "perseguicao") {
            if (game.user?.isGM && participantUuid) await toggleActed(pursuitScene, participantUuid);
          } else {
            if (!pursuitCombat || trackerPresentationForCombat(pursuitCombat) !== "pursuit") return;
            if (game.user?.isGM) await togglePursuitActed(pursuitCombat, combatantId);
            else await submitPlayerPursuitActedRequest(pursuitCombat, combatantId, participantActor, button);
          }
        } catch (error) {
          console.error(MODULE_ID + " | não foi possível atualizar Já agiu na Perseguição.", {
            combatId: pursuitCombat?.id ?? null,
            sceneUuid: pursuitScene?.uuid ?? null,
            combatantId,
            participantUuid,
            error
          });
          ui.notifications.error("Não foi possível atualizar Já agiu.");
        }
      }, true);

      root.addEventListener("click", event => {
        const target = event.target instanceof Element ? event.target : null;
        const openDetails = target?.closest(".pat-effects-overflow") ?? null;
        root.querySelectorAll(".pat-effects-overflow[open]").forEach(details => {
          if (details !== openDetails) details.removeAttribute("open");
        });
        // Keep effect dropdown interactions from activating/selecting the Combatant row.
        if (target?.closest(".pat-effects-overflow")) event.stopPropagation();
      }, true);

      root.addEventListener("keydown", event => {
        if (event.key !== "Escape") return;
        root.querySelectorAll(".pat-effects-overflow[open]").forEach(details => {
          details.removeAttribute("open");
        });
      }, true);

      root.addEventListener("click", event => {
        const createButton = event.target instanceof Element
          ? event.target.closest('[data-action="createCombat"]')
          : null;
        if (createButton && game.user?.isGM && isOP2TrackerView()) {
          this._patCreateImprovisedPending = true;
          clearTimeout(this._patCreateImprovisedTimeout);
          this._patCreateImprovisedTimeout = setTimeout(() => {
            this._patCreateImprovisedPending = false;
            this._patCreateImprovisedTimeout = null;
          }, 5000);
        }
      }, true);

      // Portrait clicks open the represented Actor sheet; other non-control
      // clicks on the card pan the active canvas to that participant.
      root.addEventListener("click", async event => {
        const target = event.target instanceof Element ? event.target : null;
        const portrait = target?.closest(".pat-combatant-image");
        const row = target?.closest(".pat-combatant[data-pat-participant], .pat-stealth-waiting-item[data-pat-participant]");
        if (!row) return;

        if (portrait) {
          event.preventDefault();
          event.stopPropagation();
          try {
            await openParticipantActorSheet(row);
          } catch (error) {
            console.error(MODULE_ID + " | não foi possível abrir a ficha pelo retrato.", error);
            ui.notifications.error("Paranormal Action Tracker: não foi possível abrir a ficha do personagem.");
          }
          return;
        }

        if (target?.closest("button, a, input, summary, .pat-effects-overflow")) return;
        if (row._patIgnoreNextClick) {
          row._patIgnoreNextClick = false;
          return;
        }

        const combat = this._patDisplayedCombat ?? viewedCombatFor(this);
        const scene = row.dataset.patSource === "action-scene"
          ? (isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : activeScene())
          : null;
        const uuid = row.dataset.actorUuid || row.dataset.participantUuid;
        if (!uuid) return;
        try {
          await panParticipant(this, uuid, scene);
        } catch (error) {
          console.error(MODULE_ID + " | não foi possível centralizar o canvas no personagem clicado.", {
            actorUuid: uuid,
            error
          });
        }
      });

      // The entire card is draggable except its portrait and interactive controls.
      // Temporarily toggle draggable at pointerdown so those regions remain clickable.
      root.addEventListener("pointerdown", event => {
        const target = event.target instanceof Element ? event.target : null;
        const row = target?.closest(".pat-combatant[data-pat-participant], .pat-stealth-waiting-item[data-pat-participant]");
        if (!row) return;
        const excluded = target.closest(
          ".pat-combatant-image, button, a, input, summary, .pat-effects-overflow, .pat-stealth-waiting-status"
        );
        row.draggable = row.dataset.patCanDrag === "true" && !excluded;
      }, true);
      const restoreCardDrag = event => {
        const target = event.target instanceof Element ? event.target : null;
        const row = target?.closest(".pat-combatant[data-pat-participant], .pat-stealth-waiting-item[data-pat-participant]");
        if (!row) return;
        row.draggable = row.dataset.patCanDrag === "true";
      };
      root.addEventListener("pointerup", restoreCardDrag, true);
      root.addEventListener("pointercancel", restoreCardDrag, true);

      root.addEventListener("click", async event => {
        const button = event.target instanceof Element ? event.target.closest("[data-pat-action]") : null;
        if (!button) return;
        const action = button.dataset.patAction;

        event.preventDefault();
        const combat = this._patDisplayedCombat ?? viewedCombatFor(this);
        const scene = combat
          ? isMirrorCombat(combat) ? actionSceneForCombat(combat, true) : null
          : activeScene();
        const uuid = button.dataset.participantUuid;

        if (action === "configure-waiting") {
          await configureStealthWaitingThreshold(this);
          return;
        }

        if (action.startsWith("pursuit-") ||
            ["configure-pursuit-duration", "configure-pursuit-advances", "roll-pursuit-players",
             "roll-pursuit-npcs", "remove-pursuit-breath", "add-pursuit-breath",
             "edit-pursuit-advance", "edit-pursuit-initiative",
             "roll-pursuit-advance", "roll-pursuit-initiative"].includes(action)) {
          const pursuitCombat = this._patDisplayedCombat ?? viewedCombatFor(this);
          const linkedPursuitScene = pursuitCombat && isMirrorCombat(pursuitCombat)
            ? actionSceneForCombat(pursuitCombat, true)
            : null;
          const pursuitScene = linkedPursuitScene
            ?? (!pursuitCombat ? activePursuitScene() : null);
          const isActionScenePursuit = pursuitScene?.system?.tipo === "perseguicao";
          if (isActionScenePursuit) {
            if (!pursuitScene.system?.ativa) return;
          } else if (!pursuitCombat || trackerPresentationForCombat(pursuitCombat) !== "pursuit") {
            return;
          }
          if (action === "configure-pursuit-duration") {
            if (linkedPursuitScene?.system?.tipo === "perseguicao") {
              await configureActionScenePursuitDuration(linkedPursuitScene);
            } else {
              await configurePursuitDuration(pursuitCombat);
            }
            return;
          }
          if (action === "configure-pursuit-advances") {
            if (linkedPursuitScene?.system?.tipo === "perseguicao") {
              await configureActionScenePursuitAdvances(linkedPursuitScene);
            } else {
              await configurePursuitAdvances(pursuitCombat);
            }
            return;
          }
          if (action === "roll-pursuit-players") {
            await rollPursuitInitiativeBatch(pursuitCombat, { npcsOnly: false });
            return;
          }
          if (action === "roll-pursuit-npcs") {
            await rollPursuitInitiativeBatch(pursuitCombat, { npcsOnly: true });
            return;
          }
          if (action === "pursuit-previous-round") {
            if (!isActionScenePursuit) await navigatePursuitRound(pursuitCombat, "previous");
            return;
          }
          if (action === "pursuit-next-round") {
            if (isActionScenePursuit) {
              if (game.user?.isGM && typeof game.op2?.avancarCena === "function") {
                await game.op2.avancarCena(pursuitScene);
              } else if (game.user?.isGM) {
                ui.notifications.error("O avanço oficial da Cena de Ação OP2 não está disponível.");
              }
            } else {
              await navigatePursuitRound(pursuitCombat, "next");
            }
            return;
          }
          if (action === "pursuit-previous-turn") {
            if (isActionScenePursuit) return;
            if (game.user?.isGM) await navigatePursuitTurn(pursuitCombat, "previous");
            else await submitPlayerPursuitTurnRequest(pursuitCombat, "previous", button);
            return;
          }
          if (action === "pursuit-next-turn" || action === "pursuit-end-turn") {
            if (isActionScenePursuit) return;
            if (game.user?.isGM) await navigatePursuitTurn(pursuitCombat, "next");
            else await submitPlayerPursuitTurnRequest(pursuitCombat, "next", button);
            return;
          }
          if (action === "pursuit-end-combat") {
            if (game.user?.isGM) await endSelectedEncounter(this, pursuitCombat, pursuitScene);
            return;
          }

          const actor = pursuitActorFromUuid(button.dataset.pursuitActorUuid);
          if (action === "remove-pursuit-breath") {
            await removePursuitBreath(actor);
            return;
          }
          if (action === "add-pursuit-breath") {
            await addPursuitBreath(actor);
            return;
          }
          if (action === "edit-pursuit-advance") {
            await editPursuitAdvances(actor);
            return;
          }
          if (action === "roll-pursuit-advance") {
            await performPursuitAdvance(actor, pursuitCombat, pursuitScene);
            return;
          }
          if (action === "edit-pursuit-initiative") {
            const combatant = pursuitCombat.combatants?.get?.(button.dataset.combatantId)
              ?? [...(pursuitCombat.combatants ?? [])].find(entry => entry.id === button.dataset.combatantId);
            if (combatant) await editPursuitInitiative(pursuitCombat, combatant);
            return;
          }
          if (action === "roll-pursuit-initiative") {
            const combatant = pursuitCombat.combatants?.get?.(button.dataset.combatantId)
              ?? [...(pursuitCombat.combatants ?? [])].find(entry => entry.id === button.dataset.combatantId);
            if (combatant) await rollPursuitInitiative(pursuitCombat, combatant);
            return;
          }
        }



        if (action === "finish-player-turn") {
          if (game.user?.isGM || button.disabled) return;
          const actorDocument = fromUuidSync(button.dataset.playerTurnActorUuid);
          const actor = actorForDocument(actorDocument) ?? actorDocument ?? null;
          if (!actor || actor.type !== "personagem" || !actor.isOwner) {
            ui.notifications.warn("Você não tem permissão para finalizar o turno deste personagem.");
            return;
          }

          const request = {
            requestId: foundry.utils.randomID(),
            source: button.dataset.playerTurnSource,
            sceneUuid: button.dataset.playerTurnSceneUuid || "",
            combatId: button.dataset.playerTurnCombatId || "",
            participantUuid: button.dataset.playerTurnParticipantUuid || "",
            combatantId: button.dataset.playerTurnCombatantId || "",
            round: Number(button.dataset.playerTurnRound),
            phaseKey: button.dataset.playerTurnPhaseKey || ""
          };

          button.disabled = true;
          button.classList.add("is-pending");
          try {
            await actor.update({
              ["flags." + MODULE_ID + "." + PLAYER_FINISH_TURN_REQUEST_FLAG]: request
            });
          } catch (error) {
            button.disabled = false;
            button.classList.remove("is-pending");
            console.error(MODULE_ID + " | não foi possível enviar o fim de turno do jogador.", {
              actorUuid: actor.uuid,
              request,
              error
            });
            ui.notifications.error("Não foi possível finalizar o turno deste personagem.");
          }
          return;
        }

        if (action === "roll-stealth-all" || action === "roll-stealth-npcs") {
          await rollMissingStealthHideout(this, { npcsOnly: action === "roll-stealth-npcs" });
          return;
        }

        if ([
          "roll-stealth-hideout",
          "add-stealth-hideout-die",
          "remove-stealth-die",
          "add-stealth-advance"
        ].includes(action)) {
          const actorUuid = button.dataset.stealthActorUuid;
          const actor = actorUuid ? resolveActor(actorUuid, scene ?? activeStealthScene()) : null;
          if (!actor) return;
          if (action === "roll-stealth-hideout") {
            await rollStealthHideout(actor);
          } else if (action === "add-stealth-hideout-die") {
            await addManualStealthHideoutDie(actor);
          } else if (action === "remove-stealth-die") {
            await removeStealthHideoutDie(actor, Number(button.dataset.stealthIndex));
          } else {
            await addStealthAdvance(actor);
          }
          return;
        }

        if (action === "switch-tracker") {
          await openTrackerModeMenu(this, button, event);
          return;
        }

        if (action === "activate-combat") {
          const nextCombat = combatsForTracker(this).find(entry => entry.id === button.dataset.combatId);
          if (!nextCombat) return;

          try {
            // A Combat linked to another Scene is intentionally absent from
            // CombatTracker.combats until that Scene is viewed. Load it first;
            // then let Foundry's own cycle handler select the encounter.
            const linkedScene = nextCombat.scene;
            if (linkedScene && linkedScene.id !== canvas?.scene?.id) {
              await linkedScene.view();
            }

            await selectCombatThroughNativeCycle(this, event, button, nextCombat);

            const nextMode = trackerPresentationForCombat(nextCombat);

            this._patCombatForPartsRender = nextCombat;
            this._patDisplayedCombat = nextCombat;
            await this.render({ force: true });
            refreshStealthTokenOverlays();
            if (["op2", "stealth"].includes(nextMode)) refreshActivePhaseTurnMarkers(nextCombat);
            else refreshFoundryNativeTurnMarkers(nextCombat);
          } catch (error) {
            console.error(MODULE_ID + " | não foi possível selecionar o Combat pelo seletor do Paranormal Tracker.", {
              combatId: nextCombat.id,
              sceneId: nextCombat.scene?.id ?? null,
              error
            });
            ui.notifications.error("Paranormal Action Tracker: não foi possível abrir esse combate. Verifique se a Scene vinculada está disponível.");
          }
          return;
        }

        if (action === "combat-menu") {
          if (this._patCombatHeaderMenu) {
            await closeCombatHeaderMenu(this);
            return;
          }
          const ContextMenu = foundry.applications?.ux?.ContextMenu;
          if (!ContextMenu) {
            console.error(MODULE_ID + " | ContextMenu nativo do Foundry indisponível.");
            return;
          }
          try {
            const menu = createStyledContextMenu(
              ContextMenu,
              "pat-combat-header-menu",
              document.body,
              ".pat-combat-menu-trigger",
              this._getCombatContextOptions(),
              {
                fixed: true,
                relative: "target",
                closeOnSelect: true,
                onClose: () => {
                  if (this._patCombatHeaderMenu === menu) {
                    this._patCombatHeaderMenu = null;
                  }
                  removeCombatHeaderMenuDismissListeners(this);
                }
              }
            );
            this._patCombatHeaderMenu = menu;
            await menu.render(button);
            installCombatHeaderMenuDismissListeners(this, button, menu);
          } catch (error) {
            console.error(MODULE_ID + " | não foi possível abrir o menu contextual do combate.", error);
            await closeCombatHeaderMenu(this);
          }
          return;
        }

        if ([
          "start-combat",
          "previous-round",
          "previous-phase",
          "end-combat",
          "next-phase",
          "next-round"
        ].includes(action)) {
          if (!game.user?.isGM) return;
          const selectedEncounter = this._patDisplayedCombat
            ?? this._patCombatForPartsRender
            ?? viewedCombatFor(this)
            ?? nativeCombatForTracker(this);
          const selectedScene = selectedEncounter
            ? isMirrorCombat(selectedEncounter) ? actionSceneForCombat(selectedEncounter, true) : null
            : activeScene();

          try {
            if (action === "start-combat") {
              if (selectedScene) {
                if (selectedScene.system.ativa) {
                  // A stale Start button can outlive the Scene update in a
                  // pending render. Re-render from source state instead of
                  // reporting an error to the user.
                  scheduleTrackerRender(0);
                  ui.notifications.info("A Cena de Ação já está ativa.");
                } else if (typeof game.op2?.iniciarCena === "function") {
                  await startStealthActionScene(selectedScene);
                  await selectedScene.setFlag(MODULE_ID, "preparedForRestart", false);
                  scheduleTrackerRender(0);
                } else {
                  throw new Error("A função de início da Cena de Ação não está disponível.");
                }
              } else if (selectedEncounter && !isMirrorCombat(selectedEncounter)) {
                await startNativeCombat(selectedEncounter);
              }
            } else if (action === "previous-round") {
              if (selectedScene) await setActionSceneRound(selectedScene, -1);
              else await setNativeCombatRound(selectedEncounter, -1);
            } else if (action === "previous-phase") {
              if (selectedScene) await previousActionScenePhase(selectedScene);
              else await previousNativeCombatPhase(selectedEncounter);
            } else if (action === "end-combat") {
              await endSelectedEncounter(this, selectedEncounter, selectedScene);
            } else if (action === "next-phase") {
              if (selectedScene) await nextActionScenePhase(selectedScene);
              else await advanceNativeCombatPhase(selectedEncounter);
            } else if (action === "next-round") {
              if (selectedScene) await setActionSceneRound(selectedScene, 1);
              else await setNativeCombatRound(selectedEncounter, 1);
            }
          } catch (error) {
            console.error(MODULE_ID + " | falha ao executar controle de combate", {
              action,
              combatId: selectedEncounter?.id ?? null,
              sceneUuid: selectedScene?.uuid ?? null,
              error
            });
            ui.notifications.error("Paranormal Action Tracker: não foi possível executar essa ação de combate.");
          }
          return;
        }

        const row = button.closest(".pat-combatant");
        if (row?.dataset.patSource === "native-combat") {
          const nativeCombat = this._patDisplayedCombat ?? nativeCombatForTracker(this);
          const combatantId = row.dataset.combatantId;
          const combatant = nativeCombat?.combatants?.get(combatantId)
            ?? [...(nativeCombat?.combatants ?? [])].find(entry => entry.id === combatantId)
            ?? null;

          if (action === "ping") {
            const tokenUuid = row.dataset.actorUuid;
            if (tokenUuid) {
              try {
                await pingParticipant(this, tokenUuid, null);
              } catch (error) {
                console.error(MODULE_ID + " | falha ao pingar combatente nativo", { combatantId, error });
                ui.notifications.error("Paranormal Action Tracker: não foi possível pingar este combatente.");
              }
            }
            return;
          }

          if (!game.user?.isGM || !combatant) return;
          if (action === "toggle-acted") {
            await toggleNativeCombatActed(nativeCombat, combatantId);
            return;
          }
          if (action === "remove-native") {
            const confirmed = await foundry.applications.api.DialogV2.confirm({
              window: { title: "Remover combatente" },
              content: "<p>Remover <strong>" +
                foundry.utils.escapeHTML(combatant.name ?? "este combatente") +
                "</strong> deste combate?</p>",
              rejectClose: false,
              modal: true
            });
            if (confirmed) {
              await nativeCombat.deleteEmbeddedDocuments("Combatant", [combatantId]);
              scheduleTrackerRender(0);
            }
            return;
          }
          if (action === "toggle-hidden" || action === "toggle-defeated") {
            try {
              const nativeHandler = action === "toggle-hidden"
                ? this._onToggleHidden
                : this._onToggleDefeatedStatus;
              if (typeof nativeHandler === "function") {
                await nativeHandler.call(this, combatant);
              } else {
                const key = action === "toggle-hidden" ? "hidden" : "defeated";
                await combatant.update({ [key]: !Boolean(combatant[key]) });
              }
              if (action === "toggle-defeated" && combatant.defeated) {
                await advanceNativeCombatPhaseIfComplete(nativeCombat);
              }
              scheduleTrackerRender(0);
            } catch (error) {
              console.error(MODULE_ID + " | falha ao alterar estado do Combatant nativo", { action, combatantId, error });
              ui.notifications.error("Paranormal Action Tracker: não foi possível alterar esse estado.");
            }
            return;
          }
          return;
        }

        if (action === "start-native") {
          const nativeCombat = this._patDisplayedCombat ?? nativeCombatForTracker(this);
          if (game.user?.isGM && nativeCombat && !isMirrorCombat(nativeCombat)) {
            try {
              await startNativeCombat(nativeCombat);
            } catch (error) {
              console.error(MODULE_ID + " | falha ao iniciar o combate improvisado", error);
              ui.notifications.error("Paranormal Action Tracker: não foi possível iniciar o combate.");
            }
          }
          return;
        }

        if (action === "advance-native") {
          const nativeCombat = this._patDisplayedCombat ?? nativeCombatForTracker(this);
          if (game.user?.isGM && nativeCombat && !isMirrorCombat(nativeCombat)) {
            try {
              await advanceNativeCombatPhase(nativeCombat);
            } catch (error) {
              console.error(MODULE_ID + " | falha ao avançar fase do combate improvisado", error);
              ui.notifications.error("Paranormal Action Tracker: não foi possível avançar a fase.");
            }
          }
          return;
        }

        if (action === "advance") {
          if (!game.user.isGM || !scene) return;
          if (typeof game.op2?.avancarCena !== "function") {
            ui.notifications.error("A função de avanço da Cena de Ação não está disponível. Verifique se o sistema Ordem Paranormal 2 está carregado.");
            return;
          }
          await game.op2.avancarCena(scene);
          this.render({ force: true });
          return;
        }

        if (action === "ping") {
          if (uuid) {
            try {
              await pingParticipant(this, uuid, scene);
            } catch (error) {
              console.error(MODULE_ID + " | falha ao pingar combatente", { uuid, error });
              ui.notifications.error("Paranormal Action Tracker: não foi possível pingar este combatente.");
            }
          }
          return;
        }

        if (!game.user.isGM || !scene || !uuid) return;
        if (action === "toggle-acted") return toggleActed(scene, uuid);
        if (action === "toggle-hidden" || action === "toggle-defeated") {
          try {
            await toggleParticipantState(this, scene, uuid, action === "toggle-hidden" ? "hidden" : "defeated");
          } catch (error) {
            console.error(MODULE_ID + " | falha ao alterar estado do participante", { action, uuid, error });
            ui.notifications.error("Paranormal Action Tracker: não foi possível alterar esse estado. Consulte o console.");
          }
        }
      });

      root.addEventListener("contextmenu", async event => {
        const target = event.target instanceof Element ? event.target : null;
        const manualDieButton = target?.closest(".pat-stealth-add[data-pat-action='add-stealth-hideout-die']");
        if (manualDieButton) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          const actorUuid = manualDieButton.dataset.stealthActorUuid;
          const actorDocument = actorUuid ? fromUuidSync(actorUuid) : null;
          const actor = actorDocument?.actor ?? actorDocument ?? null;
          if (actor) await addManualStealthHideoutDie(actor);
          return;
        }
        const advancesBar = target?.closest(".pat-stealth-advances-bar");
        if (advancesBar) {
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation?.();
          const actorUuid = advancesBar.dataset.stealthActorUuid
            ?? advancesBar.closest(".pat-stealth-bars")?.dataset.stealthActorUuid;
          const actorDocument = actorUuid ? fromUuidSync(actorUuid) : null;
          const actor = actorDocument?.actor ?? actorDocument ?? null;
          if (actor) {
            const segment = target?.closest(".pat-stealth-advance-segment");
            const index = segment
              ? Number(segment.dataset.stealthIndex)
              : stealthActorProgress(actor).advances - 1;
            await removeStealthAdvancesFrom(actor, index);
          }
        }
      }, true);

      root.addEventListener("pointerover", event => {
        const row = event.target instanceof Element
          ? event.target.closest('.pat-combatant[data-pat-source="native-combat"]')
          : null;
        if (!row || row.contains(event.relatedTarget)) return;
        this._onCombatantHoverIn?.(event);
      });
      root.addEventListener("pointerout", event => {
        const row = event.target instanceof Element
          ? event.target.closest('.pat-combatant[data-pat-source="native-combat"]')
          : null;
        if (!row || row.contains(event.relatedTarget)) return;
        this._onCombatantHoverOut?.(event);
      });

      root.addEventListener("dragstart", event => {
        const row = event.target instanceof Element
          ? event.target.closest('[draggable="true"][data-pat-participant]')
          : null;
        if (!row) {
          event.preventDefault();
          return;
        }
        row._patIgnoreNextClick = true;
        // Keep the tracker drag gesture inside its own UI; it is phase ordering,
        // not a Foundry canvas/token drag operation.
        // Keep the tracker drag gesture inside its own UI; it is phase ordering,
        // not a Foundry canvas/token drag operation.
        event.stopPropagation();
        if (!game.user.isGM || !event.dataTransfer || !isOP2TrackerView()) return;
        event.dataTransfer.setData("text/plain", JSON.stringify({
          uuid: row.dataset.participantUuid,
          sourcePhase: row.closest("[data-pat-phase]")?.dataset.patPhase ?? "esperando",
          copy: event.ctrlKey
        }));
        event.dataTransfer.effectAllowed = "move";
        row.classList.add("is-dragging");
      });
      root.addEventListener("dragend", event => {
        const row = event.target instanceof Element
          ? event.target.closest(".pat-combatant, .pat-stealth-waiting-item")
          : null;
        if (row) row.draggable = row.dataset.patCanDrag === "true";
        root.querySelectorAll(".is-dragging, .is-drop-target").forEach(el => el.classList.remove("is-dragging", "is-drop-target"));
      });
      root.addEventListener("dragover", event => {
        const zone = event.target instanceof Element ? event.target.closest("[data-pat-drop-phase]") : null;
        if (!zone || !game.user.isGM || !isOP2TrackerView()) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        zone.classList.add("is-drop-target");
      });
      root.addEventListener("dragleave", event => {
        const zone = event.target instanceof Element ? event.target.closest("[data-pat-drop-phase]") : null;
        if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove("is-drop-target");
      });
      root.addEventListener("drop", async event => {
        const zone = event.target instanceof Element ? event.target.closest("[data-pat-drop-phase]") : null;
        if (!zone || !game.user.isGM || !isOP2TrackerView()) return;
        event.preventDefault();
        event.stopPropagation();
        zone.classList.remove("is-drop-target");
        const payload = parsePayload(event);
        if (!payload) return;
        const targetPhase = zone.dataset.patDropPhase;
        const rows = [...zone.querySelectorAll("[data-pat-participant]")];
        const targetRow = event.target instanceof Element ? event.target.closest("[data-pat-participant]") : null;
        let index = targetRow ? rows.indexOf(targetRow) : rows.length;
        if (targetRow && index >= 0) {
          const bounds = targetRow.getBoundingClientRect();
          if (event.clientY >= bounds.top + bounds.height / 2) index += 1;
        }
        if (targetRow && payload.sourcePhase === targetPhase) {
          const sourceIndex = rows.findIndex(row => row.dataset.participantUuid === payload.uuid);
          if (!payload.copy && sourceIndex >= 0 && sourceIndex < index) index -= 1;
        }
        const displayedCombat = this._patDisplayedCombat;
        const nativeCombat = displayedCombat && !isMirrorCombat(displayedCombat)
          ? displayedCombat
          : null;
        if (nativeCombat) {
          await saveNativeCombatMove(nativeCombat, payload.uuid, targetPhase, index);
        } else {
          const scene = activeScene() ?? activeStealthScene() ?? actionSceneForCombat(viewedCombatFor(this), true);
          if (scene) await saveMove(scene, payload, targetPhase, index);
        }
      });
    }

  }

  CONFIG.ui.combat = ParanormalActionCombatTracker;

  Hooks.on(MODULE_ID + ".pursuitSortOrderChanged", () => {
    // This is a presentation preference, not a Combat-state update. Rebuild
    // only the active Tracker cards; never mutate Combatants, turns or Canvas.
    const tracker = ui?.combat;
    const combat = tracker?._patDisplayedCombat
      ?? tracker?._patCombatForPartsRender
      ?? tracker?.viewed
      ?? game?.combat;
    if (combat && trackerPresentationForCombat(combat) !== "pursuit") return;
    if (!tracker?.element) return;
    if (combat && trackerPresentationForCombat(combat) === "pursuit") {
      suppressNextPursuitMarkerRefresh(tracker, combat);
    }
    scheduleTrackerRender(0);
  });

async function submitPlayerPursuitActedRequest(combat, combatantId, actor, button) {
  if (!actor || actor.type !== "personagem" || !actor.isOwner || !combatantId) return;
  const request = {
    requestId: foundry.utils.randomID(),
    kind: "pursuit-toggle-acted",
    source: "combat",
    combatId: combat.id,
    combatantId,
    round: Math.max(0, Number(combat.round) || 0)
  };
  button.disabled = true;
  try {
    await actor.update({
      ["flags." + MODULE_ID + "." + PLAYER_FINISH_TURN_REQUEST_FLAG]: request
    });
  } catch (error) {
    button.disabled = false;
    console.error(MODULE_ID + " | não foi possível enviar a alteração Já agiu da Perseguição.", { request, error });
    ui.notifications.error("Não foi possível atualizar Já agiu.");
  }
}

async function submitPlayerPursuitTurnRequest(combat, action, button) {
  const actor = game.user?.character;
  if (!actor || actor.type !== "personagem" || !actor.isOwner) {
    ui.notifications.warn("Selecione um personagem seu na configuração de usuário do Foundry para controlar turnos.");
    return;
  }
  const request = {
    requestId: foundry.utils.randomID(),
    kind: "pursuit-navigation",
    source: "combat",
    action,
    combatId: combat.id,
    combatantId: combat.combatant?.id ?? "",
    round: Math.max(0, Number(combat.round) || 0)
  };
  button.disabled = true;
  try {
    await actor.update({
      ["flags." + MODULE_ID + "." + PLAYER_FINISH_TURN_REQUEST_FLAG]: request
    });
  } catch (error) {
    button.disabled = false;
    console.error(MODULE_ID + " | não foi possível enviar a navegação de turno da Perseguição.", { request, error });
    ui.notifications.error("Não foi possível alterar o turno da Perseguição.");
  }
}

  const pendingPlayerTurnRequests = new Set();

  async function processPlayerFinishTurnRequest(actor, request, userId) {
    if (!game.user?.isGM || actor?.type !== "personagem" || !request?.requestId) return;

    const actionKey = request.source === "scene"
      ? ["scene", request.sceneUuid, request.participantUuid, request.round, request.phaseKey].join(":")
      : ["combat", request.combatId, request.combatantId, request.round, request.phaseKey].join(":");
    if (pendingPlayerTurnRequests.has(actionKey)) return;
    pendingPlayerTurnRequests.add(actionKey);

    try {
      const requester = game.users?.get?.(userId);
      const ownerPermission = CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;
      if (
        !requester ||
        requester.isGM ||
        typeof actor.testUserPermission !== "function" ||
        !actor.testUserPermission(requester, ownerPermission)
      ) return;

      if (request.kind === "pursuit-toggle-acted") {
        const combat = game.combats?.get?.(request.combatId);
        if (
          !combat ||
          isMirrorCombat(combat) ||
          trackerPresentationForCombat(combat) !== "pursuit" ||
          !combat.started ||
          Number(request.round) !== Math.max(0, Number(combat.round) || 0)
        ) return;

        const combatantId = request.combatantId;
        const combatant = combat.combatants?.get?.(combatantId)
          ?? [...(combat.combatants ?? [])].find(entry => entry.id === combatantId);
        const combatantActor = actorForDocument(combatant?.token ?? combatant?.actor) ?? combatant?.actor ?? null;
        if (
          !combatant ||
          combatantActor?.uuid !== actor.uuid ||
          combatant.hidden ||
          combatant.defeated ||
          actorHasDefeatedStatus(actor)
        ) return;

        const acted = pursuitActedState(combat);
        if (acted.has(combatantId)) acted.delete(combatantId);
        else acted.add(combatantId);
        await combat.setFlag(MODULE_ID, "pursuitActed", {
          round: Math.max(0, Number(combat.round) || 0),
          ids: [...acted]
        });
        scheduleTrackerRender(0);
        return;
      }

      if (request.kind === "pursuit-navigation") {
        const combat = game.combats?.get?.(request.combatId);
        if (
          requester.character?.uuid !== actor.uuid ||
          !combat ||
          isMirrorCombat(combat) ||
          trackerPresentationForCombat(combat) !== "pursuit" ||
          !combat.started ||
          Number(request.round) !== Math.max(0, Number(combat.round) || 0) ||
          request.combatantId !== (combat.combatant?.id ?? "")
        ) return;

        if (!["next", "previous"].includes(request.action)) return;
        await navigatePursuitTurn(combat, request.action);
        return;
      }

      if (request.source === "scene") {
        const scene = await fromUuid(request.sceneUuid);
        if (
          !scene ||
          scene.type !== "cena-acao" ||
          !scene.system?.ativa ||
          !hasActionSceneLifecycle(scene.system?.tipo)
        ) return;

        const uuid = request.participantUuid;
        if (uuid !== actor.uuid || !(scene.system.participantes ?? []).includes(uuid)) return;

        const isStealth = scene.system.tipo === "furtividade";
        const phaseKey = isStealth
          ? (scene.system.fase === "criaturas" ? "inimigos" : "aliados")
          : scene.system.fase;
        const round = Math.max(0, Number(scene.system.rodada) || 0);
        if (Number(request.round) !== round || request.phaseKey !== phaseKey) return;

        const layout = isStealth ? stealthSceneLayout(scene) : phaseLayout(scene);
        if (!(layout.phases[phaseKey] ?? []).includes(uuid)) return;
        if ((scene.system.agiram ?? []).some(entry => entry.ator === uuid)) return;

        const state = getParticipantState(scene, uuid, actor);
        if (state.defeated || actorHasDefeatedStatus(actor)) return;

        if (isStealth) await toggleStealthSceneActed(scene, uuid);
        else await toggleActed(scene, uuid);
        return;
      }

      if (request.source === "combat") {
        const combat = game.combats?.get?.(request.combatId);
        if (
          !combat ||
          isMirrorCombat(combat) ||
          !isSelectableTrackerCombat(combat) ||
          !combat.started
        ) return;

        const combatantId = request.combatantId;
        const combatant = combat.combatants?.get?.(combatantId)
          ?? [...(combat.combatants ?? [])].find(entry => entry.id === combatantId)
          ?? null;
        if (!combatant) return;

        const combatantActor = actorForDocument(combatant.token ?? combatant.actor) ?? combatant.actor;
        if (combatantActor?.uuid !== actor.uuid) return;
        if (Number(request.round) !== Math.max(0, Number(combat.round) || 0)) return;
        if (combatant.hidden || combatant.defeated || actorHasDefeatedStatus(actor)) return;

        if (trackerPresentationForCombat(combat) === "stealth") {
          const phaseKey = stealthNativePhase(combat);
          const layout = stealthNativeLayout(combat);
          if (request.phaseKey !== phaseKey || !(layout.phases[phaseKey] ?? []).includes(combatantId)) return;

          const round = Math.max(0, Number(combat.round) || 0);
          const actedRecord = combat.getFlag(MODULE_ID, "stealthActed") ?? {};
          const acted = new Set(
            actedRecord.round === round && Array.isArray(actedRecord.ids) ? actedRecord.ids : []
          );
          if (acted.has(combatantId)) return;
          await toggleNativeStealthActed(combat, combatantId);
          return;
        }

        const layout = nativeCombatPhaseLayout(combat);
        const phaseKey = nativeCombatPhase(combat);
        if (request.phaseKey !== phaseKey || !(layout.phases[phaseKey] ?? []).includes(combatantId)) return;

        const actedRecord = combat.getFlag(MODULE_ID, "improvisedActed") ?? {};
        const acted = new Set(
          actedRecord.round === layout.round && Array.isArray(actedRecord.ids) ? actedRecord.ids : []
        );
        if (acted.has(combatantId)) return;
        await toggleNativeCombatActed(combat, combatantId);
      }
    } catch (error) {
      console.error(MODULE_ID + " | falha ao registrar o fim de turno enviado por um jogador.", {
        actorUuid: actor?.uuid ?? null,
        request,
        error
      });
    } finally {
      try {
        const currentRequest = actor.getFlag?.(MODULE_ID, PLAYER_FINISH_TURN_REQUEST_FLAG);
        if (currentRequest?.requestId === request.requestId) {
          await actor.setFlag(MODULE_ID, PLAYER_FINISH_TURN_REQUEST_FLAG, null);
        }
      } catch (error) {
        console.warn(MODULE_ID + " | não foi possível limpar a solicitação de fim de turno.", error);
      }
      pendingPlayerTurnRequests.delete(actionKey);
    }
  }

  const sceneRenderFields = [
    "name", "system.ativa", "system.tipo", "system.rodada", "system.fase",
    "system.participantes", "system.agiram", "system.areaAtual",
    `flags.${MODULE_ID}.phaseLayout`, `flags.${MODULE_ID}.participantStates`,
    `flags.${MODULE_ID}.stealthTrackerLayout`, `flags.${MODULE_ID}.stealthWaitingThreshold`
  ];
  Hooks.on("updateActor", (actor, changes, options, userId) => {
    if (hasAnyChange(changes, ["prototypeToken.texture", "prototypeToken.randomImg"])) {
      invalidateActorTokenPortraitCache(actor);
    }
    const playerFinishTurnPath = "flags." + MODULE_ID + "." + PLAYER_FINISH_TURN_REQUEST_FLAG;
    if (hasAnyChange(changes, [playerFinishTurnPath])) {
      scheduleTrackerRender(0);
      const request = changedValue(changes, playerFinishTurnPath);
      if (game.user?.isGM && request) {
        void processPlayerFinishTurnRequest(actor, request, userId);
      }
    }

    if (actor?.type === "cena-acao") {
      const encounterStateChanged = hasAnyChange(changes, ["system.ativa", "system.tipo"]);
      if (encounterStateChanged) {
        invalidateActiveSceneCache();

        // Render even when the update makes activeScene() return null. The
        // previous implementation only scheduled below when the Scene was
        // still active, leaving the last completed encounter on screen.
        const tracker = ui?.combat;
        if (!actor.system?.ativa || !["combate", "furtividade", "perseguicao"].includes(actor.system?.tipo)) {
          clearEndedActionSceneSelection(tracker, actor);
        }
        refreshStealthTokenOverlays();
        scheduleTrackerRender(0);
      } else if (hasAnyChange(changes, ["system.participantes"])) {
        participantReferenceCache = null;
      }

      const scene = activeScene() ?? activeStealthScene() ?? activePursuitScene();
      if (scene?.uuid === actor.uuid && hasAnyChange(changes, sceneRenderFields)) {
        scheduleTrackerRender();
        const mirror = [...(game.combats ?? [])].find(candidate =>
          isMirrorCombat(candidate) &&
          candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
        );
        refreshActivePhaseTurnMarkers(mirror);
      }
      return;
    }

    // Actor hooks are global. Reject unrelated changes before resolving the
    // active Scene, walking participant UUIDs or inspecting Combatants.
    if (!relevantParticipantActorUpdate(changes)) return;

    const scene = activeScene() ?? activeStealthScene() ?? activePursuitScene();
    const sceneParticipant = Boolean(scene && isParticipantDocument(actor, scene));
    const tracker = ui?.combat;
    const displayedCombat = tracker?._patDisplayedCombat
      ?? viewedCombatForTrackerFallback()
      ?? nativeCombatForTracker(tracker);
    const nativeStealthParticipant = Boolean(
      displayedCombat &&
      !isMirrorCombat(displayedCombat) &&
      trackerPresentationForCombat(displayedCombat) === "stealth" &&
      nativeCombatantOrder(displayedCombat).some(combatant =>
        actorForDocument(combatant.token ?? combatant.actor)?.uuid === actor.uuid
      )
    );
    const nativePursuitParticipant = Boolean(
      displayedCombat &&
      !isMirrorCombat(displayedCombat) &&
      trackerPresentationForCombat(displayedCombat) === "pursuit" &&
      nativeCombatantOrder(displayedCombat).some(combatant =>
        actorForDocument(combatant.token ?? combatant.actor)?.uuid === actor.uuid
      )
    );
    if (!sceneParticipant && !nativeStealthParticipant && !nativePursuitParticipant) return;
    refreshStealthTokenOverlays(actor);
    scheduleTrackerRender();
    const markerCombat = displayedCombat ?? (sceneParticipant
      ? [...(game.combats ?? [])].find(candidate =>
          isMirrorCombat(candidate) &&
          candidate.getFlag(MODULE_ID, "sourceSceneUuid") === scene.uuid
        )
      : null);
    if (markerCombat) {
      if (isOP2TrackerView(markerCombat)) refreshActivePhaseTurnMarkers(markerCombat);
    }
    if (hasAnyChange(changes, ["system.estado.furtividade.avancos"])) {
      void moveStealthActorToWaiting(actor);
    }
    if (hasAnyChange(changes, ["system.estado.furtividade.esperando"])) {
      void synchronizeStealthWaitingState(actor);
    }
    if (sceneParticipant && actorUpdateRequiresCombatMirrorSync(changes)) {
      void syncCombatMirror();
    }
  });

  const refreshParticipantEffect = effect => {
    const scene = game.actors?.find(actor =>
      actor.type === "cena-acao" &&
      actor.system?.ativa &&
      hasActionSceneLifecycle(actor.system?.tipo)
    ) ?? null;
    const trackedInScene = Boolean(scene && isParticipantDocument(effect, scene));
    const actor = actorForDocument(effect);
    const tracker = ui?.combat;
    const combat = tracker?._patDisplayedCombat
      ?? viewedCombatFor(tracker)
      ?? nativeCombatForTracker(tracker);
    const trackedInNativeCombat = Boolean(
      actor &&
      combat &&
      !isMirrorCombat(combat) &&
      nativeCombatantOrder(combat).some(combatant =>
        actorForDocument(combatant.token ?? combatant.actor)?.uuid === actor.uuid
      )
    );
    if (trackedInScene || trackedInNativeCombat) scheduleTrackerRender();
  };
  const updateParticipantEffect = (effect, changes) => {
    if (!hasAnyChange(changes, [
      "name", "img", "disabled", "showIcon", "statuses",
      "duration", "start", "flags"
    ])) return;
    refreshParticipantEffect(effect);
  };
  Hooks.on("createActiveEffect", refreshParticipantEffect);
  Hooks.on("updateActiveEffect", updateParticipantEffect);
  Hooks.on("deleteActiveEffect", refreshParticipantEffect);

  Hooks.on("updateToken", (tokenDocument, changes) => {
    if (!relevantTokenUpdate(changes)) return;
    if (Object.prototype.hasOwnProperty.call(changes ?? {}, "hidden")) {
      const token = tokenDocument?.object;
      if (token) {
        syncStealthTokenOverlayVisibility(token);
        if (token[STEALTH_TOKEN_OVERLAY_KEY]?.visible) refreshStealthTokenOverlayPosition(token);
      }
    }
    if (isParticipantDocument(tokenDocument, activeScene() ?? activeStealthScene())) scheduleTrackerRender();
  });

  Hooks.on("createActor", actor => {
    if (actor?.type !== "cena-acao") return;
    invalidateActiveSceneCache();
    scheduleTrackerRender();
  });
  Hooks.on("deleteActor", actor => {
    if (actor?.type !== "cena-acao") return;
    invalidateActiveSceneCache();
    scheduleTrackerRender();
  });
  Hooks.on("patActionSceneEnded", scene => {
    // The system's End Combat update may not travel through the regular
    // updateActor hook on every client. Invalidate cached encounter data and
    // immediately rebuild the tracker instead of waiting for F5.
    invalidateActiveSceneCache();
    const tracker = ui?.combat;
    clearEndedActionSceneSelection(tracker, scene);
    if (tracker?.element) {
      void tracker.render({ force: true }).then(() => {
        const combat = tracker._patDisplayedCombat ?? viewedCombatFor(tracker);
        if (isOP2TrackerView(combat)) refreshActivePhaseTurnMarkers(combat);
        else refreshFoundryNativeTurnMarkers(combat);
      }).catch(error => {
        console.error(MODULE_ID + " | falha ao atualizar o tracker após encerrar a Cena de Ação.", error);
      });
    }
  });

  Hooks.on("renderChatMessageHTML", (message, html) => {
    renderStealthSkillRollAction(message, html);
  });

  Hooks.on("drawToken", token => renderStealthTokenOverlay(token));
  Hooks.on("refreshToken", token => {
    const hadOverlay = Boolean(token?.[STEALTH_TOKEN_OVERLAY_KEY]);
    syncStealthTokenOverlayVisibility(token);
    if (hadOverlay && token?.[STEALTH_TOKEN_OVERLAY_KEY]?.visible) {
      refreshStealthTokenOverlayPosition(token);
    }
  });
  // Vision and fog-of-war changes can make an otherwise unchanged Token
  // enter or leave the current user's view. Keep its overlay in sync as well.
  const handleTokenVisibilityRefresh = () => {
    refreshStealthTokenOverlayVisibility();
    scheduleTrackerRender(0);
  };
  Hooks.on("visibilityRefresh", handleTokenVisibilityRefresh);
  Hooks.on("sightRefresh", handleTokenVisibilityRefresh);
  // A GM's Token.isVisible perspective changes when they control/deselect a
  // Token. Refresh both overlays and card data immediately on that transition.
  Hooks.on("controlToken", handleTokenVisibilityRefresh);
  Hooks.on("destroyToken", token => {
    lastTurnMarkerTokens.delete(token);
    removeStealthTokenOverlay(token);
  });

  Hooks.on("canvasReady", () => {
    queueCanvasTokenVisualReconciliation(canvas?.scene?.id);
    // drawToken already created overlays for the new Canvas. Reuse those
    // objects and only correct their positions after the layer is ready.
    refreshStealthTokenOverlays(null, { repositionOnly: true });
  });


  Hooks.on("updateSetting", setting => {
    const key = setting?.key ?? setting?.id;
    if (
      key === `${MODULE_ID}.trackerView` ||
      key === `${MODULE_ID}.actorFolderImages` ||
      key === `${MODULE_ID}.stealthDispositionFriendly` ||
      key === `${MODULE_ID}.stealthDispositionNeutral` ||
      key === `${MODULE_ID}.stealthDispositionSecret` ||
      key === `${MODULE_ID}.stealthDispositionHostile` ||
      key === `${MODULE_ID}.stealthSortOrder` ||
      key === `${MODULE_ID}.stealthHideoutVisibility` ||
      key === `${ACTOR_TOKEN_PORTRAITS_ID}.useDefaultRender` ||
      key === `${ACTOR_TOKEN_PORTRAITS_ID}.wildcardTokenMode`
    ) {
      ACTOR_TOKEN_PORTRAITS_RANDOM_CACHE.clear();
      ACTOR_TOKEN_PORTRAITS_IMAGES_CACHE.clear();
      combatForPartsRender = null;
      refreshStealthTokenOverlays();
      scheduleTrackerRender(0);
    }
  });

  const displayedCombatId = () => {
    const tracker = ui?.combat;
    return tracker?._patDisplayedCombat?.id
      ?? tracker?._patCombatForPartsRender?.id
      ?? combatForPartsRender?.id
      ?? viewedCombatFor(tracker)?.id
      ?? null;
  };
  const refreshIfDisplayedCombat = combat => {
    const tracker = ui?.combat;
    if (!tracker?.element || !combat?.id) return;
    const isDisplayed = combat.id === displayedCombatId();
    if (!isDisplayed && !isOP2TrackerView()) return;

    // A deleted mirror or an ended native Combat may no longer be selectable,
    // but that is exactly when the last encounter must leave the screen.
    if (isDisplayed) {
      if (isMirrorCombat(combat)) clearEndedActionSceneSelection(tracker, null, combat);
      else if (isEndedCombat(combat)) clearEndedCombatSelection(tracker, combat);
    }
    scheduleTrackerRender(0);
  };
  Hooks.on("createCombat", combat => {
    const tracker = ui?.combat;
    if (tracker?._patCreateImprovisedPending && game.user?.isGM) {
      tracker._patCreateImprovisedPending = false;
      clearTimeout(tracker._patCreateImprovisedTimeout);
      tracker._patCreateImprovisedTimeout = null;
      void (async () => {
        try {
          await markAsImprovisedCombat(combat);
          await combat.activate();
          tracker._patDisplayedCombat = combat;
          tracker._patCombatForPartsRender = combat;
          await game.settings.set(MODULE_ID, "trackerView", "op2");
          await tracker.render({ force: true });
          refreshActivePhaseTurnMarkers(combat);
        } catch (error) {
          console.error(MODULE_ID + " | não foi possível preparar o Combat recém-criado como improvisado.", error);
          ui.notifications.error("Paranormal Action Tracker: não foi possível preparar o combate improvisado.");
        }
      })();
    }
    // Refresh the header tabs as soon as any native or OP2 Combat is created,
    // without changing which encounter is currently selected.
    if (isOP2TrackerView()) scheduleTrackerRender(0);
  });
  Hooks.on("updateCombat", (combat, changes) => {
    if (trackerPresentationForCombat(combat) === "pursuit" &&
        Object.prototype.hasOwnProperty.call(changes ?? {}, "round")) {
      const round = Math.max(0, Number(changes.round) || 0);
      const storedRound = Number(combat.getFlag?.(MODULE_ID, "pursuitOrderRound"));
      if (Number.isFinite(storedRound) && storedRound !== round) {
        void combat.setFlag(MODULE_ID, "pursuitActed", { round, ids: [] })
          .then(() => applyPursuitRoundOrder(combat, { force: true }))
          .then(() => scheduleTrackerRender(0))
          .catch(error => console.error(MODULE_ID + " | falha ao preparar a ordem da nova rodada de Perseguição.", error));
      }
    }
    if (isEndedCombat(combat) && changes?.active === true) {
      void combat.unsetFlag(MODULE_ID, "ended").catch(error => {
        console.warn(MODULE_ID + " | não foi possível reativar um Combat iniciado novamente.", error);
      });
    }
    if (!hasAnyChange(changes, [
      "name", "round", "turn", "active", "combatants",
      `flags.${MODULE_ID}.ended`,
      `flags.${MODULE_ID}.improvisedPhaseLayout`,
      `flags.${MODULE_ID}.improvisedActed`,
      `flags.${MODULE_ID}.stealthTrackerLayout`,
      `flags.${MODULE_ID}.stealthCurrentPhase`,
      `flags.${MODULE_ID}.stealthActed`,
      `flags.${MODULE_ID}.trackerPresentation`,
      `flags.${MODULE_ID}.pursuitSettings`
    ])) return;

    const tracker = ui?.combat;
    const isDisplayed = Boolean(combat?.id && (
      tracker?._patDisplayedCombat?.id === combat.id ||
      tracker?._patCombatForPartsRender?.id === combat.id ||
      combatForPartsRender?.id === combat.id ||
      tracker?.viewed?.id === combat.id
    ));
    if (isEndedCombat(combat)) {
      clearEndedCombatSelection(tracker, combat);
      // isSelectableTrackerCombat() is now false, so do not route this through
      // the ordinary selected-combat refresh guard.
      if (tracker?.element && (isDisplayed || isOP2TrackerView())) scheduleTrackerRender(0);
      return;
    }

    refreshIfDisplayedCombat(combat);
    refreshActivePhaseTurnMarkers(combat);
    if (isDisplayed) refreshStealthTokenOverlays();
  });
  Hooks.on("deleteCombat", combat => {
    refreshIfDisplayedCombat(combat);
    refreshStealthTokenOverlays();
  });
  Hooks.on("createCombatant", combatant => {
    const parent = combatant?.parent;
    if (isEndedCombat(parent)) {
      void parent.unsetFlag(MODULE_ID, "ended").catch(error => {
        console.warn(MODULE_ID + " | não foi possível reativar o Combat após adicionar participantes.", error);
      });
    }
    refreshIfDisplayedCombat(parent);
    refreshActivePhaseTurnMarkers(parent);
  });
  Hooks.on("deleteCombatant", combatant => {
    refreshIfDisplayedCombat(combatant?.parent);
    refreshActivePhaseTurnMarkers(combatant?.parent);
  });
  Hooks.on("updateCombatant", (combatant, changes) => {
    if (!hasAnyChange(changes, ["name", "img", "texture", "initiative", "hidden", "defeated"])) return;
    const parent = combatant?.parent;
    refreshIfDisplayedCombat(parent);
    const changedKeys = Object.keys(changes ?? {});
    const pursuitInitiativeOnly = trackerPresentationForCombat(parent) === "pursuit"
      && changedKeys.length > 0
      && changedKeys.every(key => key === "initiative" || key.startsWith("initiative."));
    if (pursuitInitiativeOnly) {
      suppressNextPursuitMarkerRefresh(ui?.combat, parent);
    } else {
      refreshActivePhaseTurnMarkers(parent);
    }
  });

  console.log(MODULE_ID + " | Combat Tracker alternativo registrado");
}
