/**
 * Authentication and token utilities for Google OAuth ID token verification (via Google's
 * public JWKS with caching and single-flight refresh) and scoped HS256 JWT minting/verification
 * for long-lived session tokens vs. short-lived room-bound WebSocket tickets.
 */
import { sign, verify } from "hono/jwt";
import { usernameFromGoogleName } from "shared/username";

type GoogleJwk = JsonWebKey & {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
};

type JwksCache = {
  keys: Map<string, CryptoKey>;
  expiresAt: number;
};

type GoogleJwtHeader = {
  alg?: string;
  kid?: string;
  typ?: string;
};

type GoogleJwtPayload = {
  iss?: string;
  aud?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  exp?: number;
  nbf?: number;
};

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const JWKS_CACHE_TTL_MS = 3_600_000;
const JWKS_MIN_TTL_MS = 300_000;
const JWKS_MAX_TTL_MS = 21_600_000;
const JWKS_MIN_REFRESH_INTERVAL_MS = 30_000;
// After a failed refresh, keep serving the keys we have and do not retry for this long.
const JWKS_RETRY_AFTER_FAILURE_MS = 30_000;
const JWT_CLOCK_SKEW_SEC = 60;
// A ticket is used immediately after it is minted, and a reconnect mints a fresh one, so keep it short.
const WS_TICKET_TTL_SEC = 20;
// Sessions cannot be revoked, so keep them short; the client renews an expired one silently with Google.
const SESSION_TTL_SEC = 60 * 60 * 2;

// Module-level JWKS key cache and single-flight fetch promise to avoid thundering herds.
let jwksCache: JwksCache | null = null;
let inFlightJwks: Promise<Map<string, CryptoKey>> | null = null;
let lastJwksFetchAt = 0;

/**
 * Thrown when Google's signing keys cannot be fetched and no previously fetched keys exist, so a token
 * cannot be judged either way. Callers should answer 503 (our outage), not 401 (bad credential).
 */
export class GoogleKeysUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Google signing keys are unavailable");
    this.name = "GoogleKeysUnavailableError";
    this.cause = cause;
  }
}

/** Clears the cached Google keys. Intended for tests. */
export function resetGoogleKeyCache(): void {
  jwksCache = null;
  inFlightJwks = null;
  lastJwksFetchAt = 0;
}

/**
 * Decodes a base64url-encoded string (JWT header, payload, or signature) into raw bytes.
 */
export function base64UrlDecodeToBytes(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decodes a base64url-encoded JSON segment into a typed object.
 */
export function base64UrlDecodeJson<T>(segment: string): T {
  const jsonText = new TextDecoder().decode(base64UrlDecodeToBytes(segment));
  return JSON.parse(jsonText) as T;
}

/**
 * Extracts `max-age` from a `Cache-Control` header and clamps it between `JWKS_MIN_TTL_MS`
 * and `JWKS_MAX_TTL_MS`, falling back to `JWKS_CACHE_TTL_MS` if absent.
 */
export function parseCacheMaxAgeMs(cacheControl: string | null): number {
  const match = cacheControl?.match(/max-age=(\d+)/i);
  if (!match) return JWKS_CACHE_TTL_MS;
  const parsedMs = Number(match[1]) * 1000;
  return Math.min(JWKS_MAX_TTL_MS, Math.max(JWKS_MIN_TTL_MS, parsedMs));
}

/**
 * Retrieves Google's RSA signing keys indexed by `kid`, using cached keys when fresh and
 * deduplicating concurrent network refreshes. Respects `JWKS_MIN_REFRESH_INTERVAL_MS` when
 * `forceRefresh` is requested for an unknown `kid` (e.g., after key rotation).
 *
 * If a refresh fails, previously fetched keys are served (even past their expiry) and the next attempt
 * is deferred, so a Google outage does not stop existing players from signing in. Only when there are
 * no keys at all does it throw `GoogleKeysUnavailableError`.
 */
async function getGoogleKeyMap(forceRefresh = false): Promise<Map<string, CryptoKey>> {
  const now = Date.now();
  if (jwksCache && now < jwksCache.expiresAt) {
    if (!forceRefresh || now - lastJwksFetchAt < JWKS_MIN_REFRESH_INTERVAL_MS) {
      return jwksCache.keys;
    }
  }
  if (inFlightJwks !== null) {
    return inFlightJwks;
  }

  inFlightJwks = (async () => {
    try {
      return await fetchGoogleKeys();
    } catch (err) {
      if (jwksCache) {
        console.warn("Refreshing Google signing keys failed; serving cached keys:", err);
        const failedAt = Date.now();
        lastJwksFetchAt = failedAt;
        jwksCache.expiresAt = failedAt + JWKS_RETRY_AFTER_FAILURE_MS;
        return jwksCache.keys;
      }
      throw new GoogleKeysUnavailableError(err);
    }
  })().finally(() => {
    inFlightJwks = null;
  });

  return inFlightJwks;
}

/**
 * Downloads and imports Google's current signing keys and stores them in the cache.
 */
async function fetchGoogleKeys(): Promise<Map<string, CryptoKey>> {
  const res = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google JWKS (${res.status})`);
  }

  const data = (await res.json()) as { keys?: GoogleJwk[] };
  const rawKeys = Array.isArray(data.keys) ? data.keys : [];
  const keyMap = new Map<string, CryptoKey>();

  for (const jwk of rawKeys) {
    if (!jwk.kid || jwk.kty !== "RSA") continue;
    if (jwk.use && jwk.use !== "sig") continue;
    const imported = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
      "verify",
    ]);
    keyMap.set(jwk.kid, imported);
  }

  const fetchedAt = Date.now();
  const ttlMs = parseCacheMaxAgeMs(res.headers.get("Cache-Control"));
  lastJwksFetchAt = fetchedAt;
  jwksCache = {
    keys: keyMap,
    expiresAt: fetchedAt + ttlMs,
  };
  return keyMap;
}

/**
 * Verifies a Google ID token JWT against Google's JWKS public keys and validates standard claims
 * (`iss`, `aud`, `exp`, `nbf`, `sub`, `email`, `email_verified`). Also turns the display name into
 * a valid username and flags whether a fallback "Hero" name was used.
 */
export async function verifyGoogleIdTokenWithJwks(
  idToken: string,
  expectedClientId: string,
): Promise<{ googleSub: string; email: string; name: string; isDefaultHero: boolean }> {
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("Malformed ID token");
  }

  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  const header = base64UrlDecodeJson<GoogleJwtHeader>(encodedHeader);
  const payload = base64UrlDecodeJson<GoogleJwtPayload>(encodedPayload);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported token algorithm or missing kid");
  }

  let keyMap = await getGoogleKeyMap(false);
  let cryptoKey = keyMap.get(header.kid);
  // If the token references a kid not in cache, attempt one forced refresh in case keys rotated.
  if (!cryptoKey) {
    keyMap = await getGoogleKeyMap(true);
    cryptoKey = keyMap.get(header.kid);
  }
  if (!cryptoKey) {
    throw new Error("No matching Google JWK found");
  }

  const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const signatureBytes = base64UrlDecodeToBytes(encodedSignature);
  const validSig = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    signatureBytes as Uint8Array<ArrayBuffer>,
    signingInput,
  );
  if (!validSig) {
    throw new Error("Invalid Google ID token signature");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const validIssuer = payload.iss === "https://accounts.google.com" || payload.iss === "accounts.google.com";
  const validAud = payload.aud === expectedClientId;
  const validExp = typeof payload.exp === "number" && payload.exp > nowSec;
  const validNbf = payload.nbf === undefined || payload.nbf <= nowSec + JWT_CLOCK_SKEW_SEC;

  if (
    !validIssuer ||
    !validAud ||
    !validExp ||
    !validNbf ||
    !payload.sub ||
    !payload.email ||
    payload.email_verified !== true
  ) {
    throw new Error("Invalid Google ID token claims");
  }

  // The starting name is the Google display name, cleaned to the characters names may contain. The e-mail address is
  // never used for a name (it would show part of it to every opponent): with no usable display name the player is
  // given a generated "Hero-..." name. Either way they can change it.
  const googleName = usernameFromGoogleName(payload.name);
  const isDefaultHero = googleName === null;
  const cleanName = googleName ?? "Hero";

  return {
    googleSub: payload.sub,
    email: payload.email.toLowerCase(),
    name: cleanName,
    isDefaultHero,
  };
}

/**
 * Mints a 2-hour HS256 session JWT scoped to `scope: "session"` for REST/RPC API authentication.
 */
export async function mintSessionToken(
  secret: string,
  userId: string,
  username: string,
  nowMs = Date.now(),
): Promise<string> {
  return sign(
    {
      sub: userId,
      username,
      scope: "session",
      exp: Math.floor(nowMs / 1000) + SESSION_TTL_SEC,
    },
    secret,
  );
}

/**
 * Verifies a `Bearer <token>` header for a session JWT and returns `sub` (`userId`),
 * or `null` if missing, malformed, expired, or not carrying `scope: "session"`.
 */
export async function verifySessionToken(authHeader: string | undefined, secret: string): Promise<string | null> {
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return null;

  try {
    const payload = (await verify(token, secret, "HS256")) as { sub?: string; scope?: string };
    if (payload.scope !== "session" || !payload.sub) return null;
    return payload.sub;
  } catch {
    return null;
  }
}

/**
 * Mints a short-lived (20s) HS256 WebSocket upgrade ticket scoped to `scope: "ws"`
 * and bound to a specific `roomId`.
 */
export async function mintWsTicket(
  secret: string,
  userId: string,
  roomId: string,
  nowMs = Date.now(),
): Promise<string> {
  const nowSec = Math.floor(nowMs / 1000);
  return sign(
    {
      sub: userId,
      roomId,
      scope: "ws",
      exp: nowSec + WS_TICKET_TTL_SEC,
    },
    secret,
  );
}

/**
 * Verifies a WebSocket ticket and checks that its `scope` is `"ws"` and its `roomId`
 * matches `expectedRoomId`, returning `sub` (`userId`) or `null` if invalid/expired.
 */
export async function verifyWsTicket(ticket: string, secret: string, expectedRoomId: string): Promise<string | null> {
  try {
    const payload = (await verify(ticket, secret, "HS256")) as {
      sub?: string;
      roomId?: string;
      scope?: string;
    };
    if (payload.scope !== "ws" || !payload.sub || payload.roomId !== expectedRoomId) {
      return null;
    }
    return payload.sub;
  } catch {
    return null;
  }
}
