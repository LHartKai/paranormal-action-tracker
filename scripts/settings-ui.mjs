const MODULE_ID = "paranormal-action-tracker";
const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

const SORT_CHOICES = {
  alphabetical: "Ordem alfabética",
  advances: "Maior número de avanços",
  hideoutSum: "Maior soma dos dados de esconderijo"
};

const VISIBILITY_CHOICES = {
  all: "Todos os jogadores veem todos os dados",
  own: "Cada jogador vê apenas os próprios dados",
  playerOwned: "Jogadores veem apenas dados de personagens com jogador"
};

const DISPOSITION_SETTINGS = [
  {
    key: "stealthDispositionFriendly",
    label: "Friendly · Amigável",
    hint: "Tokens amigáveis começam nesta fase."
  },
  {
    key: "stealthDispositionNeutral",
    label: "Neutral · Neutro",
    hint: "Tokens neutros começam nesta fase."
  },
  {
    key: "stealthDispositionSecret",
    label: "Secret · Secreto",
    hint: "Tokens secretos começam nesta fase."
  },
  {
    key: "stealthDispositionHostile",
    label: "Hostile · Hostil",
    hint: "Tokens hostis começam nesta fase."
  }
];

function selectOptions(choices, selectedValue) {
  return Object.entries(choices).map(([value, label]) => ({
    value,
    label,
    selected: value === selectedValue
  }));
}

function actorFolderOptions() {
  const folders = Array.from(game.folders?.contents ?? [])
    .filter(folder => folder?.type === "Actor")
    .map(folder => {
      const parents = typeof folder.getParentFolders === "function"
        ? folder.getParentFolders().reverse()
        : [];
      const path = [...parents.map(parent => parent.name), folder.name].filter(Boolean).join(" / ");
      return { value: folder.id, label: path || folder.name };
    })
    .sort((a, b) => a.label.localeCompare(b.label, "pt-BR"));

  const savedFolder = game.settings.get(MODULE_ID, "actionSceneFolder") ?? "";
  const savedFolderExists = folders.some(folder => folder.value === savedFolder);
  return [
    { value: "", label: "Raiz da aba Atores", selected: !savedFolderExists },
    ...folders.map(folder => ({
      ...folder,
      selected: savedFolderExists && folder.value === savedFolder
    }))
  ];
}

class ActionSceneSettingsApplication extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "pat-action-scene-settings",
    classes: ["pat-settings-window", "pat-action-scene-settings"],
    window: {
      title: "Configurações de Cenas de Ação",
      icon: "fa-solid fa-folder-open"
    },
    position: {
      width: 560,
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
      template: "modules/paranormal-action-tracker/templates/settings-action-scenes.hbs"
    }
  };

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    return {
      ...context,
      folderOptions: actorFolderOptions()
    };
  }

  static async #onSubmit(event, form) {
    event.preventDefault();
    const submitButton = form.querySelector('[data-action="save"]');
    if (submitButton) submitButton.disabled = true;

    try {
      const folderId = String(form.elements.namedItem("actionSceneFolder")?.value ?? "");
      const folder = folderId ? game.folders?.get(folderId) : null;
      if (folderId && folder?.type !== "Actor") {
        throw new Error("A pasta selecionada não existe mais ou não pertence à aba Atores.");
      }
      await game.settings.set(MODULE_ID, "actionSceneFolder", folderId);
      ui.notifications.info("Configurações de Cenas de Ação salvas.");
    } catch (error) {
      console.error(MODULE_ID + " | não foi possível salvar as configurações de Cenas de Ação.", error);
      ui.notifications.error("Paranormal Tracker: não foi possível salvar as configurações de Cenas de Ação.");
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  }
}

class StealthSettingsApplication extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "pat-stealth-settings",
    classes: ["pat-settings-window", "pat-stealth-settings"],
    window: {
      title: "Configurações de Furtividade",
      icon: "fa-solid fa-user-secret"
    },
    position: {
      width: 560,
      height: "auto"
    },
    tag: "form",
    form: {
      handler: this.#onSubmit,
      closeOnSubmit: false,
      submitOnChange: false
    },
    actions: {
      "open-distribution": this.#openDistribution
    }
  };

  static PARTS = {
    form: {
      template: "modules/paranormal-action-tracker/templates/settings-stealth.hbs"
    }
  };

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    return {
      ...context,
      sortOptions: selectOptions(SORT_CHOICES, game.settings.get(MODULE_ID, "stealthSortOrder")),
      visibilityOptions: selectOptions(
        VISIBILITY_CHOICES,
        game.settings.get(MODULE_ID, "stealthHideoutVisibility")
      )
    };
  }

  static async #openDistribution(event, target) {
    event.preventDefault();
    const application = new StealthDistributionApplication();
    await application.render({ force: true });
  }

  static async #onSubmit(event, form) {
    event.preventDefault();
    const submitButton = form.querySelector('[data-action="save"]');
    if (submitButton) submitButton.disabled = true;

    try {
      const sortOrder = String(form.elements.namedItem("stealthSortOrder")?.value ?? "");
      const visibility = String(form.elements.namedItem("stealthHideoutVisibility")?.value ?? "");
      if (!Object.hasOwn(SORT_CHOICES, sortOrder)) {
        throw new Error("A ordenação selecionada para Furtividade é inválida.");
      }
      if (!Object.hasOwn(VISIBILITY_CHOICES, visibility)) {
        throw new Error("A visibilidade selecionada para Furtividade é inválida.");
      }

      await game.settings.set(MODULE_ID, "stealthSortOrder", sortOrder);
      await game.settings.set(MODULE_ID, "stealthHideoutVisibility", visibility);
      ui.notifications.info("Configurações de Furtividade salvas.");
    } catch (error) {
      console.error(MODULE_ID + " | não foi possível salvar as configurações de Furtividade.", error);
      ui.notifications.error("Paranormal Tracker: não foi possível salvar as configurações de Furtividade.");
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  }
}

class StealthDistributionApplication extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "pat-stealth-distribution-settings",
    classes: ["pat-settings-window", "pat-stealth-distribution-settings"],
    window: {
      title: "Distribuição inicial da Furtividade",
      icon: "fa-solid fa-people-arrows-left-right"
    },
    position: {
      width: 520,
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
      template: "modules/paranormal-action-tracker/templates/settings-stealth-distribution.hbs"
    }
  };

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const phaseChoices = { allies: "Aliados", enemies: "Inimigos" };
    return {
      ...context,
      dispositions: DISPOSITION_SETTINGS.map(setting => ({
        ...setting,
        options: selectOptions(phaseChoices, game.settings.get(MODULE_ID, setting.key))
      }))
    };
  }

  static async #onSubmit(event, form) {
    event.preventDefault();
    const submitButton = form.querySelector('[data-action="save"]');
    if (submitButton) submitButton.disabled = true;

    try {
      const updates = DISPOSITION_SETTINGS.map(setting => ({
        key: setting.key,
        value: String(form.elements.namedItem(setting.key)?.value ?? "")
      }));
      for (const update of updates) {
        if (!["allies", "enemies"].includes(update.value)) {
          throw new Error("A fase inicial escolhida para uma disposição é inválida.");
        }
      }
      for (const update of updates) {
        await game.settings.set(MODULE_ID, update.key, update.value);
      }
      ui.notifications.info("Distribuição inicial da Furtividade salva.");
    } catch (error) {
      console.error(MODULE_ID + " | não foi possível salvar a distribuição inicial.", error);
      ui.notifications.error("Paranormal Tracker: não foi possível salvar a distribuição inicial.");
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  }
}


const PURSUIT_SORT_CHOICES = {
  initiative: "Rolagem de Iniciativa",
  advances: "Maior número de Avanços",
  alphabetical: "Ordem alfabética",
  narrative: "Narrativa"
};

class PursuitSettingsApplication extends HandlebarsApplicationMixin(ApplicationV2) {
  static DEFAULT_OPTIONS = {
    id: "pat-pursuit-settings",
    classes: ["pat-settings-window", "pat-pursuit-settings"],
    window: {
      title: "Configurações de Perseguição",
      icon: "fa-solid fa-route"
    },
    position: {
      width: 560,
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
      template: "modules/paranormal-action-tracker/templates/settings-pursuit.hbs"
    }
  };

  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    return {
      ...context,
      sortOptions: selectOptions(
        PURSUIT_SORT_CHOICES,
        game.settings.get(MODULE_ID, "pursuitSortOrder")
      )
    };
  }

  static async #onSubmit(event, form) {
    event.preventDefault();
    const submitButton = form.querySelector('[data-action="save"]');
    if (submitButton) submitButton.disabled = true;

    try {
      const sortOrder = String(form.elements.namedItem("pursuitSortOrder")?.value ?? "");
      if (!Object.hasOwn(PURSUIT_SORT_CHOICES, sortOrder)) {
        throw new Error("A ordenação selecionada para Perseguição é inválida.");
      }
      await game.settings.set(MODULE_ID, "pursuitSortOrder", sortOrder);
      ui.notifications.info("Configurações de Perseguição salvas.");
    } catch (error) {
      console.error(MODULE_ID + " | não foi possível salvar as configurações de Perseguição.", error);
      ui.notifications.error("Paranormal Tracker: não foi possível salvar as configurações de Perseguição.");
    } finally {
      if (submitButton) submitButton.disabled = false;
    }
  }
}

let pursuitSettingsApplication = null;
let stealthSettingsApplication = null;
let actionSceneSettingsApplication = null;

export function openActionSceneSettings() {
  const registered = game.settings.menus.get(MODULE_ID + ".actionSceneSettings");
  if (registered && typeof registered.render === "function") {
    return registered.render({ force: true });
  }
  actionSceneSettingsApplication ??= new ActionSceneSettingsApplication();
  return actionSceneSettingsApplication.render({ force: true });
}

export function openPursuitSettings() {
  const registered = game.settings.menus.get(MODULE_ID + ".pursuitSettings");
  if (registered && typeof registered.render === "function") {
    return registered.render({ force: true });
  }
  pursuitSettingsApplication ??= new PursuitSettingsApplication();
  return pursuitSettingsApplication.render({ force: true });
}

export function openStealthSettings() {
  const registered = game.settings.menus.get(MODULE_ID + ".stealthSettings");
  if (registered && typeof registered.render === "function") {
    return registered.render({ force: true });
  }
  stealthSettingsApplication ??= new StealthSettingsApplication();
  return stealthSettingsApplication.render({ force: true });
}

export function registerSettingsPresentation() {
  game.settings.registerMenu(MODULE_ID, "actionSceneSettings", {
    name: "Cenas de Ação",
    label: "Configurar",
    hint: "Escolha a pasta da aba Atores onde novas fichas de Cena de Ação serão criadas.",
    icon: "fa-solid fa-folder-open",
    type: ActionSceneSettingsApplication,
    restricted: true
  });

  game.settings.registerMenu(MODULE_ID, "pursuitSettings", {
    name: "Perseguição",
    label: "Configurar",
    hint: "Ordenação dos participantes no Tracker de Perseguição.",
    icon: "fa-solid fa-route",
    type: PursuitSettingsApplication,
    restricted: true
  });

  game.settings.registerMenu(MODULE_ID, "stealthSettings", {
    name: "Furtividade",
    label: "Configurar",
    hint: "Ordenação, visibilidade e distribuição inicial dos participantes no Tracker de Furtividade.",
    icon: "fa-solid fa-user-secret",
    type: StealthSettingsApplication,
    restricted: true
  });
}
