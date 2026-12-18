import { registerTracker } from "./tracker.mjs";
import { registerCombatMirror } from "./combat-mirror.mjs";
import {
  registerSettingsPresentation,
  openActionSceneSettings,
  openPursuitSettings,
  openStealthSettings
} from "./settings-ui.mjs";

const MODULE_ID = "paranormal-action-tracker";

function addCombatTrackerSettingsShortcuts(application, element) {
  const CombatTrackerConfig = foundry.applications.apps?.CombatTrackerConfig;
  const isCombatTrackerConfig = application?.constructor?.name === "CombatTrackerConfig" ||
    (typeof CombatTrackerConfig === "function" && application instanceof CombatTrackerConfig);
  if (!isCombatTrackerConfig || !game.user?.isGM) return;

  const root = application?.element instanceof HTMLElement
    ? application.element
    : element instanceof HTMLElement
      ? element
      : null;
  if (!root || root.querySelector(".pat-combat-tracker-settings-shortcuts")) return;

  // CombatTrackerConfig is an ApplicationV2 with a scrollable body part and
  // a separate footer. Insert the module links into the body's declared
  // scrollable target, not beside the fixed "Save Tracker Settings" footer.
  const parts = application?.constructor?.PARTS ?? {};
  const scrollablePart = Object.entries(parts).find(([, config]) =>
    Array.isArray(config?.scrollable) && config.scrollable.length
  );
  const partId = scrollablePart?.[0] ?? "body";
  const part = root.querySelector('[data-application-part="' + partId + '"]');
  const selectors = scrollablePart?.[1]?.scrollable ?? [];
  let scrollContainer = null;

  for (const selector of selectors) {
    if (typeof selector !== "string") continue;
    if (!selector.trim()) {
      scrollContainer = part;
    } else if (part) {
      try {
        scrollContainer = part.matches(selector) ? part : part.querySelector(selector);
      } catch (error) {
        console.warn(MODULE_ID + " | seletor de rolagem inválido nas partes do CombatTrackerConfig.", {
          selector,
          error
        });
      }
    }
    if (scrollContainer) break;
  }

  if (!scrollContainer && part) {
    scrollContainer = part.querySelector(".scrollable, [data-scrollable]") ?? part;
  }
  if (!scrollContainer) {
    const form = application?.form ?? root.querySelector("form");
    scrollContainer = form?.querySelector(".scrollable, .form-fields, .form-body") ??
      root.querySelector(".window-content .scrollable");
  }
  if (!scrollContainer) {
    console.warn(MODULE_ID + " | não foi encontrado o corpo rolável do CombatTrackerConfig; os atalhos não foram inseridos.");
    return;
  }

  const section = document.createElement("section");
  section.className = "pat-combat-tracker-settings-shortcuts";

  const heading = document.createElement("h3");
  heading.textContent = "PARANORMAL ACTION TRACKER";
  const description = document.createElement("p");
  description.textContent = "Acessos rápidos às configurações específicas dos trackers.";
  const actions = document.createElement("div");
  actions.className = "pat-combat-tracker-settings-shortcuts__actions";

  const createButton = (label, icon, callback) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "pat-combat-tracker-settings-shortcut";
    button.innerHTML = '<i class="' + icon + '" aria-hidden="true"></i><span>' + label + "</span>";
    button.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      void Promise.resolve(callback()).catch(error => {
        console.error(MODULE_ID + " | não foi possível abrir as configurações do tracker.", error);
        ui.notifications.error("Paranormal Action Tracker: não foi possível abrir as configurações.");
      });
    });
    return button;
  };

  actions.append(
    createButton("Configurações de Cenas de Ação", "fa-solid fa-folder-open", openActionSceneSettings),
    createButton("Configurações de Perseguição", "fa-solid fa-route", openPursuitSettings),
    createButton("Configurações de Furtividade", "fa-solid fa-user-secret", openStealthSettings)
  );
  section.append(heading, description, actions);
  scrollContainer.append(section);
}
Hooks.on("renderApplicationV2", addCombatTrackerSettingsShortcuts);

Hooks.once("init", () => {
  // The GM selects one tracker view for the whole world. This is deliberately
  // independent from Combat documents and from whether an Action Scene is active.
  game.settings.register(MODULE_ID, "trackerView", {
    name: "Modo do Combat Tracker",
    hint: "O Mestre escolhe entre o Combat Tracker padrão e o Paranormal Tracker para todos os jogadores. A alternância continua disponível mesmo sem uma Cena de Ação ativa.",
    scope: "world",
    config: false,
    type: String,
    default: "op2",
    choices: {
      op2: "Paranormal Tracker",
      native: "Foundry — Padrão"
    }
  });


  const dispositionChoices = { allies: "Aliados", enemies: "Inimigos" };
  const stealthDispositionSettings = [
    ["stealthDispositionFriendly", "Friendly", "allies"],
    ["stealthDispositionNeutral", "Neutral", "allies"],
    ["stealthDispositionSecret", "Secret", "allies"],
    ["stealthDispositionHostile", "Hostile", "enemies"]
  ];
  for (const [key, name, fallback] of stealthDispositionSettings) {
    game.settings.register(MODULE_ID, key, {
      name,
      hint: "Fase inicial para Tokens com esta disposição quando não há uma Cena de Ação de Furtividade ativa.",
      scope: "world",
      config: false,
      type: String,
      default: fallback,
      choices: dispositionChoices
    });
  }

  game.settings.register(MODULE_ID, "pursuitSortOrder", {
    name: "Ordenação da Perseguição",
    hint: "Define como os participantes são ordenados no Tracker de Perseguição. A ordenação por Avanços é atualizada no início da rodada.",
    scope: "world",
    config: false,
    type: String,
    default: "advances",
    choices: {
      initiative: "Rolagem de Iniciativa",
      advances: "Maior número de Avanços",
      alphabetical: "Ordem alfabética",
      narrative: "Narrativa"
    },
    onChange: value => Hooks.callAll(MODULE_ID + ".pursuitSortOrderChanged", value)
  });

  game.settings.register(MODULE_ID, "stealthSortOrder", {
    name: "Ordenação dos participantes",
    hint: "Escolhe a ordem dos participantes nas fases Aliados e Inimigos.",
    scope: "world",
    config: false,
    type: String,
    default: "alphabetical",
    choices: {
      alphabetical: "Ordem alfabética",
      advances: "Maior número de avanços",
      hideoutSum: "Maior soma dos dados de esconderijo"
    }
  });

  game.settings.register(MODULE_ID, "stealthHideoutVisibility", {
    name: "Visibilidade dos dados de esconderijo",
    hint: "Define quais dados de esconderijo ficam visíveis para os jogadores. O Mestre sempre vê todos.",
    scope: "world",
    config: false,
    type: String,
    default: "all",
    choices: {
      all: "Todos os jogadores veem todos os dados",
      own: "Jogadores veem apenas os próprios dados",
      playerOwned: "Jogadores veem apenas dados de personagens com jogador"
    }
  });

  game.settings.register(MODULE_ID, "actionSceneFolder", {
    name: "Pasta das novas Cenas de Ação",
    hint: "Pasta da aba Atores onde serão criadas novas fichas de Cena de Ação pelo Paranormal Tracker. A configuração é feita pelo menu Cenas de Ação.",
    scope: "world",
    config: false,
    type: String,
    default: ""
  });

  game.settings.register(MODULE_ID, "actorFolderImages", {
    name: "Usar imagem principal do Actor",
    hint: "Usa a imagem principal exibida na pasta de Atores em vez da imagem do Token nos trackers.",
    scope: "world",
    config: true,
    type: Boolean,
    default: true
  });

  registerSettingsPresentation();
  registerTracker();
  registerCombatMirror();
  console.log(`${MODULE_ID} | inicializado`);
});
