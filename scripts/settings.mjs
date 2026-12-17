const MODULE_ID = "paranormal-action-tracker";
const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const CHOICES = {
  trackerView: {
    op2: "Paranormal Tracker",
    native: "Combat Tracker padrão do Foundry"
  },
  stealthDisposition: {
    allies: "Aliados",
    enemies: "Inimigos"
  },
  stealthSortOrder: {
    alphabetical: "Ordem alfabética",
    advances: "Maior número de avanços",
    hideoutSum: "Maior soma dos dados de esconderijo"
  },
  stealthHideoutVisibility: {
    all: "Todos os jogadores veem todos os dados",
    own: "Cada jogador vê apenas os próprios dados",
    playerOwned: "Jogadores veem apenas dados de personagens com jogador"
  }
};

const DISPOSITION_SETTINGS = [
  {
    key: "stealthDispositionFriendly",
    label: "Friendly · Amigável",
    hint: "Define a fase inicial de Tokens com disposição Friendly."
  },
  {
    key: "stealthDispositionNeutral",
    label: "Neutral · Neutro",
    hint: "Define a fase inicial de Tokens com disposição Neutral."
  },
  {
    key: "stealthDispositionSecret",
    label: "Secret · Secreto",
    hint: "Define a fase inicial de Tokens com disposição Secret."
  },
  {
    key: "stealthDispositionHostile",
    label: "Hostile · Hostil",
    hint: "Define a fase inicial de Tokens com disposição Hostile."
  }
];

function buildOptions(choices, currentValue) {
  return Object.entries(choices).map(([value, label]) => ({
    value,
    label,
    selected: value === currentValue
  }));
}

class ParanormalTrackerSettings extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: `${MODULE_ID}-settings`,
    classes: ["pat-settings-window"],
    window: {
      title: "Configurações do Paranormal Tracker",
      icon: "fa-solid fa-sliders"
    },
    position: {
      width: 660,
      height: "auto"
    },
    tag: "form",
    form: {
      handler: this.#onSubmit,
      closeOnSubmit: false,
      submitOnChange: false
    }
  };

  static PARTS = {
    form: {
      template: "modules/paranormal-action-tracker/templates/settings.hbs"
    }
  };

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const current = key => game.settings.get(MODULE_ID, key);

    return {
      ...context,
      trackerViewOptions: buildOptions(CHOICES.trackerView, current("trackerView")),
      dispositionSettings: DISPOSITION_SETTINGS.map(setting => ({
        ...setting,
        options: buildOptions(CHOICES.stealthDisposition, current(setting.key))
      })),
      stealthSortOptions: buildOptions(CHOICES.stealthSortOrder, current("stealthSortOrder")),
      stealthVisibilityOptions: buildOptions(
        CHOICES.stealthHideoutVisibility,
        current("stealthHideoutVisibility")
      ),
      actorFolderImages: current("actorFolderImages") !== false
    };
  }

  static async #onSubmit(event, form) {
    event.preventDefault();

    const saveButton = form.querySelector('[data-action="save"]');
    if (saveButton) saveButton.disabled = true;

    const readSelect = name => String(form.elements.namedItem(name)?.value ?? "");
    const updates = [
      ["trackerView", readSelect("trackerView"), Object.keys(CHOICES.trackerView)],
      ...DISPOSITION_SETTINGS.map(setting => [
        setting.key,
        readSelect(setting.key),
        Object.keys(CHOICES.stealthDisposition)
      ]),
      ["stealthSortOrder", readSelect("stealthSortOrder"), Object.keys(CHOICES.stealthSortOrder)],
      [
        "stealthHideoutVisibility",
        readSelect("stealthHideoutVisibility"),
        Object.keys(CHOICES.stealthHideoutVisibility)
      ]
    ];

    try {
      for (const [key, value, allowedValues] of updates) {
        if (!allowedValues.includes(value)) {
          throw new Error(`Valor inválido para a configuração "${key}".`);
        }
      }

      updates.push([
        "actorFolderImages",
        Boolean(form.elements.namedItem("actorFolderImages")?.checked)
      ]);

      for (const [key, value] of updates) {
        if (game.settings.get(MODULE_ID, key) === value) continue;
        await game.settings.set(MODULE_ID, key, value);
      }

      ui.notifications.info("Configurações do Paranormal Tracker salvas.");
    } catch (error) {
      console.error(MODULE_ID + " | não foi possível salvar as configurações.", error);
      ui.notifications.error("Paranormal Tracker: não foi possível salvar as configurações.");
    } finally {
      if (saveButton) saveButton.disabled = false;
    }
  }
}

export function registerSettingsMenu() {
  game.settings.registerMenu(MODULE_ID, "settings", {
    name: "Configurações do Paranormal Tracker",
    label: "Configurar",
    hint: "Organize a visualização, o comportamento da Furtividade e a aparência do Paranormal Tracker.",
    icon: "fa-solid fa-sliders",
    type: ParanormalTrackerSettings,
    restricted: true
  });
}
