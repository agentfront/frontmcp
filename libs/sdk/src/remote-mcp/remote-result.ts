import { RemoteUnfinishedResultError } from '../errors/remote.errors';

/** The fields with which a server asks its client for something. They are for the client of the remote, not for a caller. */
const FIELDS_OF_A_QUESTION = ['resultType', 'inputRequests', 'requestState'];

/**
 * What a remote answered, as the result for a caller of this server.
 *
 * @throws RemoteUnfinishedResultError for an answer that says it is a question or a task
 */
export function finishedResult<Result extends object>(appId: string, operation: string, result: Result): Result {
  const { resultType = 'complete' } = result as { resultType?: unknown };
  if (resultType !== 'complete') throw new RemoteUnfinishedResultError(appId, operation);
  if (!FIELDS_OF_A_QUESTION.some((field) => field in result)) return result;
  const rest = Object.entries(result).filter(([field]) => !FIELDS_OF_A_QUESTION.includes(field));
  return Object.fromEntries(rest) as Result;
}
