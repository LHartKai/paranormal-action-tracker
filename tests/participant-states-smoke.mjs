import assert from "node:assert/strict";
import {
  participantStateFlagKey,
  readParticipantState,
  writeParticipantState,
  deleteParticipantState
} from "../scripts/participant-states.mjs";

const actorUuid = "Actor.137b3099152b91e0";
const tokenUuid = "Scene.OgNOjX4yySLdpn67.Token.YlAQQsgt6PJtoBxi.Actor.4fb2bb5e2238c0ec";

const initial = writeParticipantState({}, actorUuid, { hidden: true });
const safeKey = participantStateFlagKey(actorUuid);
assert.ok(!safeKey.includes("."), "new participant flag keys must not contain path separators");
assert.equal(readParticipantState(initial, actorUuid).hidden, true);
assert.equal(initial[safeKey].uuid, actorUuid);

const updated = writeParticipantState(initial, actorUuid, { defeated: true });
assert.equal(readParticipantState(updated, actorUuid).hidden, true, "partial updates preserve other state values");
assert.equal(readParticipantState(updated, actorUuid).defeated, true);

const legacyActor = {
  Actor: {
    "137b3099152b91e0": { hidden: true }
  }
};
assert.equal(readParticipantState(legacyActor, actorUuid).hidden, true, "legacy nested Actor UUID flags remain readable");

const migratedActor = writeParticipantState(legacyActor, actorUuid, { defeated: true });
assert.equal(readParticipantState(migratedActor, actorUuid).hidden, true);
assert.equal(readParticipantState(migratedActor, actorUuid).defeated, true);
assert.equal(migratedActor.Actor, undefined, "legacy dotted paths are removed during migration");

const legacyToken = {
  Scene: {
    OgNOjX4yySLdpn67: {
      Token: {
        YlAQQsgt6PJtoBxi: {
          Actor: {
            "4fb2bb5e2238c0ec": { defeated: true }
          }
        }
      }
    }
  }
};
assert.equal(readParticipantState(legacyToken, tokenUuid).defeated, true, "legacy nested Token UUID flags remain readable");

const migratedToken = writeParticipantState(legacyToken, tokenUuid, { hidden: true });
assert.equal(readParticipantState(migratedToken, tokenUuid).defeated, true);
assert.equal(readParticipantState(migratedToken, tokenUuid).hidden, true);
assert.equal(migratedToken.Scene, undefined, "legacy nested Token paths are removed during migration");

const withoutActor = deleteParticipantState(updated, actorUuid);
assert.deepEqual(readParticipantState(withoutActor, actorUuid), {});
assert.equal(Object.keys(withoutActor).length, 0, "participant deletion removes the safe flag key");

console.log("Participant state smoke tests passed.");
