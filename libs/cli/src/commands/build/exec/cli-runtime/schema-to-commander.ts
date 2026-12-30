/**
 * Converts JSON Schema properties to commander.js option definitions.
 * Used at code-generation time (not runtime) to map MCP tool input schemas
 * to CLI option strings that commander can parse.
 */

type OptionReader = 'readNumber' | 'readNumbers' | 'readBoolean';

/** The value readers that the options and the argument mapping of the generated CLI name. */
export const OPTION_READERS_SNIPPET = `
function readNumber(value) {
  var number = value.trim() === '' ? NaN : Number(value);
  if (Number.isNaN(number)) throw new InvalidArgumentError('Expected a number.');
  return number;
}
function readNumbers(value, previous) { return (previous || []).concat(readNumber(value)); }
function readBoolean(value) {
  if (value !== 'true' && value !== 'false') throw new InvalidArgumentError('Expected true or false.');
  return value === 'true';
}
function readChoice(value, choices) {
  return choices.includes(value) ? value : choices.find(function(choice) { return String(choice) === value; });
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
  /** default value if specified in schema: shown in the help, never sent */
  defaultValue?: unknown;
  /** how the generated CLI reads the value: a function of `OPTION_READERS_SNIPPET` */
  coercion?: OptionReader;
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
        coercion: 'readNumber',
        variadic: false,
      };

    case 'integer':
      return {
        flags: `--${kebab} <number>`,
        description,
        required: isRequired,
        defaultValue,
        coercion: 'readNumber',
        variadic: false,
      };

    case 'boolean':
      return {
        flags: `--${kebab} [boolean]`,
        description,
        required: false, // the tool reports a missing required yes/no input itself
        defaultValue,
        coercion: 'readBoolean',
        variadic: false,
      };

    case 'array': {
      const itemType = (schema.items as Record<string, unknown>)?.type;
      const coercion = itemType === 'number' || itemType === 'integer' ? 'readNumbers' as const : undefined;
      return {
        flags: `--${kebab} <items...>`,
        description,
        required: isRequired,
        defaultValue,
        coercion,
        variadic: true,
      };
    }

    case 'object':
      // Complex objects: accept as JSON string
      return {
        flags: `--${kebab} <json>`,
        description: description ? `${description} (JSON string)` : '(JSON string)',
        required: isRequired,
        defaultValue,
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
 *
 * Commander gets no default value: it would send it as if the person had given it. The help shows it instead.
 */
export function generateOptionCode(opt: CommanderOption): string {
  const hasDefault = opt.defaultValue !== undefined && !opt.required;
  const description = hasDefault
    ? `${opt.description} (default: ${JSON.stringify(opt.defaultValue)})`.trimStart()
    : opt.description;
  const optionArgs = `${JSON.stringify(opt.flags)}, ${JSON.stringify(description)}`;
  // Commander reads `--no-cache` as "cache: false", also when the input itself is named `noCache`
  const namedNo = opt.flags.startsWith('--no-') && !opt.negates;

  if (opt.choices || namedNo) {
    const parts = [
      namedNo ? `.addOption(Object.assign(new Option(${optionArgs}), { negate: false })` : `.addOption(new Option(${optionArgs})`,
    ];
    if (opt.coercion) parts.push(`.argParser(${opt.coercion})`);
    if (opt.required) parts.push('.makeOptionMandatory()');
    if (opt.choices) parts.push(`.choices(${JSON.stringify(opt.choices)})`);
    parts.push(')');
    return parts.join('');
  }

  const reader = opt.coercion ? `, ${opt.coercion}` : '';
  return `${opt.required ? '.requiredOption' : '.option'}(${optionArgs}${reader})`;
}
