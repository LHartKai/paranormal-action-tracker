const DIE_ORDER = Object.freeze([12, 10, 8, 6, 4]);

function numeric(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function faces(die) {
  const match = String(die ?? "").match(/d(4|6|8|10|12|20)/i);
  return match ? Number(match[1]) : 0;
}

function compareDice(left = [], right = []) {
  const a = [...left].map(faces).sort((x, y) => y - x);
  const b = [...right].map(faces).sort((x, y) => y - x);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = numeric(a[i]) - numeric(b[i]);
    if (diff) return diff;
  }
  return a.length - b.length;
}

function participantName(row) {
  return String(row?.name ?? row?.actor?.name ?? "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLocaleLowerCase("pt-BR");
}

function baseAthleticsDice(actor) {
  const physical = actor?.system?.atributos?.fisico?.dadoEfetivo
    ?? actor?.system?.atributos?.fisico?.dado
    ?? "";
  const athletics = actor?.system?.pericias?.atletismo?.dadoEfetivo
    ?? actor?.system?.pericias?.atletismo?.dado
    ?? "";
  return [physical, athletics].filter(Boolean);
}

function initiativeData(row) {
  return row?.initiativeData
    ?? row?.combatant?.getFlag?.("paranormal-action-tracker", "pursuitInitiative")
    ?? (typeof row?.initiative === "number" ? { score: row.initiative } : {});
}

function advanceRollData(row) {
  return row?.lastAdvanceRoll
    ?? row?.combatant?.getFlag?.("paranormal-action-tracker", "pursuitLastAdvanceRoll")
    ?? null;
}

/**
 * Order participants for the Pursuit tracker. Rows retain their original order
 * in Narrative mode; every other mode returns a stable, deterministic order.
 */
export function sortPursuitRows(rows, mode = "advances") {
  const input = [...(rows ?? [])];
  if (mode === "narrative") return input;

  const alpha = (a, b) => participantName(a).localeCompare(participantName(b), "pt-BR", { numeric: true });
  const byBreath = (a, b) => numeric(b.breath) - numeric(a.breath);
  if (mode === "alphabetical") return input.sort(alpha);

  if (mode === "initiative") {
    return input.sort((a, b) => {
      const ai = initiativeData(a);
      const bi = initiativeData(b);
      const score = numeric(bi.score ?? bi.total) - numeric(ai.score ?? ai.total);
      if (score) return score;
      const ra = numeric(bi.ra) - numeric(ai.ra);
      if (ra) return ra;
      const dice = compareDice(bi.dice ?? [], ai.dice ?? []);
      if (dice) return dice;
      const count = numeric(bi.validDiceCount) - numeric(ai.validDiceCount);
      return count || alpha(a, b);
    });
  }

  return input.sort((a, b) => {
    const advance = numeric(b.advances) - numeric(a.advances);
    if (advance) return advance;
    const ar = advanceRollData(a);
    const br = advanceRollData(b);
    if (ar || br) {
      const ra = numeric(br?.ra) - numeric(ar?.ra);
      if (ra) return ra;
      const dice = compareDice(br?.dice ?? [], ar?.dice ?? []);
      if (dice) return dice;
      const count = numeric(br?.validDiceCount) - numeric(ar?.validDiceCount);
      if (count) return count;
    } else {
      // Round one: no one has accumulated advances yet. Compare the
      // character's Físico + Atletismo dice, then the available Fôlego.
      const dice = compareDice(baseAthleticsDice(b.actor), baseAthleticsDice(a.actor));
      if (dice) return dice;
    }
    return byBreath(a, b) || alpha(a, b);
  });
}

/** Converts an OP2 test result to the pursuit's extended-test advance points. */
export function pursuitPointsFromTest(result) {
  if (!result || typeof result !== "object") return 0;
  const base = numeric(result.sucesso ? result.ra : result.rb);
  return Math.max(0, base + (result.critico ? numeric(result.segunda) : 0));
}

/** Keep the tie-break payload compact and limited to dice that helped the test. */
export function pursuitDiceSummary(roll) {
  const dice = (roll?.dados ?? []).filter(die =>
    die?.contado && !die?.pavor && !die?.anulado
  );
  return {
    dice: dice.map(die => String(die.dado ?? "")).filter(Boolean),
    validDiceCount: dice.length,
    ra: numeric(roll?.resultado?.ra),
    score: numeric(roll?.resultado?.total),
    second: numeric(roll?.resultado?.segunda)
  };
}
