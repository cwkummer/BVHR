/**
 * Per-player token-bucket rate limiting for inbound WebSocket messages, and a size cap on each message.
 */
export const MAX_MSGS_PER_SEC = 30;

/**
 * The longest message the room will read, in characters. The largest real message (a duel action, which carries a
 * battle id) is about 100, so this leaves plenty of room; anything longer is dropped before it is parsed, so one
 * client cannot make the room spend time parsing large payloads.
 */
export const MAX_MESSAGE_CHARS = 512;

/**
 * Whether `msg` is a stop that really stops a moving player. Only such a message is free of the rate limit: a stop
 * must never be dropped (the player would keep walking), and at most one is free per move, since the move that
 * started the walking cost a token. A stop sent to a player who is already still is just another message.
 */
export function isFreeStop(msg: { type?: unknown; dx?: unknown; dy?: unknown }, playerIsMoving: boolean): boolean {
  return playerIsMoving && msg.type === "WASD" && Number(msg.dx) === 0 && Number(msg.dy) === 0;
}

export type TokenBucket = { msgTokens: number; lastTokenRefill: number };

/**
 * Refills `bucket` for the time elapsed since its last refill (up to `MAX_MSGS_PER_SEC` tokens), then
 * tries to spend one token. A `free` message (see `isFreeStop`) is
 * always allowed and costs nothing. Returns whether the message may be processed.
 */
export function tryConsumeMessageToken(bucket: TokenBucket, now: number, free: boolean): boolean {
  const elapsedSec = (now - bucket.lastTokenRefill) / 1000;
  if (elapsedSec > 0) {
    bucket.msgTokens = Math.min(MAX_MSGS_PER_SEC, bucket.msgTokens + elapsedSec * MAX_MSGS_PER_SEC);
    bucket.lastTokenRefill = now;
  }
  if (free) return true;
  if (bucket.msgTokens < 1) return false;
  bucket.msgTokens -= 1;
  return true;
}
