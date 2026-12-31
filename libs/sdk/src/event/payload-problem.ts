const MAX_PROBLEM_CHARACTERS = 300;

interface SchemaIssue {
  path?: ReadonlyArray<PropertyKey>;
  message?: string;
}

/** The first problem of data that does not match an event's payload schema: its path and what is wrong there. */
export function payloadProblemOf(error: unknown): string {
  const issue = (error as { issues?: readonly SchemaIssue[] } | undefined)?.issues?.[0];
  const reason = issue?.message ?? (error instanceof Error ? error.message : String(error));
  const problem = issue?.path?.length ? `${issue.path.map(String).join('.')}: ${reason}` : reason;
  return problem.length > MAX_PROBLEM_CHARACTERS ? `${problem.slice(0, MAX_PROBLEM_CHARACTERS)}...` : problem;
}
