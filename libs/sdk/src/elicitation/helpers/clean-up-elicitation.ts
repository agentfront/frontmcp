import { type FrontMcpLogger } from '../../common';

/**
 * Run the steps that clean up after an elicitation that ended, one after another. One that fails, as when the store is
 * out of reach, is logged: the tool gets the end of its question all the same.
 */
export async function cleanUpElicitation(
  logger: FrontMcpLogger,
  elicitId: string,
  ...steps: Array<(() => Promise<void> | undefined) | undefined>
): Promise<void> {
  for (const step of steps) {
    try {
      await step?.();
    } catch (error) {
      logger.warn('Failed to clean up after an elicitation', {
        elicitId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
