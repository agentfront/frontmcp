import type { matchLimitCheck, schemaWithoutPatterns } from './match-limit';

interface MatchLimit {
  matchLimitCheck: typeof matchLimitCheck;
  schemaWithoutPatterns: typeof schemaWithoutPatterns;
}

/** Loads the step limit of patterns on demand, for code that a web page ships too. */
export async function loadMatchLimit(): Promise<MatchLimit> {
  return import('./match-limit.js');
}
