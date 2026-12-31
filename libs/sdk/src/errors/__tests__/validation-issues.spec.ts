/** The issues of a refused value as an error reports them: the first ones, each list of nested issues counted once. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { InvalidInputError, toMcpError, ToolExecutionError } from '../mcp.error';
import { MAX_REPORTED_VALIDATION_ISSUES, shortenZodMessage } from '../validation-issues';

const KINDS = ['k0', 'k1', 'k2'];
const tree: z.ZodType = z.lazy(() =>
  z.union(KINDS.map((kind) => z.object({ kind: z.literal(kind), next: tree.optional() }))),
);

function errorOf(schema: z.ZodType, value: unknown): Error & { issues: unknown[] } {
  return schema.safeParse(value).error as unknown as Error & { issues: unknown[] };
}

/** The error of a tree that is wrong only at its deepest place, at `levels`. */
function treeError(levels: number) {
  let value: object = { kind: 'wrong' };
  for (let level = 0; level < levels; level++) value = { kind: 'k2', next: value };
  return errorOf(tree, value);
}

describe('shortenZodMessage', () => {
  it('leaves an ordinary message as Zod writes it', () => {
    const value = Array.from({ length: 200 }, () => 1);
    const error = errorOf(z.array(z.string()), value);
    shortenZodMessage(error);

    expect(JSON.parse(error.message)).toHaveLength(200);
  });

  it('names the first issues where Zod would write each shared list again at every place', () => {
    const error = treeError(60);
    const { issues } = error;
    shortenZodMessage(error);

    expect(error.message).toMatch(/^\[[^]*\(\d+ more issues not shown\)$/);
    expect(error.message.length).toBeLessThan(20_000);
    expect(String(error).length).toBeLessThan(20_100);
    expect(error.stack?.length).toBeLessThan(40_000);
    expect(error.issues).toBe(issues);
  });

  it('reads the causes of an error, and ends on one that names itself', () => {
    const cause = treeError(60);
    const error = new Error('The import failed', { cause });
    Object.assign(cause, { cause: error });
    shortenZodMessage(error);

    expect(error.message).toBe('The import failed');
    expect(cause.message.length).toBeLessThan(20_000);
  });

  it('is applied to an error that becomes an MCP error', () => {
    expect(toMcpError(treeError(60)).getInternalMessage().length).toBeLessThan(80_000);
    const ordinary = errorOf(z.string(), 1);
    expect(new ToolExecutionError('save', ordinary).message).toContain(ordinary.message);
  });
});

describe('InvalidInputError with the nested issues of a map', () => {
  const words = Array.from({ length: 50 }, () => 1);

  it.each([
    ['key', z.map(z.array(z.string()), z.string()), new Map([[words, 'a']])],
    ['value', z.map(z.object({}), z.array(z.string())), new Map([[{}, words]])],
  ])('keeps the first ones of a %s', (_label, schema, value) => {
    const error = new InvalidInputError('Invalid input', errorOf(schema, value).issues);
    const [first] = error.validationErrors as Array<{ issues: unknown[] }>;

    expect(first.issues).toHaveLength(MAX_REPORTED_VALIDATION_ISSUES - 1);
    expect(error.omittedValidationErrors).toBe(31);
  });
});
