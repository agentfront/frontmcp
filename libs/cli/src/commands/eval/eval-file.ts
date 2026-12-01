import { z } from '@frontmcp/lazy-zod';

export const EVAL_PROVIDERS = ['openai', 'anthropic'] as const;
export type EvalProvider = (typeof EVAL_PROVIDERS)[number];

const expectationSchema = z
  .object({
    tool: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
    resultContains: z.string().optional(),
  })
  .strict();

const evalCaseSchema = z
  .object({
    name: z.string().min(1),
    prompt: z.string().min(1),
    expect: z.union([expectationSchema, z.array(expectationSchema).min(1)]),
  })
  .strict();

const evalSuiteSchema = z
  .object({
    provider: z.enum(EVAL_PROVIDERS).optional(),
    model: z.string().min(1).optional(),
    system: z.string().optional(),
    runs: z.number().int().positive().optional(),
    maxSteps: z.number().int().positive().optional(),
    timeoutMs: z.number().int().positive().optional(),
    minPassRate: z.number().min(0).max(1).optional(),
    cases: z.array(evalCaseSchema).min(1),
  })
  .strict();

export type EvalExpectation = z.infer<typeof expectationSchema>;
export type EvalCase = z.infer<typeof evalCaseSchema>;
export type EvalSuite = z.infer<typeof evalSuiteSchema>;

/** Parse an eval file: YAML when its name ends in .yaml or .yml, JSON otherwise. */
export function parseEvalSuite(text: string, fileName: string, parseYaml: (text: string) => unknown): EvalSuite {
  const isYaml = /\.ya?ml$/i.test(fileName);
  let raw: unknown;
  try {
    raw = isYaml ? parseYaml(text) : JSON.parse(text);
  } catch (error) {
    throw new Error(`${fileName} is not valid ${isYaml ? 'YAML' : 'JSON'}: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const parsed = evalSuiteSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `  ${issue.path.join('.') || '(top level)'}: ${issue.message}`);
    throw new Error(`${fileName} is not a valid eval file:\n${issues.join('\n')}`);
  }
  return parsed.data;
}

/** A pass rate from 0 to 1, or a percentage such as `80%`. */
export function parsePassRate(value: string): number {
  const text = value.trim();
  const numeric = text.endsWith('%') ? text.slice(0, -1).trim() : text;
  const rate = text.endsWith('%') ? Number(numeric) / 100 : Number(numeric);
  if (numeric === '' || !Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new Error(`--min-pass-rate takes a rate from 0 to 1 or a percentage such as 80%, not ${value}`);
  }
  return rate;
}
