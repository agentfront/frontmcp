import type { McpOpenAPITool, ParameterLocation } from 'mcp-from-openapi';

import { escapeControlCharacters } from '@frontmcp/utils';

import { labelOf, refusedInput, refusedValue } from './openapi.request-errors';
import { declaredProperty, declaredPropertyNames } from './openapi.schema-check';

/** A parameter, or a field of a form, which OpenAPI's `style` and `explode` describe. */
export interface StyledValue {
  type: ParameterLocation;
  key: string;
  style?: string;
  explode?: boolean;
  allowReserved?: boolean;
  /** Its schema in the operation's input schema. */
  schema: unknown;
  /** Whether it is sent as the text of a form, so that its properties have the names of fields in every place. */
  isForm?: boolean;
  /** The properties the server fills, with the names the host chose for them. */
  injected?: readonly string[];
  /** Whether the server fills it, so that no name in it is the caller's. */
  isInjected?: boolean;
}

/** Whether each item of a list is sent as a pair of its own, under the value's name. */
export function sendsItemsApart({ type, style = 'form', explode }: StyledValue): boolean {
  if (type === 'cookie') return style === 'cookie';
  if (type !== 'query' && type !== 'body') return false;
  return explode ?? (style === 'form' || style === 'deepObject');
}

/** Whether each property of an object is sent as a pair of its own, under a name the property gives it. */
export function sendsPropertiesApart(value: StyledValue): boolean {
  const { type, style, explode } = value;
  if (type === 'cookie') return style === 'cookie' && explode !== false;
  return ((type === 'query' || type === 'body') && style === 'deepObject') || sendsItemsApart(value);
}

/** Whether the properties of an object are read under names the object gives them: as pairs, or as matrix parameters. */
export function sendsPropertyNames(value: StyledValue): boolean {
  const { type, style, explode } = value;
  return sendsPropertiesApart(value) || (type === 'path' && style === 'matrix' && explode === true);
}

/** A text, and then parts in brackets: `size`, `page[size]`, `ids[]`. */
const PLAIN_NAME = /^[^[\]]+(?:\[[^[\]]*\])*$/;

/** What stands for a line break or a quote in the name of a part of a multipart body. */
const PART_NAME_ESCAPE = /%(?:0[AD]|22)/i;

/** Whether every API that reads parts in a name reads the same ones in this one. */
export function isPlainName(name: string, type: ParameterLocation): boolean {
  if (type === 'body' && PART_NAME_ESCAPE.test(name)) return false;
  const [text] = name.split('[', 1);
  // A lone surrogate has no UTF-8 form
  return PLAIN_NAME.test(name) && text === text.trim() && !/[\p{Cc}\p{Cs}]/u.test(name);
}

/** A name of a cookie, without the `%` some APIs read as an escape in it, and the `$` that begins an attribute. */
const COOKIE_NAME = /^(?!\$)[\w!#$&'*+\-.^`|~]+$/;

/** What separates the parts of a name: brackets, and to some APIs a dot too. */
const SEPARATORS = [/\]?\[|\]/, /\]?[[.]|\]/];

/** The parts of a name that are compared: a caller's name can have any number of them. */
const MAX_PARTS = 32;

/**
 * The parts APIs read in a name, one list for each way to separate them: `page.Size` is `page_size` to one API, and
 * `page` and `size` to another. A position in a list is no part of a name: `ids[0]` and `ids[]` are `ids`.
 *
 * @param itemsApart - Whether a position is a part, so that `ids[0]` and `ids[1]` are two names
 */
function partsAsRead(name: string, itemsApart = false): string[][] {
  // Some APIs read `[size]` and `.size` as `size`
  const inner = name.replace(/^[[\].]+/, '').replace(/\]$/, '');
  return SEPARATORS.map((separator) => {
    // Upper case first: it is where letters such as the long s become an ordinary one
    const parts = inner
      .split(separator, MAX_PARTS)
      .map((part) => part.trim().replace(/[. ]/g, '_').toUpperCase().toLowerCase());
    if (!itemsApart) return parts.filter((part, index) => index === 0 || !isPosition(part));
    return parts.map((part, index) => (index > 0 && isPosition(part) ? part.replace(/^0+(?=\d)/, '') || '0' : part));
  });
}

function isPosition(part: string): boolean {
  return /^\d*$/.test(part);
}

/** Whether some API reads the name as another one, or as what that one is a part of. */
function isBeginningOf(name: string, whole: string): boolean {
  const wholes = partsAsRead(whole, true);
  return partsAsRead(name, true).some((parts) => wholes.some((others) => parts.every((part, i) => part === others[i])));
}

/** Whether a name is that of a property of a `deepObject`, as APIs read it: `filter[size]` of `filter`. */
export function isNameWithin(name: string, object: string): boolean {
  return namesReadAs([name])(object) && !isBeginningOf(name, object);
}

/** A name of a request, and the parameter or property that has it. */
interface SentName {
  name: string;
  owner: string;
  /** The value it belongs to, for a name that is not looked up for that value itself. */
  value?: StyledValue;
}

/** A part of the names in {@link SentNames}, and the parts that follow it in them. */
interface NamePart {
  /** The names that have the part. */
  through: SentName[];
  /** The names that end with it. */
  ending: SentName[];
  next: Map<string, NamePart>;
}

/** The first of some names that counts. */
type FirstOf = (names: SentName[]) => SentName | undefined;

/** Names of a request, each with the parameter or property that has it. */
class SentNames {
  private readonly firstParts: NamePart['next'] = new Map();

  constructor(private readonly itemsApart = false) {}

  add(name: string, owner: string, value?: StyledValue): void {
    const sent: SentName = { name, owner, value };
    for (const parts of partsAsRead(name, this.itemsApart)) {
      let level = this.firstParts;
      parts.forEach((part, index) => {
        const known: NamePart = level.get(part) ?? { through: [], ending: [], next: new Map() };
        level.set(part, known);
        known.through.push(sent);
        if (index === parts.length - 1) known.ending.push(sent);
        level = known.next;
      });
    }
  }

  /** The owner of a name some API reads as this one, as a part of it, or as what it is a part of. */
  ownerOf(name: string, firstOf: FirstOf = ([first]) => first): string | undefined {
    for (const parts of partsAsRead(name, this.itemsApart)) {
      let level = this.firstParts;
      let known: NamePart | undefined;
      let found: SentName | undefined;
      for (const part of parts) {
        known = level.get(part);
        found = known && firstOf(known.ending);
        if (known === undefined || found !== undefined) break;
        level = known.next;
      }
      found ??= known && firstOf(known.through);
      if (found !== undefined) return found.owner;
    }
    return undefined;
  }
}

/** A test for the names that some API reads as one of these, as a part of it, or as what it is a part of. */
export function namesReadAs(names: readonly string[]): (name: string) => boolean {
  const sent = new SentNames();
  for (const name of names) sent.add(name, name);
  return (name) => sent.ownerOf(name) !== undefined;
}

/** What the document declares of an object in a request. */
interface DeclaredObject {
  properties: ReadonlySet<string>;
  /** The names of its properties in brackets, and as they are. */
  names: { inBrackets?: SentNames; plain?: SentNames };
  /** The schemas of the properties that were asked for. */
  schemas: Map<string, unknown>;
}

/** Reads what the document declares once for each schema: the objects of a call can be many, with one schema. */
class DeclaredObjects {
  private readonly objects = new WeakMap<object, DeclaredObject>();
  private readonly undeclared: DeclaredObject = { properties: new Set(), names: {}, schemas: new Map() };
  /** The schema that stands for several ones, by their numbers. */
  private readonly combined = new Map<string, unknown>();
  private readonly numbers = new Map<unknown, number>();

  constructor(private readonly document: unknown) {}

  /** The properties an object declares. */
  propertiesOf(schema: unknown): ReadonlySet<string> {
    return this.objectOf(schema).properties;
  }

  /** The names of these properties, to look up others in. */
  namesOf(schema: unknown, inBrackets: boolean): SentNames {
    const { properties, names } = this.objectOf(schema);
    const kind = inBrackets ? 'inBrackets' : 'plain';
    const known = names[kind];
    if (known) return known;
    // A number in the brackets of a deepObject is the name of a property, not the position in a list
    const read = new SentNames(inBrackets);
    for (const property of properties) read.add(nameWithin(property, inBrackets), property);
    names[kind] = read;
    return read;
  }

  /** The schema of a property, the same one each time it is asked for; undefined for a property that is not declared. */
  schemaOf(schema: unknown, property: string): unknown {
    const { properties, schemas } = this.objectOf(schema);
    if (!properties.has(property)) return undefined;
    if (!schemas.has(property)) schemas.set(property, this.oneOf(declaredProperty(this.document, schema, property)));
    return schemas.get(property);
  }

  private objectOf(schema: unknown): DeclaredObject {
    if (!isJsonObject(schema)) return this.undeclared;
    let object = this.objects.get(schema);
    if (object === undefined) {
      const properties = new Set(declaredPropertyNames(this.document, schema));
      object = { properties, names: {}, schemas: new Map() };
      this.objects.set(schema, object);
    }
    return object;
  }

  /** One schema for the same parts: `declaredProperty` makes a new one of several each time. */
  private oneOf(schema: unknown): unknown {
    if (!isJsonObject(schema) || Object.keys(schema).join() !== 'allOf' || !Array.isArray(schema['allOf']))
      return schema;
    const parts = [...new Set<unknown>(schema['allOf'])];
    if (parts.length === 1) return parts[0];
    const key = parts.map((part) => this.numberOf(part)).join();
    if (!this.combined.has(key)) this.combined.set(key, { allOf: parts });
    return this.combined.get(key);
  }

  private numberOf(part: unknown): number {
    const number = this.numbers.get(part) ?? this.numbers.size;
    this.numbers.set(part, number);
    return number;
  }
}

/** By the input schema of the tool, which no call changes. */
const declaredObjects = new WeakMap<object, DeclaredObjects>();

function declaredObjectsOf({ inputSchema }: McpOpenAPITool): DeclaredObjects {
  if (!isJsonObject(inputSchema)) return new DeclaredObjects(inputSchema);
  const known = declaredObjects.get(inputSchema) ?? new DeclaredObjects(inputSchema);
  declaredObjects.set(inputSchema, known);
  return known;
}

/** The most objects inside each other a value is sent with. */
export const MAX_DEPTH = 30;

/** The longest name of a pair, and the most characters the names in brackets come to: the limits of the library. */
const MAX_NAME_LENGTH = 8_192;
const MAX_REPEATED_LENGTH = 4_194_304;

/** Keeps the properties objects are sent as from filling a name that is not theirs. */
export class ObjectNames {
  /** The names sent for an object that the caller or the document gives it, each with its value. */
  private readonly sent = new SentNames();
  /** The names sent with a value of the server's, each with its object. The document can have both `id` and `ID`. */
  private readonly sentByServer = new Map<string, string>();
  private readonly declared: DeclaredObjects;
  /** The names of all values and credentials, and the properties the values declare. Read for the first object. */
  private allNames?: { parameters: SentNames; objectProperties: SentNames };
  /** How many more characters the names in brackets may come to. */
  private charactersLeft = MAX_REPEATED_LENGTH;

  /**
   * @param values - Every value of the request in one place: its query, its cookies, its form, or the matrix parameters
   * @param credentials - The names of the credentials in that place
   */
  constructor(
    private readonly tool: McpOpenAPITool,
    private readonly values: readonly StyledValue[],
    private readonly credentials: readonly string[] = [],
  ) {
    this.declared = declaredObjectsOf(tool);
  }

  /**
   * Counts the names an object in brackets is sent as, each of which repeats the names of the objects around it, before
   * any of them is written. An object that nests too deep is refused where its texts are read.
   *
   * @throws InvalidInputError when one of them, or all together, are longer than the request can have them
   * @throws Error when the server fills the object
   */
  assertLengths(value: StyledValue, object: Record<string, unknown>): void {
    if (value.style !== 'deepObject') return;
    const objects = [{ length: value.key.length, object, depth: 1 }];
    for (let next = objects.pop(); next !== undefined; next = objects.pop()) {
      for (const [property, item] of Object.entries(next.object)) {
        if (item === undefined) continue;
        const length = next.length + property.length + 2;
        // An empty list is no pair
        const pairs = Array.isArray(item) ? item.length : 1;
        this.charactersLeft -= (length + 1) * pairs;
        if (this.charactersLeft < 0) {
          throw this.refusedLength(value, `its names come to more than ${MAX_REPEATED_LENGTH} characters`);
        }
        if (isJsonObject(item)) {
          if (next.depth < MAX_DEPTH) objects.push({ length, object: item, depth: next.depth + 1 });
        } else if (length > MAX_NAME_LENGTH && pairs > 0) {
          throw this.refusedLength(value, `a name in it has more than ${MAX_NAME_LENGTH} characters`);
        }
      }
    }
  }

  private refusedLength(value: StyledValue, reason: string): Error {
    const problem = `${labelOf(value)} is too long: ${reason}`;
    return value.isInjected ? refusedValue(this.tool, problem) : refusedInput(this.tool, problem);
  }

  /**
   * Checks the names an object is sent as. One the document does not declare has to be a plain name, and the same as no
   * other property of the object. The names the server fills are none of the caller's.
   *
   * @throws InvalidInputError when an API can read one of them as another parameter or property, or in parts of its own
   * @throws Error when it does so in an object that the server fills, unless the call gives the name in another object
   */
  assertOwn(value: StyledValue, object: Record<string, unknown>): void {
    const sent = Object.keys(object).filter((property) => object[property] !== undefined);
    const injected = new Set(value.injected);
    const properties = sent.filter((property) => !injected.has(property));
    const filled = sent.filter((property) => injected.has(property));
    const ownerOf = this.namesBeside(value);
    const declared = this.declared.propertiesOf(value.schema);

    this.assertPlain(value, value.schema, properties);
    for (const property of properties) {
      const name = nameOf(value, property);
      const ofDocument =
        ownerOf('parameters', name) ?? (declared.has(property) ? undefined : ownerOf('objectProperties', name));
      const owner = ofDocument ?? this.sent.ownerOf(name);
      if (owner === undefined) continue;
      // Of two objects that are sent under the name, the server's stays as it is
      const other = ofDocument === undefined ? this.values.find(({ key }) => key === owner) : undefined;
      const isOthers = value.isInjected && other !== undefined;
      throw isOthers ? this.refusedName(other, name, value.key) : this.refusedName(value, name, owner);
    }
    this.assertNoCredential(value, filled);
    this.assertSetOnce(value, value.isInjected ? sent : filled);
    for (const property of properties) this.sent.add(nameOf(value, property), value.key);
    if (value.style === 'deepObject') this.assertPlainWithin(value, value.schema, object);
  }

  /** Checks that no API reads a name the server fills as that of a credential. Not every one is known at startup. */
  private assertNoCredential(value: StyledValue, filled: string[]): void {
    if (filled.length === 0) return;
    for (const credential of this.credentials) {
      const isCredential = namesReadAs([credential]);
      const property = filled.find((name) => isCredential(nameOf(value, name)));
      if (property === undefined) continue;
      const shown = `'${escapeControlCharacters(property)}'`;
      const owner = labelOf({ type: value.type, key: credential });
      throw this.refused({ ...value, isInjected: true }, `${shown}, which is sent as part of ${owner}`);
    }
  }

  /** The error for an object with a name that another value has. A call need not have given it: the default is sent too. */
  private refusedName(value: StyledValue, name: string, owner: string): Error {
    const byDefault = isJsonObject(value.schema) ? value.schema['default'] : undefined;
    const isName = namesReadAs([name]);
    const isInDefault =
      isJsonObject(byDefault) && Object.keys(byDefault).some((property) => isName(nameOf(value, property)));
    const reason = `that is sent as part of ${labelOf({ type: value.type, key: owner })}`;
    return this.refused(value, isInDefault ? `${reason}, which the document's default for it has too` : reason);
  }

  /** Checks that the server sends no name in two objects. */
  private assertSetOnce(value: StyledValue, properties: string[]): void {
    const names = properties.map((property) => nameOf(value, property));
    const owner = names.map((name) => this.sentByServer.get(name)).find((other) => other !== undefined);
    if (owner !== undefined) {
      const [label, other] = [value.key, owner].map((key) => labelOf({ type: value.type, key }));
      throw refusedValue(this.tool, `the values injected for ${other} and ${label} are sent under one name`);
    }
    for (const name of names) this.sentByServer.set(name, value.key);
  }

  /** The value or credential that has a name some API reads as this one, also as a property its schema declares. */
  ownerOf(name: string): string | undefined {
    const { parameters, objectProperties } = this.namesOfAll();
    return parameters.ownerOf(name) ?? objectProperties.ownerOf(name);
  }

  /** Checks the names of the objects inside an object, which are sent in brackets after its own. */
  private assertPlainWithin(value: StyledValue, schema: unknown, object: Record<string, unknown>): void {
    for (const [property, inner] of Object.entries(object)) {
      if (!isJsonObject(inner)) continue;
      const ofInner = this.declared.schemaOf(schema, property);
      this.assertPlain(value, ofInner, Object.keys(inner));
      this.assertPlainWithin(value, ofInner, inner);
    }
  }

  /**
   * Checks that every API reads the undeclared properties of one object as names of their own. All of them follow the
   * same name of the object, so they are compared without it.
   */
  private assertPlain(value: StyledValue, schema: unknown, properties: string[]): void {
    const declared = this.declared.propertiesOf(schema);
    const inBrackets = value.style === 'deepObject';
    const undeclaredNames = new SentNames(true);
    const isCookie = value.type === 'cookie' && !value.isForm;

    for (const property of properties) {
      const isDeclared = declared.has(property);
      const shown = `'${escapeControlCharacters(property)}'`;
      const isBroken = inBrackets ? /[[\]]/.test(property) : isCookie && !COOKIE_NAME.test(property);
      if (isBroken || (!isDeclared && !isPlainName(property, value.type))) {
        const example = inBrackets || isCookie ? '' : " or 'page[size]'";
        throw this.refused(value, `named ${shown}: a name is a text such as 'size'${example}`);
      }
      if (isDeclared) continue;
      const name = nameWithin(property, inBrackets);
      const sameProperty = this.declared.namesOf(schema, inBrackets).ownerOf(name) ?? undeclaredNames.ownerOf(name);
      if (sameProperty !== undefined) {
        throw this.refused(
          value,
          `${shown}, which some APIs read as its property '${escapeControlCharacters(sameProperty)}'`,
        );
      }
      undeclaredNames.add(name, property);
    }
  }

  private refused(value: StyledValue, reason: string): Error {
    const label = labelOf(value);
    if (value.isInjected) {
      return refusedValue(this.tool, `the value injected for ${label} cannot have a property ${reason}`);
    }
    return refusedInput(this.tool, `${label[0].toUpperCase()}${label.slice(1)} cannot have a property ${reason}`);
  }

  /** Looks a name up in those of the other values and of the credentials, or in the properties other objects declare. */
  private namesBeside(
    value: StyledValue,
  ): (kind: 'parameters' | 'objectProperties', name: string) => string | undefined {
    const isBeside = ({ name, value: other }: SentName): boolean => {
      // A credential keeps its name in any case, also before brackets
      if (other === undefined) return true;
      // `Page` beside a deepObject `page` is a choice of the document: no property of the object makes it one name
      return other !== value && !(value.style === 'deepObject' && isBeginningOf(name, value.key));
    };
    // Every property of the object is looked up through the same names
    const firsts = new Map<SentName[], SentName | undefined>();
    const firstOf: FirstOf = (names) => {
      if (!firsts.has(names)) firsts.set(names, names.find(isBeside));
      return firsts.get(names);
    };
    return (kind, name) => this.namesOfAll()[kind].ownerOf(name, firstOf);
  }

  /** The names of the values and of the request's credentials, and the properties the values declare. */
  private namesOfAll(): { parameters: SentNames; objectProperties: SentNames } {
    if (this.allNames) return this.allNames;
    const parameters = new SentNames();
    const objectProperties = new SentNames();
    for (const value of this.values) {
      parameters.add(value.key, value.key, value);
      if (value.style === 'deepObject' || !sendsPropertyNames(value)) continue;
      for (const property of this.declared.propertiesOf(value.schema)) objectProperties.add(property, value.key, value);
    }
    for (const name of this.credentials) parameters.add(name, name);
    this.allNames = { parameters, objectProperties };
    return this.allNames;
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nameOf(value: StyledValue, property: string): string {
  return value.style === 'deepObject' ? `${value.key}[${property}]` : property;
}

/** A property as a name that is compared only with those of the same object. */
function nameWithin(property: string, inBrackets: boolean): string {
  return inBrackets ? `object[${property}]` : property;
}
