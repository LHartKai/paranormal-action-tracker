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

function installPursuitOrderControl() {
  Hooks.on("renderCombatTrackerConfig", (_application, html) => {
    const root = html instanceof HTMLElement ? html : html?.[0];
    const form = root?.matches?.("form")
      ? root
      : (root?.querySelector?.("form") ?? root?.querySelector?.(".window-content") ?? root);
    if (!form?.append || form.querySelector?.("[data-pat-pursuit-order-setting]")) return;

    const fieldset = document.createElement("fieldset");
    fieldset.className = "form-group";
    fieldset.dataset.patPursuitOrderSetting = "true";
    fieldset.innerHTML = `
      <legend>Paranormal Tracker — Perseguição</legend>
      <div class="form-group">
        <label for="pat-pursuit-sort-order">Ordenação dos participantes</label>
        <select id="pat-pursuit-sort-order">
          <option value="initiative">Rolagem de Iniciativa</option>
          <option value="advances">Maior número de Avanços</option>
          <option value="alphabetical">Ordem alfabética</option>
          <option value="narrative">Narrativa</option>
        </select>
        <p class="hint">A ordem por Avanços é recalculada no início de cada rodada. Os demais modos são aplicados imediatamente.</p>
      </div>`;
    const select = fieldset.querySelector("select");
    select.value = game.settings.get(MODULE_ID, "pursuitSortOrder") ?? "advances";
    select.addEventListener("change", () => {
      const value = select.value;
      if (!["initiative", "advances", "alphabetical", "narrative"].includes(value)) return;
      void game.settings.set(MODULE_ID, "pursuitSortOrder", value);
    });
    form.append(fieldset);
  });
}

export function registerSettingsPresentation() {
  installPursuitOrderControl();
  game.settings.registerMenu(MODULE_ID, "stealthSettings", {
    name: "Furtividade",
    label: "Configurar",
    hint: "Ordenação, visibilidade e distribuição inicial dos participantes no Tracker de Furtividade.",
    icon: "fa-solid fa-user-secret",
    type: StealthSettingsApplication,
    restricted: true
  });
}
