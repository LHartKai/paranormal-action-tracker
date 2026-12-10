import fs from "node:fs";
const read = path => fs.readFileSync(path, "utf8");
const tracker = read("scripts/tracker.mjs");
const mirror = read("scripts/combat-mirror.mjs");
const css = read("styles/tracker.css");
const template = read("templates/tracker.hbs");
const header = read("templates/header.hbs");
const footer = read("templates/footer.hbs");
const stateStore = read("scripts/participant-states.mjs");
const main = read("scripts/main.mjs");
const readme = read("README.md");
const manifest = JSON.parse(read("module.json"));

const checks = [
  [tracker.includes("scheduleTrackerRender") && tracker.includes("clearTimeout"), "tracker refreshes are coalesced"],
  [tracker.includes("if (!relevantTokenUpdate(changes)) return;"), "irrelevant token updates are ignored"],
  [tracker.includes("isParticipantDocument(effect, activeScene())"), "effect hooks are scoped to participants"],
  [tracker.includes("participantReferences(scene)"), "participant document lookups are cached"],
  [mirror.includes("if (Object.keys(changes).length > 1) update.push(changes)"), "Combatant updates are sparse"],
  [mirror.includes("installMirrorTurnEventGuard") && mirror.includes('source === "action-scene-mirror"') && mirror.includes("prototype._manageTurnEvents = guarded"), "native turn lifecycle is bypassed only for OP2 mirror combats"],
  [mirror.includes('await combat.createEmbeddedDocuments(') && mirror.includes('"Combatant"') && !mirror.slice(mirror.indexOf("async function createMirror"), mirror.indexOf("async function findMirror")).includes("combatants:"), "mirror Combatants are created after the parent Combat"],
  [mirror.includes("hasRelevantSceneChange(changes)"), "mirror sync ignores unrelated Action Scene updates"],
  [!mirror.slice(mirror.indexOf("export async function getMirrorCombatant"), mirror.indexOf("export async function saveMirrorCombatantState")).includes("syncCombatMirror"), "participant state lookup does not trigger full mirror sync"],
  [tracker.includes('action === "ping"') && tracker.includes("canvas.ping(token.center)"), "combatant ping uses native Canvas ping"],
  [template.includes('data-pat-action="ping"') && template.includes("fa-bullseye"), "ping button is present on participant rows"],
  [tracker.includes("if (!game.user.isGM && state.hidden) return null;"), "hidden participant entries are filtered for players"],
  [tracker.includes('const updatedScene = await scene.setFlag(MODULE_ID, "participantStates", states)') && tracker.includes("readParticipantState(persistedStates, uuid)"), "participant state is verified using the UUID-safe reader"],
  [stateStore.includes('"%2E"') && stateStore.includes("participantStateFlagKey") && stateStore.includes("readLegacyPath"), "participant UUIDs use dot-safe keys with legacy migration support"],
  [tracker.includes("await combatant.update({ hidden: nextValue })") && tracker.includes("await combatant.update({ defeated: nextValue })") && tracker.includes("await scene.setFlag(MODULE_ID, \"participantStates\", states)") && tracker.includes('tokenDocument.update({ hidden: nextValue })') && tracker.includes("persistActionSceneStateFromCombatant(combatant, \"hidden\", nextHidden)"), "Action Scene and native token/Combatant states are synchronized in both directions"],
  [css.includes(".pat-combatant.is-hidden"), "hidden participants have a clear GM visual state"],
  [css.includes(".pat-combat-header-menu") && css.includes(".pat-combatant-context-menu") && css.includes("max-height: calc(100vh - 1rem)") && css.includes("max-width: min(18rem, calc(100vw - 1rem))"), "both combat context menus are constrained to the viewport"],
  [tracker.includes('new Intl.Collator("pt-BR"') && tracker.includes("ACTOR_NAME_COLLATOR.compare(a.name, b.name)"), "participants are sorted alphabetically per phase"],
  [tracker.includes("super._getEntryContextOptions?.()") && tracker.includes("super._getCombatContextOptions?.()"), "Foundry native combatant and combat context menus are retained"],
  [template.includes('class="pat-combatant combatant') && template.includes('data-combatant-id="{{participant.combatantId}}"'), "OP2 rows expose native Combatant identity to Foundry context menus"],
  [tracker.includes("static get PARTS()") && tracker.includes("isOP2TrackerView() ? op2Parts : NativeTracker.PARTS") && tracker.includes('scrollable: [""]'), "global OP2 view uses the original v0.3.13 three-part layout and scroll container"],
  [tracker.includes('this._addModeButton()') && tracker.includes('className = "pat-native-mode-switch"') && tracker.includes('Abrir OP2 Tracker'), "native Combat Tracker restores the v0.3.13 button to open the OP2 tracker"],
  [main.includes('default: "op2"') && main.includes('scope: "world"'), "Paranormal Tracker is the default world-wide view for all users"],
  [tracker.includes('Hooks.on("updateSetting"') && tracker.includes('${MODULE_ID}.trackerView'), "all connected clients re-render when the GM changes the world-wide tracker view"],
  [tracker.includes("const scene = activeScene();") && tracker.includes("prepareContext(scene, mirror)") && tracker.includes("prepareNativeCombatContext(nativeCombat)") && tracker.includes("prepareContext(null, null)"), "OP2 view prioritizes Action Scenes, adapts native Combats, and shows empty state only when neither exists"],
  [tracker.includes('host.prepend(wrapper)') && tracker.includes('className = "pat-native-mode-switch"'), "native-mode switch is restored at the top of the normal Combat Tracker, matching v0.3.13"],
  [tracker.includes("function viewedCombatFor(tracker)") && tracker.includes("ui?.combat?.viewed") && tracker.includes("game?.combat"), "tracker mode actions resolve the currently viewed Combat with initialization fallbacks"],
  [tracker.includes("function trackerPresentationForCombat(combat)") && tracker.indexOf('getFlag?.(MODULE_ID, "trackerPresentation")') < tracker.indexOf("if (isMirrorCombat(combat)) return \"op2\";") && tracker.includes('setFlag(MODULE_ID, "trackerPresentation", mode)'), "each Combat stores whether it uses the native or OP2 tracker"],
  [tracker.includes("async _onCombatCycle(event, target)") && tracker.includes("this._patDisplayedCombat = combat ?? viewedCombatFor(this)"), "native Combat cycle actions keep the OP2 selector's displayed Combat synchronized"],
  [tracker.includes("tracker?._patDisplayedCombat") && tracker.includes("trackerPresentationForCombat(selected) === \"op2\"") && tracker.includes("game.settings.get(MODULE_ID, \"trackerView\")"), "each client resolves the selected Combat's saved presentation without requiring GM permission to edit world settings"],
  [tracker.includes("if (targetCombat)") && tracker.includes("await markAsImprovisedCombat(targetCombat)") && tracker.includes('setFlag(MODULE_ID, "trackerPresentation", mode)') && tracker.includes("const selectedMirrorCombat = isMirrorCombat(displayedCombat) ? displayedCombat : null"), "direct Padrão/OP2 switches persist the selected Combat's tracker assignment"],
  [tracker.includes("const combatTab = [...(tracker.element?.querySelectorAll('[data-pat-action=\"activate-combat\"]')") && tracker.includes("await tracker._onCombatCycle(cycleEvent, combatTab)") && tracker.includes("viewedCombat?.id !== targetCombat.id"), "Padrão selects the currently displayed mirror through Foundry's native Combat cycle before rendering the native tracker"],
  [tracker.includes("function combatsForTracker(tracker)") && tracker.includes("game.combats?.contents") && tracker.includes("tracker?.combats") && tracker.includes("if (game.user?.isGM)"), "the OP2 selector adds all world Combats for the GM and preserves the native permission-filtered list for players"],
  [header.includes('class="pat-combat-selector-row"') && header.indexOf('class="pat-combat-selector-row"') > header.indexOf('class="pat-header-top"') && css.includes(".pat-combat-selector-row"), "Combat selector is moved into a dedicated row below the top header controls"],
  [tracker.includes("function participantTokenDocuments(uuid, actor = null)") && tracker.includes('tokenDocument.update({ hidden: nextValue })') && tracker.includes("persistActionSceneStateFromCombatant"), "hiding a participant updates actual TokenDocuments and stays synchronized from either tracker"],
  [tracker.includes("async _onToggleHidden(combatant)") && tracker.includes("super._onToggleHidden(combatant)") && tracker.includes("tokenDocument.update({ hidden: nextHidden })"), "native Foundry Hide button also hides the represented TokenDocument"],
  [tracker.includes("async _onToggleDefeatedStatus(combatant)") && tracker.includes("super._onToggleDefeatedStatus(combatant)") && tracker.includes("defeatedStatusId()") && tracker.includes("CONFIG.specialStatusEffects?.DEFEATED"), "native Foundry Defeated action applies the configured defeated status to the token"],
  [mirror.includes("CONFIG.specialStatusEffects?.DEFEATED ?? \"dead\"") && tracker.includes("actor?.statuses") && tracker.includes("actorHasDefeatedStatus"), "initial and subsequent defeated state checks use Foundry's configured special status ID"],
  [tracker.includes("async function persistActionSceneStateFromCombatant") && tracker.includes('persistActionSceneStateFromCombatant(combatant, "defeated", defeated)'), "native hide/defeated actions update the corresponding Action Scene participant state"],
  [css.includes(".pat-combatant.is-defeated .pat-combatant-name") && css.includes("#d4545b"), "defeated participant names are shown in red like the native tracker"],
  [tracker.includes("function activePhaseCombatantIds(combat)") && tracker.includes("phaseLayout(scene).phases[phase]") && tracker.includes("layout.phases[currentPhase]"), "turn-marker participants are derived from the active OP2 phase"],
  [tracker.includes("function refreshActivePhaseTurnMarkers(combat") && tracker.includes("token._refreshTurnMarker?.()") && tracker.includes('Object.defineProperty(encounters, "viewed"') && tracker.includes("phaseCombatantIds.has(combatant.id)") && !tracker.includes('Object.defineProperty(combat, "active"'), "Foundry native turn markers use the viewed Combat and are refreshed for every token in the active OP2 phase without mutating active state"],
  [tracker.includes("function refreshFoundryNativeTurnMarkers(combat") && tracker.includes("refreshFoundryNativeTurnMarkers(this._patDisplayedCombat ?? combat)"), "leaving the OP2 tracker restores Foundry's native single-combatant turn markers"],
  [tracker.includes('Hooks.on("canvasReady"') && tracker.includes("refreshActivePhaseTurnMarkers(combat)"), "phase turn markers refresh once canvas tokens are available"],
  [tracker.includes("Match v0.3.13: always offer the return button in native mode.") && tracker.includes("this._addModeButton();"), "native-mode return button is not conditional on an active/viewed mirrored Combat"],
  [tracker.includes('await setCombatTrackerMode(null, "op2", this)') && tracker.includes("global view switch") && !tracker.slice(tracker.indexOf("_addModeButton() {"), tracker.indexOf("\n    }\n  }", tracker.indexOf("_addModeButton() {"))).includes("activeScene()"), "native-mode return button opens OP2 without requiring an active Action Scene"],
  [tracker.includes("targetCombat.activate()") && tracker.includes("targetCombat.combatants?.size"), "switching to the native tracker activates the synced mirror so its participants are displayed"],
  [tracker.includes('new ContextMenu(') && tracker.includes('relative: "cursor"') && tracker.includes('fixed: true') && tracker.includes('eventName: "contextmenu"'), "participant context menu uses fixed cursor positioning outside the sidebar"],
  [tracker.includes('menu.element?.classList.add("pat-combatant-context-menu")') && tracker.includes('constrainContextMenuToViewport('), "participant context menu is clamped after Foundry finishes rendering it"],
  [tracker.includes('constrainContextMenuToViewport(') && tracker.includes('this._patCombatHeaderMenu.element?.classList.add("pat-combat-header-menu")'), "header context menu is clamped after Foundry finishes rendering it"],
  [tracker.includes('data-pat-action="switch-native"') === false && tracker.includes('action === "switch-native"'), "OP2 header switch returns the current Combat to native mode"],
  [!tracker.includes("pat-op2-injected-header") && !tracker.includes("pat-op2-injected-view"), "OP2 content no longer replaces or injects into the native CombatTracker header and parts"],
  [header.includes('class="pat-header"') && header.includes("pat-brand-mark") && header.includes("pat-round-panel"), "original OP2 header branding, round and phase layout are retained"],
  [header.includes('data-action="trackerSettings"') && header.includes('data-action="createCombat"'), "native Combat Tracker Settings and Create Combat actions are added to the OP2 header"],
  [header.includes('data-pat-action="switch-native"') && tracker.includes('if (action === "switch-native")') && tracker.includes('setCombatTrackerMode(null, "native", this, event)'), "OP2 header Padrão button switches the global view without requiring a Combat"],
  [header.includes('data-pat-action="combat-menu"') && tracker.includes("new ContextMenu(") && tracker.includes("this._getCombatContextOptions()"), "three-dot button opens a Foundry ContextMenu with native Combat actions"],
  [tracker.includes('".pat-combat-menu-trigger"') && tracker.includes("fixed: true") && tracker.includes('relative: "target"') && tracker.includes("await this._patCombatHeaderMenu.render(button)"), "combat context menu is bound to the three-dot trigger and uses fixed viewport positioning"],
  [tracker.includes("const op2 = isOP2TrackerView(viewed)") && tracker.includes('setCombatTrackerMode(null, op2 ? "native" : "op2", this, event)'), "combat context options toggle the global tracker view"],
  [header.includes('class="pat-combat-tabs"') && tracker.includes("combatsForTracker(this).map((entry, index)") && tracker.includes('action === "activate-combat"') && tracker.includes('"Foundry · "') && tracker.includes('"OP2 · "'), "OP2 header lists all available native and mirrored Combats and can switch between them"],
  [tracker.includes("await this._onCombatCycle(event, button)") && tracker.includes("await linkedScene.view()") && tracker.includes("trackerPresentationForCombat(nextCombat)") && !tracker.slice(tracker.indexOf('if (action === "activate-combat")'),tracker.indexOf('if (action === "combat-menu")')).includes('game.settings.set(MODULE_ID, "trackerView", nextMode)'), "combat navigation selects the Combat and automatically chooses its assigned tracker"],
  [tracker.includes('this._patCombatHeaderMenu.element?.classList.add("pat-combat-header-menu")') && !tracker.includes('classes: ["pat-combat-header-menu"]'), "viewport menu sizing is applied to the rendered ContextMenu element"],
  [main.includes('game.settings.register(MODULE_ID, "trackerView"') && main.includes('scope: "world"') && tracker.includes('game.settings.set(MODULE_ID, "trackerView", mode)'), "tracker view is a world-wide setting shared by all players"],
  [!mirror.slice(mirror.indexOf("async function createMirror"), mirror.indexOf("async function findMirror")).includes("scene:") && mirror.includes("sceneLinkChoiceMade"), "OP2 mirrors are unlinked by default and allow native scene linking"],
  [mirror.includes("await combat.update({ scene: null })") && mirror.includes('combat.setFlag(MODULE_ID, "sceneLinkChoiceMade", true)'), "legacy auto-linked mirrors are migrated once to unlinked Combats"],
  [!mirror.includes('compare("initiative", 0)') && !mirror.includes('combat.name !== scene.name'), "native Reset Initiative and Edit Name are not overwritten by mirror sync"],
  [!mirror.includes('trackerMode: "op2"') && !mirror.includes('await combat.setFlag(MODULE_ID, "trackerMode", "native")'), "Action Scene mirrors no longer store per-Combat tracker preferences"],
  [tracker.includes("function isOP2TrackerView(combat = null)") && tracker.includes("trackerPresentationForCombat(selected)") && tracker.includes("trackerViewMode() === \"op2\"") && tracker.includes("function prepareContext(scene, combat)") && tracker.includes("if (!scene) return"), "OP2 view and its empty state work independently of an active Action Scene"],
  [tracker.includes("const selectedMirrorCombat = isMirrorCombat(displayedCombat) ? displayedCombat : null") && tracker.includes("actionSceneForCombat(selectedMirrorCombat) ?? activeScene()") && tracker.includes("await importNativeParticipantStates(scene)") && mirror.includes("importNativeParticipantStates(scene = activeActionScene())"), "tracker switching targets the Scene linked to the selected mirror rather than an unrelated active Action Scene"],
  [tracker.includes("function isOP2TrackerView(combat = null)") && tracker.includes("tracker?._patDisplayedCombat") && tracker.includes("trackerPresentationForCombat(selected) === \"op2\"") && !tracker.slice(tracker.indexOf('if (action === "activate-combat")'),tracker.indexOf('if (action === "combat-menu")')).includes("game.settings.set"), "players can switch to a Combat's assigned tracker without writing world settings"],
  [tracker.includes("const selectedIndependentCombat = displayedCombat && !isMirrorCombat(displayedCombat)") && tracker.includes("const selectedMirrorCombat = isMirrorCombat(displayedCombat) ? displayedCombat : null") && tracker.includes("actionSceneForCombat(selectedMirrorCombat) ?? activeScene()") && tracker.includes("const renderedCombat = targetCombat ?? viewedCombatFor(tracker)") && tracker.includes("tracker._patDisplayedCombat = renderedCombat"), "switching tracker modes preserves a selected improvised Combat even when an unrelated Action Scene is active"],
  [mirror.includes('Hooks.on("deleteCombat"') && mirror.includes("endActionSceneForDeletedMirror(combat)") && mirror.includes("game.op2?.encerrarCenaAcao") && mirror.includes('combat?.getFlag?.(MODULE_ID, "source") !== "action-scene-mirror"'), "End Combat closes only an Action Scene linked to an OP2 mirror"],
  [mirror.includes("function installMirrorEndCombatSceneSync()") && mirror.includes("prototype.endCombat = wrapped") && mirror.includes("await closeLinkedActionScene(scene)") && mirror.includes("hadCombatants && isEmpty"), "native Foundry End Combat also closes the linked Action Scene after an accepted end"],
  [mirror.includes("export async function endActionSceneCombat(scene)") && mirror.includes("await mirror.endCombat()") && mirror.includes("const hasBeenEmptied") && mirror.includes("await closeLinkedActionScene(scene)"), "OP2 End Combat keeps Foundry's confirmation and closes the linked Scene after the Combat is actually emptied or deleted"],
  [mirror.includes("const endingActionScenes = new WeakMap()") && mirror.includes("endingActionScenes.get(scene)") && mirror.includes("endingActionScenes.set(scene, closing)") && mirror.includes("await closeLinkedActionScene(scene)"), "linked Action Scene closure is idempotent across native deleteCombat and OP2 End Combat paths"],
  [tracker.includes("viewingIndependentCombat") && tracker.includes("endActionSceneCombat(scene)") && tracker.includes("const endLinkedScene = Boolean(scene && !viewingIndependentCombat"), "End Combat only redirects to an Action Scene when the selected Combat is its OP2 mirror"],
  [tracker.includes("function nativeCombatForTracker(tracker)") && tracker.includes("function prepareNativeCombatContext(combat)") && tracker.includes("combat?.turns") && tracker.includes("combat?.combatants"), "native Combat turns and Combatants are adapted into the Paranormal Tracker context"],
  [tracker.includes('getFlag?.(MODULE_ID, "improvisedPhaseLayout")') && tracker.includes('setFlag(MODULE_ID, "improvisedPhaseLayout"') && tracker.includes('PHASES.flatMap(phase => phases[phase.key])'), "improvised Combat phase assignments persist on the native Combat and new entrants join Geral"],
  [tracker.includes('setFlag(MODULE_ID, "improvisedActed"') && tracker.includes("toggleNativeCombatActed(combat, combatantId)"), "improvised Combat acted markers persist per native Combatant and round"],
  [tracker.includes("async function startNativeCombat(combat)") && tracker.includes("combat.startCombat()") && tracker.includes("async function advanceNativeCombatPhase(combat)") && tracker.includes("combat.nextRound()"), "improvised Combats use the Foundry Start Combat and Next Round lifecycle"],
  [tracker.includes("saveNativeCombatMove(nativeCombat, payload.uuid, targetPhase, index)") && tracker.includes('root.addEventListener("drop"'), "improvised Combatants can be dragged between OP2 phases"],
  [tracker.includes("function nativeCombatantOrder(combat)") && tracker.includes("const unrolled = [...(combat?.combatants ?? [])]") && tracker.includes("return [...sortedTurns, ...unrolled]"), "unrolled native Combatants remain visible beside the initiative order"],
  [tracker.includes('root.addEventListener("pointerdown"') && tracker.includes("this._onCombatantMouseDown?.(event, row)") && tracker.includes("this._onCombatantHoverIn?.(event)"), "native Combatant row click and hover interactions are preserved in OP2 view"],
  [tracker.includes('action === "remove-native"') && tracker.includes('deleteEmbeddedDocuments("Combatant", [combatantId])') && template.includes('data-pat-action="remove-native"'), "improvised Combatants can be removed individually with confirmation"],
  [tracker.includes('setFlag(MODULE_ID, "improvisedPhaseRound"') && tracker.includes("phaseRound === layout.round"), "improvised phase progression resets when the native Combat round changes"],
  [tracker.includes('action === "advance-native"') && tracker.includes('action === "start-native"') && tracker.includes('action === "toggle-acted"'), "native improvised phase, round, and acted controls are wired"],
  [template.includes('data-pat-drop-phase="{{phase.key}}"') && template.includes('data-pat-action="toggle-acted"') && template.includes('data-pat-action="remove-native"'), "improvised Combat rows support phase drag/drop, acted markers, and removal"],
  [tracker.includes('label: "Mover para " + phase.label') && tracker.includes("nativeCombatPhaseLayout(combat).phases[phase.key].length"), "native Combat context menu can move combatants between the three phases"],
  [tracker.includes('Hooks.on("createCombat"') && tracker.includes('Hooks.on("updateCombatant"') && tracker.includes("refreshIfDisplayedCombat") && tracker.includes("refreshActivePhaseTurnMarkers(combatant?.parent)"), "improvised tracker refreshes as Combatants are created, changed, removed, and phase markers need to move"],
  [tracker.includes('Hooks.on("createCombat", combat =>') && tracker.includes("_patCreateImprovisedPending") && tracker.includes("markAsImprovisedCombat(combat)"), "Combats created from the OP2 plus button are classified as improvised OP2 encounters and shown in the selector"],
  [tracker.includes('row?.dataset.patSource === "native-combat"') && tracker.includes("this._onToggleHidden") && tracker.includes("this._onToggleDefeatedStatus"), "native Combatant hidden and defeated controls use Foundry's native handlers"],
  [template.includes('data-pat-source="{{#if @root.isNativeCombat}}native-combat{{else}}action-scene{{/if}}"') && template.includes("pat-initiative-badge") && template.includes('data-pat-action="toggle-hidden"'), "native Combatants render initiative, status and native controls in the OP2 layout"],
  [template.includes("@root.isNativeCombat") && header.includes("{{#if isNativeCombat}}") && footer.includes("advance-native") && footer.includes("start-native"), "native Combat layout shows round, phase, Start Combat, and phase/round advancement controls"],
  [template.includes("data-pat-participant") && template.includes('data-participant-uuid="{{participant.uuid}}"'), "participant rows expose stable UUIDs to the context menu"],
  [!css.includes(".pat-tracker-layout") && !css.includes("pat-tracker-scroll"), "obsolete layout selectors stay removed"],
  [manifest.id === "paranormal-action-tracker", "manifest module ID is correct"],
  [/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version), "manifest version is valid semantic version"],
  [manifest.esmodules?.includes("scripts/main.mjs") && manifest.styles?.includes("styles/tracker.css"), "manifest references existing entry points"],
  [Boolean(manifest.manifest && manifest.download), "manifest and download URLs are configured"],
  [!/(Tabbed Foundry|tabbed-foundry|_tabbedApps|trackerInstances)/i.test([tracker, mirror, main, readme].join("\n")), "tracker has no Tabbed Foundry integration or references"]
];

let failures = 0;
for (const [passed, label] of checks) {
  console.log((passed ? "PASS" : "FAIL") + ": " + label);
  if (!passed) failures++;
}
if (failures) {
  console.error(failures + " validation check(s) failed.");
  process.exit(1);
}
console.log("All " + checks.length + " module validation checks passed.");
