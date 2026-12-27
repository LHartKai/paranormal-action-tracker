import assert from "node:assert/strict";
import { isBlindChatMessage } from "../scripts/chat-visibility.mjs";

assert.equal(isBlindChatMessage(null), false, "missing messages are not blind");
assert.equal(isBlindChatMessage({}), false, "ordinary messages are not blind");
assert.equal(isBlindChatMessage({ blind: false }), false, "public messages are not blind");
assert.equal(isBlindChatMessage({ blind: true }), true, "Foundry blind messages are detected");
assert.equal(isBlindChatMessage({ blind: true, whisper: [] }), true, "blind marker takes precedence over recipients");
assert.equal(
  isBlindChatMessage({ blind: false, whisper: ["gm-user"] }),
  false,
  "ordinary whispered messages are not treated as blind"
);

console.log("Chat visibility smoke tests passed.");
