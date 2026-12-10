/**
 * First-sign-in account creation. A user row is created the first time a Google account signs in, with a
 * username that is unique (case-insensitively; enforced by the `users_username_lower_unique` index).
 *
 * Names are never checked by scanning existing rows. Instead the insert is attempted and, if the unique
 * index rejects it, retried with a fresh random suffix, so two sign-ups racing for the same name cannot
 * both succeed and the cost does not grow with the number of users.
 */

import { eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import { USERNAME_MAX_LENGTH } from "shared/username";
import { d1Query } from "./cf-async";
import { type UserProfile, users } from "./db/d1-schema";

export { USERNAME_MAX_LENGTH };

/** Random suffix length: 8 hex characters (32 bits). */
const SUFFIX_HEX_LENGTH = 8;
/** `-` plus the hex suffix. */
const SUFFIX_LENGTH = 1 + SUFFIX_HEX_LENGTH;
/** Insert attempts before giving up; a retry only happens on a 1-in-4-billion name collision. */
const MAX_PROVISION_ATTEMPTS = 5;

export type GoogleUser = {
  googleSub: string;
  email: string;
  /** Google's display name cleaned up as a username, or "Hero" when `isDefaultHero`. */
  name: string;
  /** True when Google gave us no usable name (none, or nothing left once unusable characters are dropped), so a generated `Hero-xxxxxxxx` name is used. */
  isDefaultHero: boolean;
};

export type NewUser = typeof users.$inferInsert;

/** The two database operations provisioning needs, so the retry logic can be tested without D1. */
export type UserStore = {
  findByGoogleSub(googleSub: string): Promise<UserProfile | undefined>;
  /** Inserts the user; a unique-constraint conflict (username, Google id or id) is silently ignored. */
  insertIgnoringConflicts(user: NewUser): Promise<void>;
  /** Changes a user's username: "taken" when another user has it (ignoring case), "missing" when there is no such user. */
  updateUsername(id: string, username: string): Promise<"ok" | "taken" | "missing">;
};

/** Eight random lowercase hex characters. */
export function randomHexSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SUFFIX_HEX_LENGTH / 2));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The username to try on a given attempt. A generated default is always `Hero-<hex>`. A name from Google is
 * tried as is first, and falls back to `<name>-<hex>` (name shortened to fit 20 characters) if it is taken.
 */
export function candidateUsername(
  user: Pick<GoogleUser, "name" | "isDefaultHero">,
  attempt: number,
  hex: () => string = randomHexSuffix,
): string {
  if (!user.isDefaultHero && attempt === 0) return user.name;
  const base = user.name.slice(0, USERNAME_MAX_LENGTH - SUFFIX_LENGTH).trimEnd();
  return `${base}-${hex()}`;
}

/**
 * Returns the user for this Google account, creating it on first sign-in. Returns null if no free username
 * could be inserted after several attempts.
 *
 * `insertIgnoringConflicts` cannot tell *why* an insert was ignored, so success is detected by reading the
 * row back: it exists if this insert won or if a concurrent sign-in of the same account created it, and
 * it is missing only when the username (or id) was taken, in which case we retry with a new suffix.
 */
export async function findOrCreateUser(
  store: UserStore,
  googleUser: GoogleUser,
  newId: () => string = () => crypto.randomUUID(),
  hex: () => string = randomHexSuffix,
): Promise<UserProfile | null> {
  const existing = await store.findByGoogleSub(googleUser.googleSub);
  if (existing) return existing;

  for (let attempt = 0; attempt < MAX_PROVISION_ATTEMPTS; attempt++) {
    await store.insertIgnoringConflicts({
      id: newId(),
      googleSub: googleUser.googleSub,
      email: googleUser.email,
      username: candidateUsername(googleUser, attempt, hex),
      weaponBonus: 0,
      armorBonus: 0,
    });
    const created = await store.findByGoogleSub(googleUser.googleSub);
    if (created) return created;
  }
  return null;
}

/** Whether a database error is a unique-index conflict (D1 reports it in the message, sometimes on the error's cause). */
export function isUniqueViolation(err: unknown): boolean {
  const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
  return /UNIQUE constraint failed/i.test(text(err)) || /UNIQUE constraint failed/i.test(text((err as Error)?.cause));
}

/** Backs `UserStore` with the global D1 `users` table. */
export function d1UserStore(db: DrizzleD1Database): UserStore {
  return {
    async findByGoogleSub(googleSub) {
      const [row] = await d1Query(db.select().from(users).where(eq(users.googleSub, googleSub)));
      return row;
    },
    async insertIgnoringConflicts(user) {
      await d1Query(db.insert(users).values(user).onConflictDoNothing());
    },
    async updateUsername(id, username) {
      try {
        const changed = await d1Query(
          db.update(users).set({ username }).where(eq(users.id, id)).returning({ id: users.id }),
        );
        return changed.length > 0 ? "ok" : "missing";
      } catch (err) {
        // The unique index on the lower-cased username rejected it: someone else has that name.
        if (isUniqueViolation(err)) return "taken";
        throw err;
      }
    },
  };
}

/** The part of a user row that is sent to the client. */
export type PublicUserProfile = Pick<UserProfile, "id" | "username" | "weaponBonus" | "armorBonus">;

/**
 * Projects a D1 `UserProfile` row into `PublicUserProfile` for API responses. The e-mail address and Google
 * account id are never sent to the client: it has no use for them, and keeping them server-side means a
 * stolen session token cannot be used to read them back.
 */
export function toPublicProfile(profile: UserProfile): PublicUserProfile {
  return {
    id: profile.id,
    username: profile.username,
    weaponBonus: profile.weaponBonus,
    armorBonus: profile.armorBonus,
  };
}

/**
 * Gives a user a new username, already checked against the naming rules (`checkUsername`). Names must be unique
 * ignoring case; the database enforces that, so two players asking for the same name at once cannot both get it.
 */
export function renameUser(store: UserStore, id: string, username: string): Promise<"ok" | "taken" | "missing"> {
  return store.updateUsername(id, username);
}
