/**
 * Converts JSON Schema properties to commander.js option definitions.
 * Used at code-generation time (not runtime) to map MCP tool input schemas
 * to CLI option strings that commander can parse.
 */

/** The value reader of a yes/no option, for the generated CLI. */
export const READ_BOOLEAN_SNIPPET = `
function readBoolean(value) {
  if (value !== 'true' && value !== 'false') throw new InvalidArgumentError('Expected true or false.');
  return value === 'true';
}
`.trim();

export interface CommanderOption {
  /** commander flags string, e.g. '--name <value>' */
  flags: string;
  /** description from JSON Schema */
  description: string;
  /** whether this is a required option */
  required: boolean;
  /** for enum types, the allowed choices */
  choices?: string[];
  /** default value if specified in schema */
  defaultValue?: unknown;
  /** coercion function name: 'parseInt', 'parseFloat', 'readBoolean' (READ_BOOLEAN_SNIPPET), or undefined */
  coercion?: 'parseInt' | 'parseFloat' | 'readBoolean';
  /** whether this is a variadic (array) option */
  variadic: boolean;
  /** the `--no-<name>` form of a yes/no option */
  negates?: boolean;
}

export interface SchemaToCommanderResult {
  options: CommanderOption[];
  /** property names that couldn't be mapped */
  skipped: string[];
}

/**
 * Convert a JSON Schema `properties` object into commander option definitions.
 */
export function schemaToCommander(
  schema: Record<string, unknown>,
): SchemaToCommanderResult {
  const properties = (schema.properties || {}) as Record<string, Record<string, unknown>>;
  const required = new Set<string>(
    Array.isArray(schema.required) ? (schema.required as string[]) : [],
  );

  const options: CommanderOption[] = [];
  const skipped: string[] = [];
  const flagNames = new Set(Object.keys(properties).map(camelToKebab));

  for (const [propName, propSchema] of Object.entries(properties)) {
    const opt = propertyToOption(propName, propSchema, required.has(propName));
    if (opt) {
      options.push(opt);
      const negatedName = `no-${camelToKebab(propName)}`;
      if (opt.coercion === 'readBoolean' && !flagNames.has(negatedName)) {
        options.push({
          flags: `--${negatedName}`,
          description: `Same as --${camelToKebab(propName)} false`,
          required: false,
          variadic: false,
          negates: true,
        });
      }
    } else {
      skipped.push(propName);
    }
  }

  return { options, skipped };
}

function propertyToOption(
  name: string,
  schema: Record<string, unknown>,
  isRequired: boolean,
): CommanderOption | null {
  const kebab = camelToKebab(name);
  const description = (schema.description as string) || '';
  const defaultValue = schema.default;
  const enumValues = schema.enum as string[] | undefined;

  // Resolve type — handle array types like ["string", "null"]
  let type = schema.type as string | string[] | undefined;
  if (Array.isArray(type)) {
    type = type.find((t) => t !== 'null') || type[0];
  }

  // Handle enum — always treat as string choices
  if (enumValues && Array.isArray(enumValues)) {
    return {
      flags: `--${kebab} <value>`,
      description,
      required: isRequired,
      choices: enumValues.map(String),
      defaultValue,
      variadic: false,
    };
  }

  switch (type) {
    case 'string':
      return {
        flags: `--${kebab} <value>`,
        description,
        required: isRequired,
        defaultValue,
        variadic: false,
      };

    case 'number':
      return {
        flags: `--${kebab} <number>`,
        description,
        required: isRequired,
        defaultValue,
        coercion: 'parseFloat',
        variadic: false,
      };

    case 'integer':
      return {
        flags: `--${kebab} <number>`,
        description,
        required: isRequired,
        defaultValue,
        coercion: 'parseInt',
        variadic: false,
      };

    case 'boolean':
      return {
        flags: `--${kebab} [boolean]`,
        description,
        required: false, // boolean flags are never "required" in commander sense
        // Only a required input left out counts as "no": an optional one is not sent
        defaultValue: defaultValue ?? (isRequired ? false : undefined),
        coercion: 'readBoolean',
        variadic: false,
      };

    case 'array':
      return {
        flags: `--${kebab} <items...>`,
        description,
        required: isRequired,
        defaultValue,
        variadic: true,
      };

    case 'object':
      // Complex objects: accept as JSON string
      return {
        flags: `--${kebab} <json>`,
        description: description ? `${description} (JSON string)` : '(JSON string)',
        required: isRequired,
        defaultValue: defaultValue === undefined ? undefined : JSON.stringify(defaultValue),
        variadic: false,
      };

    default:
      // Unknown type — skip
      return null;
  }
}

/**
 * Convert camelCase or PascalCase to kebab-case.
 */
export function camelToKebab(str: string): string {
  return str
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}

/**
 * Generate commander option code string for embedding in generated CLI entry.
 */
export function generateOptionCode(opt: CommanderOption): string {
  const optionArgs = `${JSON.stringify(opt.flags)}, ${JSON.stringify(opt.description)}`;
  // Commander reads `--no-cache` as "cache: false", also when the input itself is named `noCache`
  const namedNo = opt.flags.startsWith('--no-') && !opt.negates;

  // When choices are present, use addOption(new Option(...).choices([...])) pattern
  // because .choices() is a method on Option, not on Command
  if (opt.choices || namedNo) {
    const parts: string[] = [];
    parts.push(
      namedNo ? `.addOption(Object.assign(new Option(${optionArgs}), { negate: false })` : `.addOption(new Option(${optionArgs})`,
    );

    if (opt.coercion === 'parseInt') {
      parts.push(`.argParser((v) => parseInt(v, 10))`);
    } else if (opt.coercion === 'parseFloat') {
      parts.push(`.argParser((v) => parseFloat(v))`);
    } else if (opt.coercion) {
      parts.push(`.argParser(${opt.coercion})`);
    }

    if (opt.defaultValue !== undefined && !opt.required) {
      parts.push(`.default(${JSON.stringify(opt.defaultValue)})`);
    }

    if (opt.required) {
      parts.push(`.makeOptionMandatory()`);
    }

    if (opt.choices) parts.push(`.choices(${JSON.stringify(opt.choices)})`);
    parts.push(')');
    return parts.join('');
  }

  const parts: string[] = [];

  parts.push(opt.required ? `.requiredOption(${optionArgs}` : `.option(${optionArgs}`);

  if (opt.coercion === 'parseInt') {
    parts.push(`, (v) => parseInt(v, 10)`);
  } else if (opt.coercion === 'parseFloat') {
    parts.push(`, (v) => parseFloat(v)`);
  } else if (opt.coercion) {
    parts.push(`, ${opt.coercion}`);
  }

  if (opt.defaultValue !== undefined && !opt.required) {
    parts.push(`, ${JSON.stringify(opt.defaultValue)}`);
  }

  parts.push(')');

  return parts.join('');
}
