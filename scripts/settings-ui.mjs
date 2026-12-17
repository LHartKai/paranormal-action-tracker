const MODULE_ID = "paranormal-action-tracker";

const SETTINGS_SECTIONS = [
  {
    key: "stealthDispositionFriendly",
    title: "FURTIVIDADE  /  DISTRIBUIÇÃO INICIAL",
    description: "Escolha em qual fase cada disposição de Token começa quando não há uma Cena de Ação de Furtividade ativa."
  },
  {
    key: "stealthSortOrder",
    title: "FURTIVIDADE  /  ORGANIZAÇÃO",
    description: "Defina como os participantes são ordenados nas fases Aliados e Inimigos."
  },
  {
    key: "stealthHideoutVisibility",
    title: "FURTIVIDADE  /  PRIVACIDADE",
    description: "Controle quais dados de esconderijo ficam visíveis para os jogadores. O Mestre sempre vê todos."
  },
  {
    key: "actorFolderImages",
    title: "APARÊNCIA",
    description: "Preferências visuais dos retratos exibidos nos trackers."
  }
];

function findSettingControl(element, key) {
  const fullKey = MODULE_ID + "." + key;
  return element.querySelector(
    '[name="' + fullKey + '"], [name$=".' + key + '"], #' + CSS.escape(fullKey)
  );
}

function findSettingRow(control) {
  return control?.closest(".form-group")
    ?? control?.closest("[data-setting-id]")
    ?? control?.closest(".form-field")
    ?? control?.parentElement?.parentElement
    ?? control?.parentElement
    ?? null;
}

function insertSectionHeading(row, section) {
  if (!row?.parentElement) return;
  if (row.previousElementSibling?.classList.contains("pat-settings-section-divider")) return;

  const divider = document.createElement("div");
  divider.className = "pat-settings-section-divider";
  divider.setAttribute("role", "separator");

  const title = document.createElement("span");
  title.className = "pat-settings-section-title";
  title.textContent = section.title;

  const description = document.createElement("span");
  description.className = "pat-settings-section-description";
  description.textContent = section.description;

  divider.append(title, description);
  row.parentElement.insertBefore(divider, row);
}

function decorateSettingsConfig(application, element) {
  if (application?.constructor?.name !== "SettingsConfig") return;
  if (!(element instanceof HTMLElement)) return;

  element.classList.add("pat-settings-config");
  for (const section of SETTINGS_SECTIONS) {
    const control = findSettingControl(element, section.key);
    if (!control) continue;
    insertSectionHeading(findSettingRow(control), section);
  }
}

export function registerSettingsPresentation() {
  Hooks.on("renderApplicationV2", decorateSettingsConfig);
}
