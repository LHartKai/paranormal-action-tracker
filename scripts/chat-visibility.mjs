/**
 * ChatMessage visibility helpers used by tracker actions.
 */

/**
 * Blind rolls are available to the GM but must never be copied into public
 * Actor state, where their results could become visible to other players.
 */
export function isBlindChatMessage(message) {
  return message?.blind === true;
}
