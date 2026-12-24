import { type FrontMcpLogger } from '../../common/interfaces/logger.interface';
import { ElicitationQuestionChangedError } from '../../errors';

/** How often a question of a call may be another one than the run before asked, until the call ends. */
export const MAX_QUESTION_CHANGES = 5;

/** Warns of the first question a call asks again because it changed, and ends the call once it changed too often. */
export function checkQuestionChanges(changes: number, entryName: string, logger?: FrontMcpLogger): void {
  if (changes > MAX_QUESTION_CHANGES) throw new ElicitationQuestionChangedError(entryName);
  if (changes > 1) return;
  logger?.warn(
    `elicit: a question of "${entryName}" is another one than when it was answered, so it is asked again. Build its ` +
      'message and schema from what stays the same between the runs of a call: no time and no random ID.',
  );
}
