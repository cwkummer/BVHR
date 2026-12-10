/**
 * Random sources for the duel engine. Every coin flip and die roll goes through a `RandomSource`, so tests
 * and the balance script can pass a seeded or scripted one and get repeatable results.
 */

export type RandomSource = {
  /** A uniformly random whole number from 0 to `n − 1`. */
  nextInt(n: number): number;
};

/** Unbiased randomness from `crypto.getRandomValues`, for real games. */
export const cryptoRandom: RandomSource = {
  nextInt(n) {
    if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) throw new RangeError(`nextInt needs 1 ≤ n ≤ 2^32, got ${n}`);
    // Rejection sampling: discard the top partial range so every result is equally likely.
    const limit = 2 ** 32 - (2 ** 32 % n);
    const buf = new Uint32Array(1);
    for (;;) {
      crypto.getRandomValues(buf);
      if (buf[0] < limit) return buf[0] % n;
    }
  },
};

/**
 * A fast, repeatable source (mulberry32) for tests and simulations. Not for real games: its output is
 * predictable from the seed.
 */
export function seededRandom(seed: number): RandomSource {
  let state = seed >>> 0;
  return {
    nextInt(n) {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      const unit = ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      return Math.floor(unit * n);
    },
  };
}
