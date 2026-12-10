/**
 * Username allocation on first sign-in: generated `Hero-xxxxxxxx` names, case-insensitive uniqueness
 * enforced by the real D1 migrations, and retry with a fresh suffix when a name is taken.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { type UserProfile, users } from "../db/d1-schema";
import {
  candidateUsername,
  d1UserStore,
  findOrCreateUser,
  type GoogleUser,
  isUniqueViolation,
  type NewUser,
  randomHexSuffix,
  renameUser,
  toPublicProfile,
  USERNAME_MAX_LENGTH,
  type UserStore,
} from "../user-provisioning";

const D1_MIGRATIONS = join(import.meta.dir, "../../drizzle-d1/migrations");

/** A `users` table built from the real D1 migrations, so the unique index under test is the shipped one. */
function openUsersDb(): Database {
  const db = new Database(":memory:");
  const files = readdirSync(D1_MIGRATIONS)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    for (const statement of readFileSync(join(D1_MIGRATIONS, file), "utf8").split("--> statement-breakpoint")) {
      if (statement.trim()) db.run(statement);
    }
  }
  return db;
}

/** `UserStore` over SQLite with the same conflict behavior as D1's `INSERT ... ON CONFLICT DO NOTHING`. */
function sqliteStore(db: Database): UserStore {
  return {
    async findByGoogleSub(googleSub) {
      const row = db
        .query("SELECT id, google_sub AS googleSub, email, username FROM users WHERE google_sub = ?")
        .get(googleSub);
      return (row ?? undefined) as UserProfile | undefined;
    },
    async insertIgnoringConflicts(u: NewUser) {
      db.query(
        `INSERT OR IGNORE INTO users (id, google_sub, email, username, weapon_bonus, armor_bonus)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(u.id, u.googleSub, u.email, u.username, u.weaponBonus ?? 0, u.armorBonus ?? 0);
    },
    async updateUsername(id, username) {
      try {
        const result = db.query("UPDATE users SET username = ? WHERE id = ?").run(username, id);
        return result.changes > 0 ? "ok" : "missing";
      } catch (err) {
        if (isUniqueViolation(err)) return "taken";
        throw err;
      }
    },
  };
}

const named = (name: string, sub = `sub-${name}`): GoogleUser => ({
  googleSub: sub,
  email: `${sub}@example.com`,
  name,
  isDefaultHero: false,
});
const noName = (sub: string): GoogleUser => ({
  googleSub: sub,
  email: `${sub}@example.com`,
  name: "Hero",
  isDefaultHero: true,
});

/** Returns each given suffix in turn, then fails the test if more are requested. */
function sequence(...values: string[]): () => string {
  let i = 0;
  return () => {
    if (i >= values.length) throw new Error("more suffixes requested than expected");
    return values[i++];
  };
}

describe("username candidates", () => {
  test("random suffixes are 8 lowercase hex characters", () => {
    for (let i = 0; i < 50; i++) expect(randomHexSuffix()).toMatch(/^[0-9a-f]{8}$/);
  });

  test("a default name is always Hero- plus a suffix", () => {
    expect(candidateUsername({ name: "Hero", isDefaultHero: true }, 0, () => "0a1b2c3d")).toBe("Hero-0a1b2c3d");
    expect(candidateUsername({ name: "Hero", isDefaultHero: true }, 3, () => "ffffffff")).toBe("Hero-ffffffff");
  });

  test("a Google name is used as is first, then gets a suffix", () => {
    expect(candidateUsername({ name: "Player One", isDefaultHero: false }, 0, () => "unused")).toBe("Player One");
    expect(candidateUsername({ name: "Player One", isDefaultHero: false }, 1, () => "0a1b2c3d")).toBe(
      "Player One-0a1b2c3d",
    );
  });

  test("a long Google name is shortened so the suffixed name still fits", () => {
    const long = "ABCDEFGHIJKLMNOPQRST"; // 20 characters
    const name = candidateUsername({ name: long, isDefaultHero: false }, 1, () => "0a1b2c3d");
    expect(name).toBe("ABCDEFGHIJK-0a1b2c3d");
    expect(name.length).toBeLessThanOrEqual(USERNAME_MAX_LENGTH);
    // No dangling space before the dash when the cut lands after a space.
    expect(candidateUsername({ name: "Ann Marie Smith Jr", isDefaultHero: false }, 1, () => "0a1b2c3d")).toBe(
      "Ann Marie S-0a1b2c3d",
    );
    expect(candidateUsername({ name: "John Smith Junior", isDefaultHero: false }, 1, () => "0a1b2c3d")).toBe(
      "John Smith-0a1b2c3d",
    );
  });
});

describe("unique username index", () => {
  test("rejects the same name ignoring case, but allows different names", () => {
    const db = openUsersDb();
    const insert = (id: string, sub: string, name: string) =>
      db.query("INSERT INTO users (id, google_sub, email, username) VALUES (?, ?, 'e@x.com', ?)").run(id, sub, name);
    insert("1", "s1", "Hero-0a1b2c3d");
    expect(() => insert("2", "s2", "hero-0A1B2C3D")).toThrow(/UNIQUE/);
    expect(() => insert("3", "s3", "Hero-0a1b2c3e")).not.toThrow();
  });
});

describe("findOrCreateUser", () => {
  test("creates a Hero-xxxxxxxx user for an account with no usable name", async () => {
    const store = sqliteStore(openUsersDb());
    const user = await findOrCreateUser(store, noName("a"), () => "id-a", sequence("0a1b2c3d"));
    expect(user?.username).toBe("Hero-0a1b2c3d");
  });

  test("returns the existing user and does not generate a name again", async () => {
    const store = sqliteStore(openUsersDb());
    const first = await findOrCreateUser(store, noName("a"), () => "id-a", sequence("0a1b2c3d"));
    const again = await findOrCreateUser(store, noName("a"), () => "id-other", sequence());
    expect(again?.id).toBe(first?.id);
    expect(again?.username).toBe("Hero-0a1b2c3d");
  });

  test("retries with a new suffix when the generated name is taken", async () => {
    const store = sqliteStore(openUsersDb());
    await findOrCreateUser(store, noName("a"), () => "id-a", sequence("0a1b2c3d"));
    const user = await findOrCreateUser(store, noName("b"), () => "id-b", sequence("0a1b2c3d", "0a1b2c3d", "11223344"));
    expect(user?.username).toBe("Hero-11223344");
  });

  test("a taken Google name falls back to a suffixed name, ignoring case", async () => {
    const store = sqliteStore(openUsersDb());
    const first = await findOrCreateUser(store, named("Player One", "a"), () => "id-a", sequence());
    const second = await findOrCreateUser(store, named("player one", "b"), () => "id-b", sequence("0a1b2c3d"));
    expect(first?.username).toBe("Player One");
    expect(second?.username).toBe("player one-0a1b2c3d");
  });

  test("gives up with null after repeated collisions instead of looping", async () => {
    const store = sqliteStore(openUsersDb());
    await findOrCreateUser(store, noName("a"), () => "id-a", sequence("0a1b2c3d"));
    let ids = 0;
    const user = await findOrCreateUser(
      store,
      noName("b"),
      () => `id-b${ids++}`,
      () => "0a1b2c3d",
    );
    expect(user).toBeNull();
    expect(ids).toBe(5);
  });

  test("a concurrent sign-in of the same account creates one user, not a duplicate or an error", async () => {
    const store = sqliteStore(openUsersDb());
    const [x, y] = await Promise.all([
      findOrCreateUser(store, noName("same"), () => "id-x", sequence("aaaaaaaa")),
      findOrCreateUser(store, noName("same"), () => "id-y", sequence("bbbbbbbb")),
    ]);
    expect(x).not.toBeNull();
    expect(y?.id).toBe(x?.id);
  });
});

describe("d1UserStore", () => {
  /** A stand-in for the Drizzle D1 query builder that records what the store asks of it. */
  function fakeDb(rows: unknown[]) {
    const calls: string[] = [];
    const db = {
      select: () => ({ from: () => ({ where: async () => (calls.push("select"), rows) }) }),
      insert: () => ({
        values: (v: unknown) => ({
          onConflictDoNothing: async () => void calls.push(`insert:${(v as { username: string }).username}`),
        }),
      }),
    };
    return { db: db as never, calls };
  }

  test("finds a user by Google account, or nothing", async () => {
    const user = { id: "u1", username: "Hero-1" };
    expect(await d1UserStore(fakeDb([user]).db).findByGoogleSub("sub")).toBe(user as never);
    expect(await d1UserStore(fakeDb([]).db).findByGoogleSub("sub")).toBeUndefined();
  });

  test("inserts a new user, ignoring conflicts", async () => {
    const { db, calls } = fakeDb([]);
    await d1UserStore(db).insertIgnoringConflicts({
      id: "u1",
      googleSub: "s",
      email: "e",
      username: "Hero-1",
      weaponBonus: 0,
      armorBonus: 0,
    });
    expect(calls).toEqual(["insert:Hero-1"]);
  });

  /** A stand-in for `db.update(...).set(...).where(...).returning(...)` that resolves or rejects as told. */
  const updateDb = (outcome: () => Promise<unknown[]>) =>
    ({ update: () => ({ set: () => ({ where: () => ({ returning: outcome }) }) }) }) as never;

  test("renaming reports ok when a row changed and missing when none did", async () => {
    expect(await d1UserStore(updateDb(async () => [{ id: "u1" }])).updateUsername("u1", "New")).toBe("ok");
    expect(await d1UserStore(updateDb(async () => [])).updateUsername("u1", "New")).toBe("missing");
  });

  test("renaming reports taken when the unique index rejects the name, and rethrows any other failure", async () => {
    const taken = updateDb(async () => {
      throw new Error("D1_ERROR: UNIQUE constraint failed: index 'users_username_lower_unique'");
    });
    expect(await d1UserStore(taken).updateUsername("u1", "Bob")).toBe("taken");
    const down = updateDb(async () => {
      throw new Error("D1 is down");
    });
    await expect(d1UserStore(down).updateUsername("u1", "Bob")).rejects.toThrow("D1 is down");
  });
});

describe("findOrCreateUser defaults", () => {
  test("without injected generators it creates a user with a random UUID and a Hero- name", async () => {
    const inserted: NewUser[] = [];
    const store: UserStore = {
      findByGoogleSub: async () => (inserted[0] ? ({ ...inserted[0] } as never) : undefined),
      insertIgnoringConflicts: async (u) => void inserted.push(u),
      updateUsername: async () => "ok",
    };
    const user = await findOrCreateUser(store, {
      googleSub: "s1",
      email: "p@example.com",
      name: "Pat",
      isDefaultHero: false,
    });
    expect(user).not.toBeNull();
    expect(inserted[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe("users table definition", () => {
  test("usernames are unique ignoring case", () => {
    const [index] = getTableConfig(users).indexes;
    expect(index.config).toMatchObject({ name: "users_username_lower_unique", unique: true });
  });
});

describe("toPublicProfile", () => {
  test("keeps the game data and drops the e-mail address and Google id", () => {
    const row = {
      id: "u1",
      googleSub: "sub-1",
      email: "player@example.com",
      username: "Hero",
      weaponBonus: 2,
      armorBonus: 1,
      matchId: null,
    };
    const profile = toPublicProfile(row as never);
    expect(profile).toEqual({ id: "u1", username: "Hero", weaponBonus: 2, armorBonus: 1 });
    expect(Object.keys(profile).sort()).toEqual(["armorBonus", "id", "username", "weaponBonus"]);
  });
});

describe("renameUser", () => {
  async function twoUsers() {
    const db = openUsersDb();
    const store = sqliteStore(db);
    const a = await findOrCreateUser(store, named("Alice"));
    const b = await findOrCreateUser(store, named("Bob"));
    return { store, db, a: a!, b: b! };
  }
  const nameOf = (db: Database, id: string) =>
    (db.query("SELECT username FROM users WHERE id = ?").get(id) as { username: string }).username;

  test("changes the name", async () => {
    const { store, db, a } = await twoUsers();
    expect(await renameUser(store, a.id, "Alice The Bold")).toBe("ok");
    expect(nameOf(db, a.id)).toBe("Alice The Bold");
  });

  test("a name another player has is refused, whatever its capitals, and the old name is kept", async () => {
    const { store, db, a } = await twoUsers();
    expect(await renameUser(store, a.id, "Bob")).toBe("taken");
    expect(await renameUser(store, a.id, "bOB")).toBe("taken");
    expect(nameOf(db, a.id)).toBe("Alice");
  });

  test("a player may change the capitals of their own name", async () => {
    const { store, db, a } = await twoUsers();
    expect(await renameUser(store, a.id, "ALICE")).toBe("ok");
    expect(nameOf(db, a.id)).toBe("ALICE");
  });

  test("an unknown player is reported missing", async () => {
    const { store } = await twoUsers();
    expect(await renameUser(store, "no-such-id", "Whoever")).toBe("missing");
  });
});

describe("isUniqueViolation", () => {
  test("recognises a unique-index conflict in the message or in the cause, and nothing else", () => {
    expect(
      isUniqueViolation(new Error("D1_ERROR: UNIQUE constraint failed: index 'users_username_lower_unique'")),
    ).toBe(true);
    expect(
      isUniqueViolation(new Error("Failed query", { cause: new Error("UNIQUE constraint failed: users.x") })),
    ).toBe(true);
    expect(isUniqueViolation("UNIQUE constraint failed")).toBe(true);
    expect(isUniqueViolation(new Error("D1 is down"))).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
  });
});
