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

/** A part of the names in {@link SentNames}, and the parts that follow it in them. */
interface NamePart {
  owner: string;
  endsName: boolean;
  next: Map<string, NamePart>;
}

/** Names of a request, each with the parameter or property that has it. */
class SentNames {
  private readonly firstParts: NamePart['next'] = new Map();

  constructor(private readonly itemsApart = false) {}

  add(name: string, owner: string): void {
    for (const parts of partsAsRead(name, this.itemsApart)) {
      let level = this.firstParts;
      parts.forEach((part, index) => {
        const known = level.get(part) ?? { owner, endsName: false, next: new Map() };
        level.set(part, known);
        if (index === parts.length - 1 && !known.endsName) Object.assign(known, { owner, endsName: true });
        level = known.next;
      });
    }
  }

  /** The owner of a name some API reads as this one, as a part of it, or as what it is a part of. */
  ownerOf(name: string): string | undefined {
    for (const parts of partsAsRead(name, this.itemsApart)) {
      let level = this.firstParts;
      let known: NamePart | undefined;
      for (const part of parts) {
        known = level.get(part);
        if (known === undefined || known.endsName) break;
        level = known.next;
      }
      if (known !== undefined) return known.owner;
    }
    return undefined;
  }
}

/**
 * A test for the names that some API reads as one of these, as a part of it, or as what it is a part of.
 *
 * @param object - The `deepObject` the tested names are in: one of these that it is within is none of them
 */
export function namesReadAs(names: readonly string[], object?: string): (name: string) => boolean {
  const sent = new SentNames();
  for (const name of names) {
    if (object === undefined || !isBeginningOf(name, object)) sent.add(name, name);
  }
  return (name) => sent.ownerOf(name) !== undefined;
}

/** Keeps the properties objects are sent as from filling a name that is not theirs. */
export class ObjectNames {
  /** The names sent for an object that the caller or the document gives it, each with its value. */
  private readonly sent = new SentNames();
  /** The names sent with a value of the server's, each with its object. The document can have both `id` and `ID`. */
  private readonly sentByServer = new Map<string, string>();

  /**
   * @param values - Every value of the request in one place: its query, its cookies, its form, or the matrix parameters
   * @param credentials - The names of the credentials in that place
   */
  constructor(
    private readonly tool: McpOpenAPITool,
    private readonly values: readonly StyledValue[],
    private readonly credentials: readonly string[] = [],
  ) {}

  /**
   * Checks the names an object is sent as. One the document does not declare has to be a plain name, and the same as no
   * other property of the object. The names the server fills are none of the caller's.
   *
   * @throws InvalidInputError when an API can read one of them as another parameter or property, or in parts of its own
   * @throws Error when it does so in an object that the server fills, unless the call gives the name in another object
   */
  assertOwn(value: StyledValue, object: Record<string, unknown>): void {
    const sent = Object.keys(object).filter((property) => object[property] !== undefined);
    const properties = sent.filter((property) => !value.injected?.includes(property));
    const { parameters, objectProperties } = this.namesBeside(value);
    const declared = new Set(this.propertiesOf(value));

    this.assertPlain(value, value, properties);
    for (const property of properties) {
      const name = nameOf(value, property);
      const ofDocument =
        parameters.ownerOf(name) ?? (declared.has(property) ? undefined : objectProperties.ownerOf(name));
      const owner = ofDocument ?? this.sent.ownerOf(name);
      if (owner === undefined) continue;
      // Of two objects that are sent under the name, the server's stays as it is
      const other = ofDocument === undefined ? this.values.find(({ key }) => key === owner) : undefined;
      const isOthers = value.isInjected && other !== undefined;
      throw isOthers ? this.refusedName(other, name, value.key) : this.refusedName(value, name, owner);
    }
    const filled = sent.filter((property) => !properties.includes(property));
    this.assertNoCredential(value, filled);
    this.assertSetOnce(value, value.isInjected ? sent : filled);
    for (const property of properties) this.sent.add(nameOf(value, property), value.key);
    if (value.style === 'deepObject') this.assertPlainWithin(value, value, object);
  }

  /** Checks that no API reads a name the server fills as that of a credential. Not every one is known at startup. */
  private assertNoCredential(value: StyledValue, filled: string[]): void {
    const object = value.style === 'deepObject' ? value.key : undefined;
    for (const credential of this.credentials) {
      const isCredential = namesReadAs([credential], object);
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
    const { parameters, objectProperties } = this.namesBeside();
    return parameters.ownerOf(name) ?? objectProperties.ownerOf(name);
  }

  /** Checks the names of the objects inside an object, which are sent in brackets after its own. */
  private assertPlainWithin(value: StyledValue, parent: StyledValue, object: Record<string, unknown>): void {
    for (const [property, inner] of Object.entries(object)) {
      if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) continue;
      const nested: StyledValue = {
        ...parent,
        key: nameOf(parent, property),
        schema: declaredProperty(this.tool.inputSchema, parent.schema, property),
      };
      this.assertPlain(value, nested, Object.keys(inner));
      this.assertPlainWithin(value, nested, inner as Record<string, unknown>);
    }
  }

  /** Checks that every API reads the undeclared properties of one object as names of their own. */
  private assertPlain(value: StyledValue, object: StyledValue, properties: string[]): void {
    const declared = new Set(this.propertiesOf(object));
    const inBrackets = value.style === 'deepObject';
    // A number in the brackets of a deepObject is the name of a property, not the position in a list
    const declaredNames = new SentNames(inBrackets);
    for (const property of declared) declaredNames.add(nameOf(object, property), property);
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
      const name = nameOf(object, property);
      const sameProperty = declaredNames.ownerOf(name) ?? undeclaredNames.ownerOf(name);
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

  /** The names of the other values and of the request's credentials, and the properties other objects declare. */
  private namesBeside(value?: StyledValue): { parameters: SentNames; objectProperties: SentNames } {
    const parameters = new SentNames();
    const objectProperties = new SentNames();
    const add = (names: SentNames, name: string, owner: string): void => {
      // `Page` beside a deepObject `page` is a choice of the document: no property of the object makes it one name
      if (value?.style === 'deepObject' && isBeginningOf(name, value.key)) return;
      names.add(name, owner);
    };
    for (const other of this.values) {
      if (other === value) continue;
      add(parameters, other.key, other.key);
      if (other.style === 'deepObject' || !sendsPropertyNames(other)) continue;
      for (const property of this.propertiesOf(other)) add(objectProperties, property, other.key);
    }
    for (const name of this.credentials) add(parameters, name, name);
    return { parameters, objectProperties };
  }

  /** The properties an object declares. */
  private propertiesOf(value: StyledValue): string[] {
    return declaredPropertyNames(this.tool.inputSchema, value.schema);
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nameOf(value: StyledValue, property: string): string {
  return value.style === 'deepObject' ? `${value.key}[${property}]` : property;
}
