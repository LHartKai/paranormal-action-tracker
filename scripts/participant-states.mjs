const FLAG_KEY_PREFIX = "participant_";

/**
 * UUIDs are dotted paths in Foundry (Actor.<id>, Scene.<id>.Token.<id>, etc.).
 * When used as object keys in a Document update they can be expanded as paths.
 * Store new records under a dot-free key and keep the original UUID as a value.
 */
export function participantStateFlagKey(uuid) {
  return FLAG_KEY_PREFIX + String(uuid).replace(/\./g, "%2E");
}

function readLegacyPath(object, path) {
  let value = object;
  for (const segment of String(path).split(".")) {
    if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, segment)) {
      return undefined;
    }
    value = value[segment];
  }
  return value;
}

function removeLegacyPath(object, path) {
  const segments = String(path).split(".");
  const parents = [];
  let cursor = object;

  for (const segment of segments.slice(0, -1)) {
    if (!cursor || typeof cursor !== "object" || !Object.prototype.hasOwnProperty.call(cursor, segment)) return;
    parents.push([cursor, segment]);
    cursor = cursor[segment];
  }

  if (!cursor || typeof cursor !== "object") return;
  delete cursor[segments.at(-1)];

  for (let index = parents.length - 1; index >= 0; index--) {
    const [parent, key] = parents[index];
    const child = parent[key];
    if (child && typeof child === "object" && !Array.isArray(child) && Object.keys(child).length === 0) {
      delete parent[key];
    } else break;
  }
}

function cloneStates(states) {
  if (!states || typeof states !== "object" || Array.isArray(states)) return {};
  return structuredClone(states);
}

/** Read a participant state, including legacy dotted-key records saved by earlier versions. */
export function readParticipantState(states, uuid) {
  if (!states || typeof states !== "object" || !uuid) return {};
  const safeKey = participantStateFlagKey(uuid);
  const record = states[safeKey] ?? states[uuid] ?? readLegacyPath(states, uuid);
  return record && typeof record === "object" && !Array.isArray(record) ? record : {};
}

/** Return a copy of the flag data with one participant record stored safely. */
export function writeParticipantState(states, uuid, patch) {
  if (!uuid) throw new TypeError("UUID do participante ausente.");
  const next = cloneStates(states);
  const current = readParticipantState(next, uuid);
  delete next[uuid];
  removeLegacyPath(next, uuid);
  next[participantStateFlagKey(uuid)] = {
    ...current,
    ...patch,
    uuid
  };
  return next;
}

/** Remove both the current safe key and any legacy dotted/nested representation. */
export function deleteParticipantState(states, uuid) {
  if (!uuid) return cloneStates(states);
  const next = cloneStates(states);
  delete next[participantStateFlagKey(uuid)];
  delete next[uuid];
  removeLegacyPath(next, uuid);
  return next;
}
