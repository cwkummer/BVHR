/**
 * Cloudflare Worker HTTP/WebSocket entry point built with Hono.
 * Responsibilities:
 *  - Health check (`/api/health`).
 *  - Google OAuth sign-in (`/api/auth/google`) with unique username assignment (`Hero-xxxxxxxx` fallback).
 *  - One join route (`/api/join`) that puts a player where they belong: in their match (with a WebSocket ticket),
 *    on the results of a match that has ended, or in their region's lobby queue. "Back to lobby" is `/api/match/leave`.
 *  - WebSocket upgrade routing (`/ws/:matchId`) with ticket verification and forwarding of the verified user id (`X-Player-Id`)
 *    to that match's `GameRoom` Durable Object.
 */

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { MatchResults } from "shared/protocol";
import { parseMatchId } from "shared/shard-config";
import { checkUsername } from "shared/username";
import {
  GoogleKeysUnavailableError,
  mintSessionToken,
  mintWsTicket,
  verifyGoogleIdTokenWithJwks,
  verifySessionToken,
  verifyWsTicket,
} from "./auth";
import { d1Query } from "./cf-async";
import { requireGoogleClientId, requireJwtSecret } from "./config";
import { matches, users } from "./db/d1-schema";
import type { GameRoom } from "./game-room";
import { clientIpKey, isWithinRateLimit, RATE_LIMIT_RETRY_AFTER_SEC, RATE_LIMITED_MESSAGE } from "./http-rate-limit";
import type { Lobby } from "./lobby";
import type { MatchConfigEnv } from "./match-config";
import { d1DrizzleOptions, type StatsEnv } from "./match-stats";
import { type PlayerDuelStats, parseChosenStats } from "./player-identity";
import { locationHintFor, resolveContinent } from "./regions";
import { d1UserStore, findOrCreateUser, type GoogleUser, renameUser, toPublicProfile } from "./user-provisioning";

export { GameRoom } from "./game-room";
export { Lobby } from "./lobby";

export type Env = MatchConfigEnv &
  StatsEnv & {
    DB: D1Database;
    /** One Durable Object per match (named by match id). */
    GAME_ROOM: DurableObjectNamespace<GameRoom>;
    /** One lobby per region (named by region code). */
    LOBBY: DurableObjectNamespace<Lobby>;
    JWT_SECRET: string;
    GOOGLE_CLIENT_ID: string;
    /** Limits sign-in attempts per client IP (see wrangler.jsonc). */
    AUTH_LIMITER: RateLimit;
    /** Limits joins, lobby polling and leaving a match per user (see wrangler.jsonc). */
    TICKET_LIMITER: RateLimit;
    /** Optional override of the duel round length in milliseconds (see `duelConfigFromEnv`); integration tests use it. */
    DUEL_ROUND_MS?: string;
    /** Optional override of how long late duel choices still count, in milliseconds (see `duelConfigFromEnv`); load tests use it. */
    DUEL_ACTION_GRACE_MS?: string;
  };

/** The room (Durable Object) for match `matchId`, placed near the match's region. */
function getRoomStub(env: Env, matchId: string, continent: Parameters<typeof locationHintFor>[0]) {
  return env.GAME_ROOM.get(env.GAME_ROOM.idFromName(matchId), { locationHint: locationHintFor(continent) });
}

/** Verifies the bearer token of a request; returns the user id, or null when it is missing, invalid or expired. */
async function authenticate(c: Context<{ Bindings: Env }>): Promise<{ secret: string; userId: string } | null> {
  const secret = requireJwtSecret(c.env);
  const userId = await verifySessionToken(c.req.header("Authorization"), secret);
  return userId ? { secret, userId } : null;
}

const baseApp = new Hono<{ Bindings: Env }>();

// Global error boundary returning a uniform JSON 500 response on unhandled exceptions.
baseApp.onError((err, c) => {
  console.error("Unhandled worker error:", err);
  return c.json({ error: "Internal server error" }, 500);
});

// API responses are per-player JSON: never cached, never sniffed into another type. (The static client's headers,
// including its Content-Security-Policy, are in apps/client/public/_headers. WebSocket upgrades are left alone.)
baseApp.use("/api/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});

// Request bodies are capped before any route reads them, so an oversized body is refused (413) without being
// buffered or parsed. Sign-in carries a Google ID token (at most 8192 characters, checked in the route); every other
// request is a few dozen bytes. Hono checks `Content-Length` first and counts streamed bytes when it is absent.
const AUTH_BODY_LIMIT_BYTES = 16 * 1024;
const API_BODY_LIMIT_BYTES = 1024;
const tooLarge = (c: Context) => c.json({ error: "Request body too large" }, 413);
const authBodyLimit = bodyLimit({ maxSize: AUTH_BODY_LIMIT_BYTES, onError: tooLarge });
const apiBodyLimit = bodyLimit({ maxSize: API_BODY_LIMIT_BYTES, onError: tooLarge });
baseApp.use("/api/*", (c, next) =>
  c.req.path === "/api/auth/google" ? authBodyLimit(c, next) : apiBodyLimit(c, next),
);

const app = baseApp
  // Lightweight liveness probe for health checks.
  .get("/api/health", (c) => {
    return c.json({ ok: true, service: "bhvr-rpg-game" }, 200);
  })
  // Verifies a Google ID token, provisions a new user row with a unique username if needed,
  // and returns a scoped session JWT along with the user's public profile.
  .post("/api/auth/google", async (c) => {
    // First, before any parsing or Google/D1 work: sign-in is unauthenticated and the most expensive route.
    if (!(await isWithinRateLimit(c.env.AUTH_LIMITER, `auth:${clientIpKey(c.req.raw.headers)}`))) {
      return c.json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": RATE_LIMIT_RETRY_AFTER_SEC });
    }
    const secret = requireJwtSecret(c.env);
    const googleClientId = requireGoogleClientId(c.env);

    let body: { idToken?: string };
    try {
      body = await c.req.json<{ idToken?: string }>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (!body.idToken || typeof body.idToken !== "string" || body.idToken.length > 8192) {
      return c.json({ error: "Missing or invalid Google idToken" }, 400);
    }

    let googleUser: GoogleUser;
    try {
      googleUser = await verifyGoogleIdTokenWithJwks(body.idToken, googleClientId);
    } catch (err) {
      // Google's signing keys being unreachable is our outage, not the user's bad credential.
      if (err instanceof GoogleKeysUnavailableError) {
        console.error("Google signing keys unavailable:", err);
        return c.json({ error: "Sign-in is temporarily unavailable. Please try again shortly." }, 503);
      }
      console.warn("Google ID token verification failed:", err);
      return c.json({ error: "Invalid or expired Google credential" }, 401);
    }

    const profile = await findOrCreateUser(d1UserStore(drizzle(c.env.DB, d1DrizzleOptions(c.env))), googleUser);
    if (!profile) {
      return c.json({ error: "Unable to create user profile" }, 500);
    }

    const token = await mintSessionToken(secret, profile.id, profile.username);
    return c.json({ token, profile: toPublicProfile(profile) }, 200);
  })
  // Puts the player where they belong and says where that is: their match (with a WebSocket ticket), the results
  // of a match that has ended, or the regional lobby queue. Polled while waiting in the lobby, and used again to
  // get a fresh ticket after a disconnect.
  .post("/api/join", async (c) => {
    const auth = await authenticate(c);
    if (!auth) return c.json({ error: "Invalid or expired session token" }, 401);
    const { secret, userId } = auth;
    if (!(await isWithinRateLimit(c.env.TICKET_LIMITER, `join:${userId}`))) {
      return c.json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": RATE_LIMIT_RETRY_AFTER_SEC });
    }

    // Stats chosen for this game arrive when the player joins a lobby; later polls carry no body.
    let rawBody: unknown = null;
    const text = await c.req.text();
    if (text.trim() !== "") {
      try {
        rawBody = JSON.parse(text);
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
    }

    // A poll from a player the lobby already holds (no body: they are not choosing stats) is answered by the lobby
    // alone, without reading their account. Anyone else takes the full route below.
    if (rawBody === null) {
      const continent = resolveContinent(c.req.raw.cf?.continent);
      const lobby = c.env.LOBBY.get(c.env.LOBBY.idFromName(continent), { locationHint: locationHintFor(continent) });
      const queued = await lobby.poll(auth.userId);
      // A poll that started the player's match falls through: their account now names the match.
      if (queued && !queued.matched) return c.json({ status: "lobby" as const, lobby: queued }, 200);
    }

    const d1 = drizzle(c.env.DB, d1DrizzleOptions(c.env));
    const [user] = await d1Query(
      d1
        .select({
          username: users.username,
          weaponBonus: users.weaponBonus,
          armorBonus: users.armorBonus,
          matchId: users.matchId,
        })
        .from(users)
        .where(eq(users.id, userId)),
    );
    if (!user) return c.json({ error: "Player not found" }, 404);

    // Where an assigned player belongs: their match (with a ticket) or its results. Null when the assignment points
    // at a match that does not exist (it should never happen), in which case the player is freed.
    const respondForMatch = async (matchId: string) => {
      const [match] = await d1Query(d1.select().from(matches).where(eq(matches.id, matchId)));
      if (match?.status === "FINISHED" && match.resultsJson) {
        return c.json({ status: "results" as const, results: JSON.parse(match.resultsJson) as MatchResults }, 200);
      }
      if (match) {
        const wsTicket = await mintWsTicket(secret, userId, match.id, Date.now());
        return c.json({ status: "match" as const, roomId: match.id, wsTicket }, 200);
      }
      await d1Query(
        d1
          .update(users)
          .set({ matchId: null })
          .where(and(eq(users.id, userId), eq(users.matchId, matchId))),
      );
      return null;
    };

    // Already assigned to a match: back to it, however many times this is asked.
    if (user.matchId) {
      const response = await respondForMatch(user.matchId);
      if (response) return response;
    }

    let stats: PlayerDuelStats | null = null;
    if (rawBody !== null) {
      stats = parseChosenStats(rawBody, user);
      if (!stats) {
        return c.json(
          { error: "Invalid stats: use 5, 4 and 3 in any order, or 4, 4 and 4", code: "INVALID_STATS" },
          400,
        );
      }
    }

    const continent = resolveContinent(c.req.raw.cf?.continent);
    const lobby = c.env.LOBBY.get(c.env.LOBBY.idFromName(continent), { locationHint: locationHintFor(continent) });
    const reply = await lobby.join(continent, { userId, username: user.username }, stats);
    // Not queued and no stats given: the player picks their stats for this game first, unless a match was made for
    // them while this request was in flight (the lobby removed them from the queue after we read their assignment above).
    // The same goes for a player whose own call started their match: they go straight to it.
    if (!reply || reply.matched) {
      const [now] = await d1Query(d1.select({ matchId: users.matchId }).from(users).where(eq(users.id, userId)));
      if (now?.matchId) {
        const response = await respondForMatch(now.matchId);
        if (response) return response;
      }
      if (!reply) return c.json({ status: "choose_stats" as const, username: user.username }, 200);
    }
    const { matched: _matched, ...status } = reply;
    return c.json({ status: "lobby" as const, lobby: status }, 200);
  })
  // Changes the player's name, which every opponent sees. The name must follow the naming rules (shared/username.ts) and
  // be unused by anyone else, ignoring capitals. It cannot change while the player is in a match: a match shows the
  // names it started with, and the results record them.
  .post("/api/username", async (c) => {
    const auth = await authenticate(c);
    if (!auth) return c.json({ error: "Invalid or expired session token" }, 401);
    const { userId } = auth;
    if (!(await isWithinRateLimit(c.env.TICKET_LIMITER, `username:${userId}`))) {
      return c.json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": RATE_LIMIT_RETRY_AFTER_SEC });
    }

    let body: { username?: unknown };
    try {
      body = await c.req.json<{ username?: unknown }>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const checked = checkUsername(body?.username);
    if (!checked.ok) return c.json({ error: checked.error, code: "INVALID_USERNAME" as const }, 400);

    const d1 = drizzle(c.env.DB, d1DrizzleOptions(c.env));
    const [user] = await d1Query(d1.select({ matchId: users.matchId }).from(users).where(eq(users.id, userId)));
    if (!user) return c.json({ error: "Player not found" }, 404);
    if (user.matchId) return c.json({ error: "You can't change your name during a match." }, 409);

    const result = await renameUser(d1UserStore(d1), userId, checked.username);
    if (result === "missing") return c.json({ error: "Player not found" }, 404);
    if (result === "taken") {
      return c.json({ error: "That name is already taken.", code: "USERNAME_TAKEN" as const }, 409);
    }
    return c.json({ username: checked.username }, 200);
  })
  // "Leave queue": takes the player out of their region's lobby queue. They are then asked to choose stats again the
  // next time they ask `/api/join`. 409 if a match has already been made for them (they must play it).
  .post("/api/lobby/leave", async (c) => {
    const auth = await authenticate(c);
    if (!auth) return c.json({ error: "Invalid or expired session token" }, 401);
    const { userId } = auth;
    if (!(await isWithinRateLimit(c.env.TICKET_LIMITER, `lobby-leave:${userId}`))) {
      return c.json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": RATE_LIMIT_RETRY_AFTER_SEC });
    }

    const d1 = drizzle(c.env.DB, d1DrizzleOptions(c.env));
    const [user] = await d1Query(d1.select({ matchId: users.matchId }).from(users).where(eq(users.id, userId)));
    if (!user) return c.json({ error: "Player not found" }, 404);
    if (user.matchId) return c.json({ error: "Your match has already started" }, 409);

    const continent = resolveContinent(c.req.raw.cf?.continent);
    const lobby = c.env.LOBBY.get(c.env.LOBBY.idFromName(continent), { locationHint: locationHintFor(continent) });
    await lobby.leave(continent, userId);
    return c.json({ ok: true as const }, 200);
  })
  // "Back to lobby": releases the player from a match they are out of (eliminated, or the match has ended).
  .post("/api/match/leave", async (c) => {
    const auth = await authenticate(c);
    if (!auth) return c.json({ error: "Invalid or expired session token" }, 401);
    const { userId } = auth;
    if (!(await isWithinRateLimit(c.env.TICKET_LIMITER, `leave:${userId}`))) {
      return c.json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": RATE_LIMIT_RETRY_AFTER_SEC });
    }

    const d1 = drizzle(c.env.DB, d1DrizzleOptions(c.env));
    const [user] = await d1Query(d1.select({ matchId: users.matchId }).from(users).where(eq(users.id, userId)));
    if (!user) return c.json({ error: "Player not found" }, 404);
    if (!user.matchId) return c.json({ ok: true as const }, 200);

    const [match] = await d1Query(d1.select().from(matches).where(eq(matches.id, user.matchId)));
    const parsed = parseMatchId(user.matchId);
    let free = !match || match.status === "FINISHED";
    if (!free && parsed) {
      try {
        free = await getRoomStub(c.env, user.matchId, parsed.continent).canLeave(userId);
      } catch (err) {
        console.warn(`Could not ask ${user.matchId} whether ${userId} may leave:`, err);
        return c.json({ error: "The match is temporarily unavailable" }, 503);
      }
    }
    if (!free) return c.json({ error: "You are still in the match" }, 409);

    await d1Query(
      d1
        .update(users)
        .set({ matchId: null })
        .where(and(eq(users.id, userId), eq(users.matchId, user.matchId))),
    );
    return c.json({ ok: true as const }, 200);
  })
  // Upgrades an authenticated WebSocket request after validating the room-bound ticket and
  // forwarding the verified user id via X-Player-Id to the GameRoom Durable Object.
  .get("/ws/:roomId", async (c) => {
    const secret = requireJwtSecret(c.env);
    if (c.req.header("Upgrade") !== "websocket") {
      return c.text("Expected WebSocket", 426);
    }

    const matchId = c.req.param("roomId");
    const parsedRoom = parseMatchId(matchId);
    if (!parsedRoom) {
      return c.text("Invalid match id", 400);
    }

    const ticket = c.req.query("ticket");
    if (!ticket) return c.text("Missing WebSocket ticket", 401);

    const userId = await verifyWsTicket(ticket, secret, matchId);
    if (!userId) {
      return c.text("Invalid or expired WebSocket ticket", 401);
    }

    const stub = getRoomStub(c.env, matchId, parsedRoom.continent);
    const headers = new Headers(c.req.raw.headers);
    // `set` replaces any client-supplied value, and only the verified user id is forwarded. The room reads
    // everything else about the player (name, stats, building) from its own roster, and turns away anyone not on it.
    headers.set("X-Player-Id", userId);

    return stub.fetch(new Request(c.req.url, { headers }));
  });

export type AppType = typeof app;
export default app;
