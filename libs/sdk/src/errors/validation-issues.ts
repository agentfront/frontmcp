/** The most validation issues an InvalidInputError keeps and reports, nested issues included. */
export const MAX_REPORTED_VALIDATION_ISSUES = 20;

/** The most characters of validation details an InvalidInputError message carries. */
export const MAX_VALIDATION_DETAILS_CHARS = 16 * 1024;

/** The most issues, written out at each place that names them, for which a Zod error keeps its own message. */
const MAX_WRITTEN_ISSUES = 1000;

/** How far {@link shortenZodMessage} follows the causes of an error. */
const MAX_CAUSES = 8;

type IssueLists = unknown[][];

/** The nested issues of an issue: a list per branch of a union, or the one list of a map key or value. */
function nestedIssueLists(
  issue: unknown,
): { key: 'errors' | 'issues'; source: unknown; lists: IssueLists } | undefined {
  const { errors, issues } = (issue ?? {}) as { errors?: unknown; issues?: unknown };
  if (Array.isArray(errors) && errors.every(Array.isArray)) {
    return { key: 'errors', source: errors, lists: errors as IssueLists };
  }
  return Array.isArray(issues) ? { key: 'issues', source: issues, lists: [issues] } : undefined;
}

/** The issues that are left out, and the nested issue lists that were kept or counted so far. */
interface IssueBudget {
  left: number;
  omitted: number;
  readonly lists: Set<unknown>;
}

/**
 * How many issues an issue stands for: itself and every issue nested in it. A list of nested issues that several issues
 * share counts once, with the first of them.
 */
function countIssues(issue: unknown, seen: Set<unknown>): number {
  let count = 0;
  const pending: unknown[] = [issue];
  while (pending.length > 0) {
    count += 1;
    const nested = nestedIssueLists(pending.pop());
    if (!nested || seen.has(nested.source)) continue;
    seen.add(nested.source);
    for (const list of nested.lists) for (const nestedIssue of list) pending.push(nestedIssue);
  }
  return count;
}

/** The first `budget.left` issues of a list, with the nested lists of an issue cut to the same budget. */
function keepIssues(issues: readonly unknown[], budget: IssueBudget, isCounted = false): unknown[] {
  const kept: unknown[] = [];
  for (const issue of issues) {
    if (budget.left <= 0) {
      if (!isCounted) budget.omitted += countIssues(issue, budget.lists);
      continue;
    }
    budget.left -= 1;
    const nested = nestedIssueLists(issue);
    if (nested) {
      const { key, source, lists } = nested;
      const isShared = budget.lists.has(source);
      budget.lists.add(source);
      const keptLists = lists.map((list) => keepIssues(list, budget, isShared));
      kept.push({ ...(issue as object), [key]: key === 'errors' ? keptLists : keptLists[0] });
    } else {
      kept.push(issue);
    }
  }
  return kept;
}

/** The first {@link MAX_REPORTED_VALIDATION_ISSUES} issues of a list, and how many were left out. */
export function firstIssues(issues: readonly unknown[]): { kept: unknown[]; omitted: number } {
  const budget: IssueBudget = { left: MAX_REPORTED_VALIDATION_ISSUES, omitted: 0, lists: new Set() };
  const kept = keepIssues(issues, budget);
  return { kept, omitted: budget.omitted };
}

/** The issues as text, cut to {@link MAX_VALIDATION_DETAILS_CHARS}, with the number of those left out. */
export function issuesText(issues: unknown, omitted: number): string {
  const writeBigInt = (_key: string, value: unknown) => (typeof value === 'bigint' ? value.toString() : value);
  let text = JSON.stringify(issues, writeBigInt, 2) ?? '';
  if (text.length > MAX_VALIDATION_DETAILS_CHARS) text = `${text.slice(0, MAX_VALIDATION_DETAILS_CHARS)}…`;
  return omitted ? `${text}\n(${omitted} more issue${omitted === 1 ? '' : 's'} not shown)` : text;
}

/** Whether a text that writes a shared list of nested issues at each place has more than `limit` issues. */
function hasMoreWrittenIssues(issues: readonly unknown[], limit: number): boolean {
  let count = 0;
  const pending: unknown[] = issues.slice(0, limit + 1);
  while (pending.length > 0) {
    count += 1;
    if (count > limit) return true;
    for (const list of nestedIssueLists(pending.pop())?.lists ?? []) pending.push(...list.slice(0, limit + 1));
  }
  return false;
}

/**
 * Gives a Zod error that code of the server threw, or one that it is the cause of, a message with its first issues only,
 * when its own one would write more than {@link MAX_WRITTEN_ISSUES}: Zod writes its message when it is first read, with a
 * list that several issues share at each of them. `issues` stays whole.
 */
export function shortenZodMessage(error: unknown): void {
  let next = error;
  for (let depth = 0; depth < MAX_CAUSES && typeof next === 'object' && next !== null; depth += 1) {
    const current = next as { name?: unknown; issues?: unknown; cause?: unknown; originalError?: unknown };
    const { name, issues } = current;
    next = current.originalError ?? current.cause;
    if ((name !== 'ZodError' && name !== '$ZodError') || !Array.isArray(issues)) continue;
    if (!hasMoreWrittenIssues(issues, MAX_WRITTEN_ISSUES)) continue;
    const { kept, omitted } = firstIssues(issues);
    Object.defineProperty(current, 'message', {
      value: issuesText(kept, omitted),
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
}
