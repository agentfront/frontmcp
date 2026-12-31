import { toJSONSchema, internalZ as z, type JSONSchema, type ZodType } from '@frontmcp/lazy-zod';

interface Definition {
  pattern?: unknown;
  checks?: { _zod: { def: Definition } }[];
  keyType?: ZodType;
  in?: ZodType;
  out?: ZodType;
}

/**
 * The JSON Schema of all that Zod matches a value with, both sides of a pipe too, and the flags of each pattern in it. The
 * second side stands for the value as it came: what a transform makes of it is not known.
 */
export function matchedSchemaOf(schema: ZodType): { json: object; flags: Map<string, Set<string>> } {
  const flags = new Map<string, Set<string>>();
  const keepFlags = ({ pattern, checks = [] }: Definition) => {
    for (const each of [pattern, ...checks.map((check) => check._zod.def.pattern)]) {
      if (each instanceof RegExp) flags.set(each.source, (flags.get(each.source) ?? new Set()).add(each.flags));
    }
  };
  // A reference in a second side would lead to the whole schema
  const jsonOf = (part: ZodType, cycles: 'ref' | 'throw'): JSONSchema.BaseSchema =>
    toJSONSchema(part, {
      io: 'input',
      unrepresentable: 'any',
      cycles,
      metadata: z.registry(),
      override: ({ zodSchema, jsonSchema }) => {
        const def = zodSchema._zod.def as Definition;
        keepFlags(def);
        if (def.keyType) keepFlags(def.keyType._zod.def as Definition);
        // Behind a `preprocess` the JSON Schema has the second side already
        if (!def.out || def.in?._zod.def.type === 'transform') return;
        jsonSchema.allOf = [...(jsonSchema.allOf ?? []), jsonOf(def.out, 'throw')];
      },
    });
  return { json: jsonOf(schema, 'ref'), flags };
}
