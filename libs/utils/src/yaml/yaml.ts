import type { DumpOptions, LoadOptions, Schema } from 'js-yaml';

import * as jsYaml from '#js-yaml';

import { repeatProblem, YAML_REPEAT_LIMITS } from './repeated-values';

/** Options for {@link loadYaml} and {@link loadAllYaml}. */
export interface LoadYamlOptions {
  /** Read with the YAML 1.2 core schema only: `<<` stays a plain key and timestamps stay strings. */
  core?: boolean;
  /**
   * Whether to throw when the aliases (`*name`) stand for more than 500,000 values or 50,000,000 characters when each
   * is written out, whatever they repeat: an object, a list, a text or a name. Default: `true`. With `false` the caller
   * limits what it reads, as the parser of SKILL.md files does.
   */
  limitAliases?: boolean;
  /** File name to show in parse errors. */
  filename?: string;
}

/** Options for {@link dumpYaml}: js-yaml's dump options. */
export type DumpYamlOptions = DumpOptions;

let compatSchema: Schema | undefined;

/** The core schema plus what js-yaml 4 loaded by default: `<<` merge keys, timestamps as `Date`, `!!binary`, `!!omap` and `!!pairs`. */
function getCompatSchema(): Schema {
  compatSchema ??= jsYaml.CORE_SCHEMA.withTags(
    jsYaml.mergeTag,
    jsYaml.timestampTag,
    jsYaml.binaryTag,
    jsYaml.omapTag,
    jsYaml.pairsTag,
  );
  return compatSchema;
}

function toLoadOptions({ core, filename }: LoadYamlOptions): LoadOptions {
  return { schema: core ? jsYaml.CORE_SCHEMA : getCompatSchema(), ...(filename ? { filename } : {}) };
}

/** The documents of a stream, together within the limits for what their aliases repeat. */
function loadDocuments(text: string, options: LoadYamlOptions): unknown[] {
  const documents = jsYaml.loadAll(text, toLoadOptions(options));
  const { limitAliases = true } = options;
  const problem = limitAliases ? repeatProblem(documents, YAML_REPEAT_LIMITS) : undefined;
  if (problem === undefined) return documents;
  const file = options.filename ? ` in ${options.filename}` : '';
  throw new jsYaml.YAMLException(
    `the aliases of the YAML${file} repeat too much: ${problem} when they are written out`,
  );
}

/**
 * Parse a YAML document the way FrontMCP 1.x did on js-yaml 4: `<<` merge keys are
 * merged and timestamps become `Date` (unless `core` is set), and input with no
 * document (empty, blank or only comments) gives `undefined` instead of throwing.
 * Input with more than one document throws, and so does one whose aliases
 * stand for too much ({@link LoadYamlOptions.limitAliases}).
 */
export function loadYaml(text: string, options: LoadYamlOptions = {}): unknown {
  const documents = loadDocuments(text, options);
  if (documents.length > 1) {
    throw new jsYaml.YAMLException('expected a single document in the stream, but found more');
  }
  return documents[0];
}

/** Parse every document of a YAML stream, with the same schema and limits as {@link loadYaml}; no document gives `[]`. */
export function loadAllYaml(text: string, options: LoadYamlOptions = {}): unknown[] {
  return loadDocuments(text, options);
}

/** Serialize a value as YAML. */
export function dumpYaml(value: unknown, options?: DumpYamlOptions): string {
  return jsYaml.dump(value, options);
}
