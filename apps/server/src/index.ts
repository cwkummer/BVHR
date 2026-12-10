/**
 * Cloudflare Worker HTTP/WebSocket entry point built with Hono.
 * Responsibilities:
 *  - Health check (`/api/health`) and authenticated profile lookup (`/api/me`).
 *  - Google OAuth sign-in (`/api/auth/google`) with unique username assignment (`Hero-xxxxxxxx` fallback).
 *  - One join route (`/api/join`) that puts a player where they belong: in their match (with a WebSocket ticket),
 *    on the results of a match that has ended, or in their region's lobby queue. "Back to lobby" is `/api/match/leave`.
 *  - WebSocket upgrade routing (`/ws/:matchId`) with ticket verification and forwarding of the verified user id (`X-Player-Id`)
 *    to that match's `GameRoom` Durable Object.
 */
import { Hono, type Context } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { and, eq } from "drizzle-orm";
import { matches, users, type UserProfile } from "./db/d1-schema";
import type { GameRoom } from "./game-room";
import type { Lobby } from "./lobby";
import type { MatchConfigEnv } from "./match-config";
import { parseMatchId } from "shared/shard-config";
import type { LobbyStatus, MatchResults } from "shared/protocol";
import {
  RATE_LIMITED_MESSAGE,
  RATE_LIMIT_RETRY_AFTER_SEC,
  clientIpKey,
  isWithinRateLimit
} from "./http-rate-limit";
import { d1UserStore, findOrCreateUser, type GoogleUser } from "./user-provisioning";
import { requireGoogleClientId, requireJwtSecret } from "./config";
import { isValidStatArray } from "./duel/rules";
import { locationHintFor, resolveContinent } from "./regions";
import {
  GoogleKeysUnavailableError,
  mintSessionToken,
  mintWsTicket,
  verifyGoogleIdTokenWithJwks,
  verifySessionToken,
  verifyWsTicket
} from "./auth";
export { GameRoom } from "./game-room";
export { Lobby } from "./lobby";

export type Env = MatchConfigEnv & {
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
};

/** The room (Durable Object) for match `matchId`, placed near the match's region. */
function getRoomStub(env: Env, matchId: string, continent: Parameters<typeof locationHintFor>[0]) {
  return env.GAME_ROOM.get(env.GAME_ROOM.idFromName(matchId), { locationHint: locationHintFor(continent) });
}

type PublicUserProfile = Pick<
  UserProfile,
  "id" | "username" | "xp" | "gold" | "attack" | "defense" | "stamina" | "weaponBonus" | "armorBonus"
> & {
  /** False until the player has made their one-time stat choice; they cannot join a game before that. */
  statsChosen: boolean;
};

/**
 * Projects a D1 `UserProfile` row into `PublicUserProfile` for API responses. The e-mail address and Google
 * account id are never sent to the client: it has no use for them, and keeping them server-side means a
 * stolen session token cannot be used to read them back.
 */
function toPublicProfile(profile: UserProfile): PublicUserProfile {
  return {
    id: profile.id,
    username: profile.username,
    xp: profile.xp,
    gold: profile.gold,
    attack: profile.attack,
    defense: profile.defense,
    stamina: profile.stamina,
    weaponBonus: profile.weaponBonus,
    armorBonus: profile.armorBonus,
    statsChosen: isValidStatArray(profile)
  };
}

/** Verifies the bearer token of a request; returns the user id, or null when it is missing, invalid or expired. */
async function authenticate(c: Context<{ Bindings: Env }>): Promise<{ secret: string; userId: string } | null> {
  const secret = requireJwtSecret(c.env);
  const userId = await verifySessionToken(c.req.header("Authorization"), secret);
  return userId ? { secret, userId } : null;
}

/**
 * True when the user has made their one-time stat choice (their Attack/Defense/Stamina form a valid stat
 * array). Joining a game needs it: the room cannot run duels for a player without stats.
 */
async function hasChosenStats(env: Env, userId: string): Promise<boolean> {
  const [row] = await drizzle(env.DB)
    .select({ attack: users.attack, defense: users.defense, stamina: users.stamina })
    .from(users)
    .where(eq(users.id, userId));
  return row !== undefined && isValidStatArray(row);
}

const STATS_NOT_CHOSEN = { error: "Choose your stats before joining a game", code: "STATS_NOT_CHOSEN" } as const;

const baseApp = new Hono<{ Bindings: Env }>();

// Global error boundary returning a uniform JSON 500 response on unhandled exceptions.
baseApp.onError((err, c) => {
  console.error("Unhandled worker error:", err);
  return c.json({ error: "Internal server error" }, 500);
});

const app = baseApp
  // Lightweight liveness probe for health checks.
  .get("/api/health", (c) => {
    return c.json({ ok: true, service: "bhvr-rpg-game" }, 200);
  })
  // Returns the authenticated caller's current D1 profile projection.
  .get("/api/me", async (c) => {
    const secret = requireJwtSecret(c.env);
    const userId = await verifySessionToken(c.req.header("Authorization"), secret);
    if (!userId) {
      return c.json({ error: "Invalid or expired session token" }, 401);
    }
    const d1 = drizzle(c.env.DB);
    const [profile] = await d1.select().from(users).where(eq(users.id, userId));
    if (!profile) {
      return c.json({ error: "Player not found" }, 404);
    }
    return c.json({ profile: toPublicProfile(profile) }, 200);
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

    const profile = await findOrCreateUser(d1UserStore(drizzle(c.env.DB)), googleUser);
    if (!profile) {
      return c.json({ error: "Unable to create user profile" }, 500);
    }

    const token = await mintSessionToken(secret, profile.id, profile.username);
    return c.json({ token, profile: toPublicProfile(profile) }, 200);
  })
  // The one-time stat choice: the player picks one of the allowed stat arrays and assigns it to Attack,
  // Defense and Stamina. Only works while the account's stats are still unchosen (0/0/0); the guard is in
  // the UPDATE itself, so two racing requests cannot both succeed.
  .post("/api/stats", async (c) => {
    const secret = requireJwtSecret(c.env);
    const userId = await verifySessionToken(c.req.header("Authorization"), secret);
    if (!userId) return c.json({ error: "Invalid or expired session token" }, 401);
    if (!(await isWithinRateLimit(c.env.TICKET_LIMITER, `stats:${userId}`))) {
      return c.json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": RATE_LIMIT_RETRY_AFTER_SEC });
    }

    let body: { attack?: unknown; defense?: unknown; stamina?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const chosen = { attack: body.attack, defense: body.defense, stamina: body.stamina };
    const { attack, defense, stamina } = chosen;
    if (
      typeof attack !== "number" || typeof defense !== "number" || typeof stamina !== "number" ||
      !Number.isInteger(attack) || !Number.isInteger(defense) || !Number.isInteger(stamina) ||
      !isValidStatArray({ attack, defense, stamina })
    ) {
      return c.json({ error: "Invalid stats: use 5, 4 and 3 in any order, or 4, 4 and 4" }, 400);
    }

    const d1 = drizzle(c.env.DB);
    const updated = await d1
      .update(users)
      .set({ attack, defense, stamina })
      .where(and(eq(users.id, userId), eq(users.attack, 0), eq(users.defense, 0), eq(users.stamina, 0)))
      .returning();
    if (updated.length === 0) {
      const [existing] = await d1.select({ id: users.id }).from(users).where(eq(users.id, userId));
      return existing
        ? c.json({ error: "Your stats are already chosen and cannot be changed" }, 409)
        : c.json({ error: "Player not found" }, 404);
    }
    return c.json({ profile: toPublicProfile(updated[0]) }, 200);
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

    const d1 = drizzle(c.env.DB);
    const [user] = await d1
      .select({ username: users.username, attack: users.attack, defense: users.defense, stamina: users.stamina, matchId: users.matchId })
      .from(users)
      .where(eq(users.id, userId));
    if (!user) return c.json({ error: "Player not found" }, 404);
    if (!isValidStatArray(user)) return c.json(STATS_NOT_CHOSEN, 403);

    // Already assigned to a match: back to it, however many times this is asked.
    if (user.matchId) {
      const [match] = await d1.select().from(matches).where(eq(matches.id, user.matchId));
      if (match?.status === "FINISHED" && match.resultsJson) {
        return c.json({ status: "results" as const, results: JSON.parse(match.resultsJson) as MatchResults }, 200);
      }
      if (match) {
        const wsTicket = await mintWsTicket(secret, userId, match.id, Date.now());
        return c.json({ status: "match" as const, roomId: match.id, wsTicket }, 200);
      }
      // The assignment points at a match that does not exist (it should never happen): free the player.
      await d1.update(users).set({ matchId: null }).where(and(eq(users.id, userId), eq(users.matchId, user.matchId)));
    }

    const continent = resolveContinent(c.req.raw.cf?.continent);
    const lobby = c.env.LOBBY.get(c.env.LOBBY.idFromName(continent), { locationHint: locationHintFor(continent) });
    const status: LobbyStatus = await lobby.join(continent, { userId, username: user.username });
    return c.json({ status: "lobby" as const, lobby: status }, 200);
  })
  // "Back to lobby": releases the player from a match they are out of (eliminated, or the match has ended).
  .post("/api/match/leave", async (c) => {
    const auth = await authenticate(c);
    if (!auth) return c.json({ error: "Invalid or expired session token" }, 401);
    const { userId } = auth;
    if (!(await isWithinRateLimit(c.env.TICKET_LIMITER, `leave:${userId}`))) {
      return c.json({ error: RATE_LIMITED_MESSAGE }, 429, { "Retry-After": RATE_LIMIT_RETRY_AFTER_SEC });
    }

    const d1 = drizzle(c.env.DB);
    const [user] = await d1.select({ matchId: users.matchId }).from(users).where(eq(users.id, userId));
    if (!user) return c.json({ error: "Player not found" }, 404);
    if (!user.matchId) return c.json({ ok: true as const }, 200);

    const [match] = await d1.select().from(matches).where(eq(matches.id, user.matchId));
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

    await d1.update(users).set({ matchId: null }).where(and(eq(users.id, userId), eq(users.matchId, user.matchId)));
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
    // everything else about the player from D1 itself (and 404s if the user no longer exists).
    headers.set("X-Player-Id", userId);

    return stub.fetch(new Request(c.req.url, { headers }));
  });

export type AppType = typeof app;
export default app;
