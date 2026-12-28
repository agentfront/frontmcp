import type { matchLimitCheck } from './match-limit';

/** Loads `matchLimitCheck` on demand, for code that a web page ships too. */
export async function loadMatchLimitCheck(): Promise<typeof matchLimitCheck> {
  const loaded = await import('./match-limit.js');
  return loaded.matchLimitCheck;
}
