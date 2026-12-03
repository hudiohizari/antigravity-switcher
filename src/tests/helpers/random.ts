/** Seeded generator, so a failing random test fails the same way every time. */
export function createRandom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) =>
    min + Math.floor(next() * (max - min + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
  const chance = (probability: number) => next() < probability;

  /** Cuts, duplicates, deletes or replaces random parts of a string. */
  const mutate = (text: string): string => {
    let result = text;
    for (let i = int(1, 4); i > 0; i--) {
      const at = int(0, result.length);
      const end = Math.min(result.length, at + int(1, 30));
      const part = result.slice(at, end);
      result = pick([
        () => result.slice(0, at),
        () => result.slice(0, at) + result.slice(end),
        () => result.slice(0, end) + part + result.slice(end),
        () =>
          result.slice(0, at) +
          String.fromCharCode(int(0, 0xffff)) +
          result.slice(end),
        () =>
          result.slice(0, at) +
          pick(["429", "image", "quota", "\n", '"', "1h", "{}"]) +
          result.slice(at),
      ])();
    }
    return result;
  };

  return { next, int, pick, chance, mutate };
}
