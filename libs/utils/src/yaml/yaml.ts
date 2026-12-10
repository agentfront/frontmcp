import type { DumpOptions, LoadOptions, Schema } from 'js-yaml';

import * as jsYaml from '#js-yaml';

/** Options for {@link loadYaml} and {@link loadAllYaml}. */
export interface LoadYamlOptions {
  /** Read with the YAML 1.2 core schema only: `<<` stays a plain key and timestamps stay strings. */
  core?: boolean;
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

/**
 * Parse a YAML document the way FrontMCP 1.x did on js-yaml 4: `<<` merge keys are
 * merged and timestamps become `Date` (unless `core` is set), and input with no
 * document (empty, blank or only comments) gives `undefined` instead of throwing.
 * Input with more than one document throws.
 */
export function loadYaml(text: string, options: LoadYamlOptions = {}): unknown {
  const documents = jsYaml.loadAll(text, toLoadOptions(options));
  if (documents.length > 1) {
    throw new jsYaml.YAMLException('expected a single document in the stream, but found more');
  }
  return documents[0];
}

/** Parse every document of a YAML stream, with the same schema as {@link loadYaml}; no document gives `[]`. */
export function loadAllYaml(text: string, options: LoadYamlOptions = {}): unknown[] {
  return jsYaml.loadAll(text, toLoadOptions(options));
}

/** Serialize a value as YAML. */
export function dumpYaml(value: unknown, options?: DumpYamlOptions): string {
  return jsYaml.dump(value, options);
}
