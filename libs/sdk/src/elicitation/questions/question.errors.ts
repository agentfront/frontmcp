import { InternalMcpError, PublicMcpError } from '../../errors/mcp.error';

/**
 * A call stopped waiting for a persistent question: it has no answer yet, or its answer came when the call could no
 * longer take it. The question, and its answer, stay in the inbox, and the next call that asks it gets the answer.
 */
export class QuestionPendingError extends PublicMcpError {
  readonly key: string;
  readonly expiresAt: number;

  /**
   * @param answered The question was answered, and its answer put back for the next call: the message says so,
   *   so a caller who already answered knows to call again.
   */
  constructor(key: string, expiresAt: number, answered = false) {
    const until = new Date(expiresAt).toISOString();
    super(
      answered
        ? `The question "${key}" was answered, but this call stopped before it could take the answer. ` +
            `The answer waits in the inbox until ${until}; call again to get it.`
        : `The question "${key}" has no answer yet. It waits in the inbox until ${until}; call again to get its answer.`,
      'QUESTION_PENDING',
      408,
    );
    this.key = key;
    this.expiresAt = expiresAt;
  }
}

/** A newer call of the same caller asked the question, and waits for its answer instead of this one. */
export class QuestionSupersededError extends PublicMcpError {
  readonly key: string;

  constructor(key: string) {
    super(`A newer call asked the question "${key}" and waits for its answer instead.`, 'QUESTION_SUPERSEDED', 409);
    this.key = key;
  }
}

/** No question with this id is waiting for the person answering: it never was, it expired, or it is another's. */
export class QuestionNotFoundError extends PublicMcpError {
  /** An HTTP route's 404 (the question inbox), not a resource: it has no MCP code of its own. */
  constructor() {
    super('No such question.', 'QUESTION_NOT_FOUND', 404);
  }
}

/** The question was answered already: its first answer is the one its call gets. */
export class QuestionAlreadyAnsweredError extends PublicMcpError {
  constructor() {
    super('This question was answered already.', 'QUESTION_ALREADY_ANSWERED', 409);
  }
}

/** Other writers kept changing a question while this call tried to change it. */
export class QuestionStoreBusyError extends InternalMcpError {
  constructor() {
    super('The question changed under every attempt to update it; try again.', 'QUESTION_STORE_BUSY');
  }
}

/** Thrown at boot for an `elicitation.persistent` store the server cannot open or use. */
export class InvalidQuestionStoreError extends InternalMcpError {
  constructor(reason: string) {
    super(`elicitation.persistent: ${reason}`, 'INVALID_QUESTION_STORE');
  }
}
