/**
 * The questions the room asks of its roster all the time, written so that each reads only the rows it is about: every
 * one has a condition that a partial index on the roster (see `db/do-schema.ts`) covers, so the database does not
 * look at the whole roster to answer it. They return the query, not the rows, so a test can ask the database how it
 * would run it.
 */
import { and, asc, eq, inArray, isNotNull, isNull, lte, min } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { roster } from "../db/do-schema";

type Db = DrizzleSqliteDODatabase;

/** Players who are alive and on a trip. */
export const travellers = (db: Db) =>
  db
    .select()
    .from(roster)
    .where(and(isNull(roster.place), isNotNull(roster.travelTo)));

/** Trips that have reached their destination by `now`, in the order they arrived. */
export const dueArrivals = (db: Db, now: number) =>
  db
    .select()
    .from(roster)
    .where(and(isNull(roster.place), isNotNull(roster.travelTo), lte(roster.arrivesAt, now)))
    .orderBy(asc(roster.arrivesAt), asc(roster.playerId));

/** When the next trip ends (null when nobody is travelling). */
export const nextArrival = (db: Db) =>
  db
    .select({ next: min(roster.arrivesAt) })
    .from(roster)
    .where(and(isNull(roster.place), isNotNull(roster.travelTo)));

/** Alive players who are away from the match: the only ones who can forfeit. */
export const absentPlayers = (db: Db) =>
  db
    .select()
    .from(roster)
    .where(and(isNull(roster.place), isNotNull(roster.absentSince)));

/** Alive players inside the given buildings (not on a trip), in a duel or not: the ones who may be paired there. */
export const insideBuildings = (db: Db, buildingIds: number[]) =>
  db
    .select()
    .from(roster)
    .where(and(isNull(roster.place), isNull(roster.travelTo), inArray(roster.buildingId, buildingIds)));

/** Every alive player inside a building. */
export const insideAnyBuilding = (db: Db) =>
  db
    .select()
    .from(roster)
    .where(and(isNull(roster.place), isNull(roster.travelTo)));

/** One player. */
export const playerRow = (db: Db, playerId: string) => db.select().from(roster).where(eq(roster.playerId, playerId));
