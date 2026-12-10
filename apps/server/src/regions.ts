/**
 * Region helpers shared by the Worker router and the lobby.
 */
import { type Continent, isContinent } from "shared/shard-config";

/** Maps continent codes to Cloudflare Durable Object location hints, so a match runs near its players. */
const CONTINENT_TO_HINT: Record<Continent, DurableObjectLocationHint> = {
  na: "wnam",
  eu: "weur",
  as: "apac",
  oc: "oc",
  sa: "sam",
  af: "afr",
};

export function locationHintFor(continent: Continent): DurableObjectLocationHint {
  return CONTINENT_TO_HINT[continent];
}

/** Normalizes a Cloudflare request continent code to a supported region, defaulting to `"na"`. */
export function resolveContinent(cfContinent: unknown): Continent {
  const raw = typeof cfContinent === "string" ? cfContinent.toLowerCase() : "na";
  return isContinent(raw) ? raw : "na";
}
