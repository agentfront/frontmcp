import { readTextWithLimit } from '@frontmcp/utils';

/** How long a token endpoint may take, to the end of its answer. */
export const TOKEN_ANSWER_TIMEOUT_MS = 30_000;
const MAX_TOKEN_ANSWER_BYTES = 16 * 1024 * 1024;

/** The JSON object a token endpoint answered; empty when it is none, or larger than 16 MiB. Throws at the time limit. */
export async function readTokenAnswer(response: Response): Promise<Record<string, unknown>> {
  try {
    const answer: unknown = JSON.parse(await readTextWithLimit(response, MAX_TOKEN_ANSWER_BYTES));
    return typeof answer === 'object' && answer !== null && !Array.isArray(answer)
      ? (answer as Record<string, unknown>)
      : {};
  } catch (error) {
    if ((error as Error).name === 'TimeoutError') throw error;
    return {};
  }
}
