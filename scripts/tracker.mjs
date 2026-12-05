import {
  syncCombatMirror, importNativeParticipantStates, getMirrorCombatant, saveMirrorCombatantState
} from "./combat-mirror.mjs";

const MODULE_ID = "paranormal-action-tracker";
const SYSTEM_ID = "ordem-paranormal-2e";
const PHASES = [
  { key: "geral", label: "Geral" },
  { key: "distancia", label: "Ataques à Distância" },
  { key: "corpo", label: "Corpo a Corpo" }
];
const PHASE_LABELS = Object.fromEntries(PHASES.map(p => [p.key, p.label]));
const BOUND = new WeakSet();
const CLEANED_LAYOUT = new WeakSet();
let cachedActiveScene = null;
let activeSceneCacheDirty = true;
let participantReferenceCache = null;
let trackerRenderTimer = null;

function hasChangePath(changes, path) {
  if (!changes || typeof changes !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(changes, path)) return true;
  let value = changes;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, part)) return false;
    value = value[part];
  }
  return true;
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
  return hasAnyChange(changes, ["name", "img", "prototypeToken.name", "prototypeToken.texture", "prototypeToken.texture.src"]);
}

function relevantTokenUpdate(changes) {
  // Ignore movement, rotation, elevation, and high-frequency canvas updates.
  return hasAnyChange(changes, ["hidden", "name", "texture", "actorId", "overlayEffect"]);
}

function op2Mode() {
  if (game.system?.id !== SYSTEM_ID) return false;
  try { return game.settings.get(MODULE_ID, "trackerMode") === "op2"; }
  catch (error) { console.warn(MODULE_ID + " | erro ao ler modo", error); return true; }
}

function activeScene() {
  if (!activeSceneCacheDirty) return cachedActiveScene;
  cachedActiveScene = game.actors?.find(a =>
    a.type === "cena-acao" && a.system?.ativa && a.system?.tipo === "combate"
  ) ?? null;
  activeSceneCacheDirty = false;
  return cachedActiveScene;
}

function resolveActor(uuid) {
  try {
    const cached = participantReferences(activeScene()).documents?.get(uuid);
    if (cached) return cached?.actor ?? cached;
    const doc = fromUuidSync(uuid);
    return doc?.actor ?? doc ?? null;
  } catch (error) {
    console.warn(MODULE_ID + " | UUID inválido: " + uuid, error);
    return null;
  }
}

function getParticipantState(scene, uuid, actor, allStates = null) {
  allStates ??= scene.getFlag(MODULE_ID, "participantStates") ?? {};
  const saved = allStates[uuid] ?? {};
  const statuses = actor?.statuses;
  const hasDeadStatus = Boolean(statuses?.has?.("dead") || statuses?.includes?.("dead"));
  return {
    // Tracker visibility is independent from TokenDocument.hidden.
    // Like the native Combat Tracker, this flag hides the row from players,
    // while the GM continues to see and manage the hidden combatant.
    hidden: saved.hidden ?? Boolean(actor?.token?.hidden),
    defeated: saved.defeated ?? hasDeadStatus
  };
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

async function pingParticipant(tracker, uuid) {
  if (!canvas?.ready || !canvas.scene) {
    ui.notifications.warn("Não há uma cena ativa para pingar este combatente.");
    return;
  }

  const combatant = await getMirrorCombatant(activeScene(), uuid);
  if (combatant && typeof tracker._onPingCombatant === "function") {
    const pinged = await tracker._onPingCombatant(combatant);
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

function getStatusIcons(actor) {
  const icons = new Map();
  const seenImages = new Set();
  for (const effect of actor?.effects ?? []) {
    if (effect.disabled || effect.isSuppressed || Number(effect.showIcon) === 0) continue;
    const img = effect.img;
    if (!img) continue;
    const key = effect.id ?? img;
    icons.set(key, { img, name: effect.name ?? "Efeito" });
    seenImages.add(img);
  }

  for (const statusId of actor?.statuses ?? []) {
    const status = CONFIG.statusEffects?.[statusId];
    const img = status?.img ?? status?.icon;
    if (!img || seenImages.has(img)) continue;
    const label = status.name ?? status.label ?? statusId;
    icons.set(statusId, { img, name: game.i18n.localize(label) });
    seenImages.add(img);
    if (icons.size >= 8) break;
  }
  return [...icons.values()].slice(0, 8);
}

async function toggleActed(scene, uuid) {
  if (!game.user?.isGM || !(scene.system.participantes ?? []).includes(uuid)) return;
  const current = scene.system.agiram ?? [];
  const hasActed = current.some(entry => entry.ator === uuid);
  const next = hasActed
    ? current.filter(entry => entry.ator !== uuid)
    : [...current, { ator: uuid, fase: scene.system.fase ?? "" }];
  await scene.update({ "system.agiram": next });
  scheduleTrackerRender();
}

async function toggleParticipantState(tracker, scene, uuid, key) {
  if (!game.user?.isGM || !["hidden", "defeated"].includes(key)) return;
  if (!(scene.system.participantes ?? []).includes(uuid)) return;

  // In native mode, let Foundry update the existing Combatant first, then copy
  // that final state into the Action Scene flags. In OP2 mode the flags are the
  // source of truth; do not manufacture or update a native Combat just for this.
  const combatant = await getMirrorCombatant(scene, uuid);
  const useNativeMirror = combatant && game.settings.get(MODULE_ID, "trackerMode") === "native";
  if (useNativeMirror && key === "hidden" && typeof tracker._onToggleHidden === "function") {
    await tracker._onToggleHidden(combatant);
    await saveMirrorCombatantState(scene, combatant);
  } else if (useNativeMirror && key === "defeated" && typeof tracker._onToggleDefeatedStatus === "function") {
    await tracker._onToggleDefeatedStatus(combatant);
    await saveMirrorCombatantState(scene, combatant);
  } else {
    const actor = resolveActor(uuid);
    const current = getParticipantState(scene, uuid, actor);
    const nextValue = !current[key];
    const states = foundry.utils.deepClone(scene.getFlag(MODULE_ID, "participantStates") ?? {});
    states[uuid] = { ...(states[uuid] ?? {}), [key]: nextValue };
    await scene.setFlag(MODULE_ID, "participantStates", states);
    const persisted = scene.getFlag(MODULE_ID, "participantStates")?.[uuid]?.[key];
    if (persisted !== nextValue) {
      throw new Error("O estado do participante não foi persistido na Cena de Ação.");
    }
  }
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

function prepareContext() {
  const scene = activeScene();
  if (!scene) return {
    hasScene: false, canControl: game.user.isGM, phases: [], sceneName: "", round: 0,
    currentPhaseLabel: "—", isLastPhase: false, dragHint: ""
  };

  const layout = phaseLayout(scene);
  const acted = scene.system.agiram ?? [];
  const actionsByActor = new Map();
  for (const action of acted) {
    const entries = actionsByActor.get(action.ator) ?? [];
    entries.push(action);
    actionsByActor.set(action.ator, entries);
  }
  const savedStates = scene.getFlag(MODULE_ID, "participantStates") ?? {};
  const phases = PHASES.map(phase => {
    const participants = layout.phases[phase.key].map(uuid => {
      const actor = resolveActor(uuid);
      if (!actor) return null;
      const state = getParticipantState(scene, uuid, actor, savedStates);
      if (!game.user.isGM && state.hidden) return null;
      const actions = actionsByActor.get(uuid) ?? [];
      const actionPhases = [...new Set(actions.map(entry => PHASE_LABELS[entry.fase]).filter(Boolean))];
      return {
        uuid,
        name: actor.name ?? "Participante",
        img: actor.img || "icons/svg/mystery-man.svg",
        status: state.defeated ? "Derrotado" : actions.length ? "Já agiu" : "Aguardando",
        statusDetail: actionPhases.join(", "),
        isActed: actions.length > 0,
        isHidden: state.hidden,
        isDefeated: state.defeated,
        effects: getStatusIcons(actor),
        canDrag: game.user.isGM,
        canControl: game.user.isGM,
        actedTitle: actions.length ? "Desmarcar como já agiu" : "Marcar como já agiu",
        hiddenTitle: state.hidden
          ? "Mostrar no Combat Tracker dos jogadores"
          : "Ocultar no Combat Tracker dos jogadores",
        defeatedTitle: state.defeated ? "Desmarcar como derrotado" : "Marcar como derrotado"
      };
    }).filter(Boolean);
    return {
      key: phase.key, label: phase.label, isCurrent: scene.system.fase === phase.key,
      count: participants.length, participants
    };
  });

  return {
    hasScene: true, canControl: game.user.isGM, sceneName: scene.name,
    round: scene.system.rodada,
    currentPhaseLabel: PHASE_LABELS[scene.system.fase] ?? "Fase não identificada",
    isLastPhase: scene.system.fase === "corpo", phases,
    dragHint: game.user.isGM ? "Arraste para mudar de fase. Use os ícones para marcar ação, ocultar dos jogadores, derrotar ou pingar participantes." : ""
  };
}

async function switchMode(tracker, mode) {
  if (!game.user?.isGM) {
    ui.notifications.warn("Somente o Mestre pode alternar o Combat Tracker.");
    return;
  }
  if (mode === "native") await syncCombatMirror({ force: true });
  if (mode === "op2") await importNativeParticipantStates();
  await game.settings.set(MODULE_ID, "trackerMode", mode);
  scheduleTrackerRender(0);
}

async function saveMove(scene, payload, targetPhase, targetIndex) {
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
  scheduleTrackerRender();
}

function parsePayload(event) {
  try {
    const value = JSON.parse(event.dataTransfer?.getData("text/plain") ?? "null");
    return value?.uuid && PHASE_LABELS[value.sourcePhase] ? value : null;
  } catch (_) { return null; }
}

export function registerTracker() {
  const NativeTracker = CONFIG.ui?.combat;
  if (!NativeTracker) {
    console.error(MODULE_ID + " | CONFIG.ui.combat indisponível; tracker original mantido.");
    return;
  }

  const parts = {
    header: {
      template: "modules/" + MODULE_ID + "/templates/header.hbs",
      classes: ["pat-op2-header-part"]
    },
    tracker: {
      template: "modules/" + MODULE_ID + "/templates/tracker.hbs",
      classes: ["pat-op2-round-part"],
      // A blank selector means the PART root itself is the scroll container.
      // ApplicationV2 owns and preserves this element's scroll position.
      scrollable: [""]
    },
    footer: {
      template: "modules/" + MODULE_ID + "/templates/footer.hbs",
      classes: ["pat-op2-footer-part"]
    }
  };

  class ParanormalActionCombatTracker extends NativeTracker {
    static get PARTS() { return op2Mode() ? parts : NativeTracker.PARTS; }
    async _prepareContext(options) {
      if (op2Mode()) return prepareContext();
      return super._prepareContext(options);
    }
    async _preparePartContext(partId, context, options) {
      // CombatTracker normally enriches each part with data from Combat/Combatant.
      // OP2 renders from the system's Action Scene instead, so pass its context
      // through unchanged and avoid invoking the native per-part preparation.
      if (op2Mode()) return context;
      return super._preparePartContext(partId, context, options);
    }
    async _onRender(context, options) {
      await super._onRender(context, options);
      this._syncOP2TabLayout();
      if (op2Mode()) {
        this.element?.querySelectorAll(".pat-native-mode-switch").forEach(el => el.remove());
        this._bindPATEvents();
      } else this._addModeButton();
    }
    _syncOP2TabLayout() {
      const root = this.element;
      if (!root) return;

      // Clean legacy classes once per root. Repeating a descendant query on
      // every render adds DOM work without providing an ongoing benefit.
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
          .forEach(part => {
            part.classList.remove(
              "pat-tracker-layout",
              "pat-tracker-header-part",
              "pat-tracker-body-part",
              "pat-tracker-footer-part"
            );
          });
      }

      // Only the active Combat sidebar tab receives the flex layout. Inactive
      // tabs retain Foundry's native display/visibility behavior.
      const enabled = op2Mode() && this.active && !this.isPopout;
      root.classList.toggle("pat-op2-layout", enabled);
    }
    _onActivate() {
      super._onActivate();
      this._syncOP2TabLayout();
    }
    _onDeactivate() {
      super._onDeactivate();
      // Re-run the cleanup after Foundry changes the active tab state.
      this._syncOP2TabLayout();
    }
    _bindPATEvents() {
      const root = this.element;
      if (!root || BOUND.has(root)) return;
      BOUND.add(root);

      root.addEventListener("click", async event => {
        const button = event.target instanceof Element ? event.target.closest("[data-pat-action]") : null;
        if (!button) return;
        event.preventDefault();
        const action = button.dataset.patAction;
        if (action === "switch-native") {
          if (!game.user.isGM) return;
          return switchMode(this, "native");
        }
        if (action === "advance") {
          if (!game.user.isGM) return;
          const scene = activeScene();
          if (!scene) return;
          if (typeof game.op2?.avancarCena !== "function") {
            ui.notifications.error("A função de avanço da Cena de Ação não está disponível. Verifique se o sistema Ordem Paranormal 2 está carregado.");
            return;
          }
          await game.op2.avancarCena(scene);
          scheduleTrackerRender(0);
          return;
        }
        const uuid = button.dataset.participantUuid;
        if (action === "ping") {
          if (uuid) {
            try {
              await pingParticipant(this, uuid);
            } catch (error) {
              console.error(MODULE_ID + " | falha ao pingar combatente", { uuid, error });
              ui.notifications.error("Paranormal Action Tracker: não foi possível pingar este combatente.");
            }
          }
          return;
        }
        const scene = activeScene();
        if (!game.user.isGM || !scene || !uuid) return;
        if (action === "toggle-acted") return toggleActed(scene, uuid);
        if (action === "toggle-hidden" || action === "toggle-defeated") {
          try {
            await toggleParticipantState(this, scene, uuid, action === "toggle-hidden" ? "hidden" : "defeated");
          } catch (error) {
            console.error(MODULE_ID + " | falha ao alterar estado do participante", { action, uuid, error });
            ui.notifications.error("Paranormal Action Tracker: não foi possível alterar esse estado. Consulte o console.");
          }
          return;
        }
      });

      root.addEventListener("dragstart", event => {
        const row = event.target instanceof Element ? event.target.closest("[data-pat-participant]") : null;
        if (!row || event.target instanceof Element && event.target.closest(".pat-combatant-control")) return;
        if (!game.user.isGM || !event.dataTransfer) return;
        event.dataTransfer.setData("text/plain", JSON.stringify({
          uuid: row.dataset.participantUuid,
          sourcePhase: row.closest("[data-pat-phase]")?.dataset.patPhase,
          copy: event.ctrlKey
        }));
        event.dataTransfer.effectAllowed = "move";
        row.classList.add("is-dragging");
      });
      root.addEventListener("dragend", () => root.querySelectorAll(".is-dragging, .is-drop-target").forEach(el => el.classList.remove("is-dragging", "is-drop-target")));
      root.addEventListener("dragover", event => {
        const zone = event.target instanceof Element ? event.target.closest("[data-pat-drop-phase]") : null;
        if (!zone || !game.user.isGM) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        zone.classList.add("is-drop-target");
      });
      root.addEventListener("dragleave", event => {
        const zone = event.target instanceof Element ? event.target.closest("[data-pat-drop-phase]") : null;
        if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove("is-drop-target");
      });
      root.addEventListener("drop", async event => {
        const zone = event.target instanceof Element ? event.target.closest("[data-pat-drop-phase]") : null;
        if (!zone || !game.user.isGM) return;
        event.preventDefault();
        zone.classList.remove("is-drop-target");
        const payload = parsePayload(event);
        if (!payload) return;
        const targetPhase = zone.dataset.patDropPhase;
        const rows = [...zone.querySelectorAll("[data-pat-participant]")];
        const targetRow = event.target instanceof Element ? event.target.closest("[data-pat-participant]") : null;
        let index = targetRow ? rows.indexOf(targetRow) : rows.length;
        if (targetRow && payload.sourcePhase === targetPhase) {
          const sourceIndex = rows.findIndex(row => row.dataset.participantUuid === payload.uuid);
          if (!payload.copy && sourceIndex >= 0 && sourceIndex < index) index -= 1;
        }
        const scene = activeScene();
        if (scene) await saveMove(scene, payload, targetPhase, index);
      });
    }
    _addModeButton() {
      const root = this.element;
      if (!root) return;
      if (!game.user?.isGM) return;
      const host = root.querySelector(".window-content") ?? root;
      if (host.querySelector(":scope > .pat-native-mode-switch")) return;
      const wrapper = document.createElement("div");
      wrapper.className = "pat-native-mode-switch";
      wrapper.innerHTML = "<span>Espelho da Cena de Ação OP2 · edite participantes no tracker OP2</span><button type='button' class='pat-switch-button'>Abrir OP2 Tracker</button>";
      host.prepend(wrapper);
      wrapper.querySelector("button")?.addEventListener("click", async event => {
        event.preventDefault();
        if (!game.user?.isGM) return;
        await switchMode(this, "op2");
      });
    }
  }

  CONFIG.ui.combat = ParanormalActionCombatTracker;

  const sceneRenderFields = [
    "name", "system.ativa", "system.tipo", "system.rodada", "system.fase",
    "system.participantes", "system.agiram",
    `flags.${MODULE_ID}.phaseLayout`, `flags.${MODULE_ID}.participantStates`
  ];
  Hooks.on("updateActor", (actor, changes) => {
    if (actor?.type === "cena-acao") {
      if (hasAnyChange(changes, ["system.ativa", "system.tipo"])) invalidateActiveSceneCache();
      else if (hasAnyChange(changes, ["system.participantes"])) participantReferenceCache = null;

      const scene = activeScene();
      if (scene?.uuid === actor.uuid && hasAnyChange(changes, sceneRenderFields)) scheduleTrackerRender();
      return;
    }

    const scene = activeScene();
    if (!isParticipantDocument(actor, scene)) return;
    if (!relevantParticipantActorUpdate(changes)) return;
    scheduleTrackerRender();
    void syncCombatMirror();
  });

  const refreshParticipantEffect = effect => {
    if (isParticipantDocument(effect, activeScene())) scheduleTrackerRender();
  };
  const updateParticipantEffect = (effect, changes) => {
    // Ignore duration/expiry bookkeeping updates; they do not change displayed
    // effect icons. Re-render only when the effect's visible presentation changes.
    if (!hasAnyChange(changes, ["name", "img", "disabled", "showIcon", "flags.core.statusId"])) return;
    refreshParticipantEffect(effect);
  };
  Hooks.on("createActiveEffect", refreshParticipantEffect);
  Hooks.on("updateActiveEffect", updateParticipantEffect);
  Hooks.on("deleteActiveEffect", refreshParticipantEffect);

  Hooks.on("updateToken", (tokenDocument, changes) => {
    if (!relevantTokenUpdate(changes)) return;
    if (isParticipantDocument(tokenDocument, activeScene())) scheduleTrackerRender();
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
  Hooks.on("updateSetting", setting => {
    const key = setting?.key ?? setting?.id;
    if (key === `${MODULE_ID}.trackerMode`) scheduleTrackerRender(0);
  });
  console.log(MODULE_ID + " | Combat Tracker alternativo registrado");
}