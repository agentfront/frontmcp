import type { McpOpenAPITool, ParameterMapper } from 'mcp-from-openapi';

import { InvalidInputError } from '@frontmcp/sdk';
import { escapeControlCharacters } from '@frontmcp/utils';

import { declaredPropertyNames } from './openapi.schema-check';

/** Whether each item of a query list, or each property of an object, is sent as a pair of its own. */
export function isExploded(mapper: ParameterMapper): boolean {
  return mapper.explode ?? (mapper.style ?? 'form') === 'form';
}

/** A text, and then parts in brackets: `size`, `page[size]`, `ids[]`. */
const PLAIN_NAME = /^[^[\]]+(?:\[[^[\]]*\])*$/;

/** Whether every API that reads parts in a name reads the same ones in this one. */
function isPlainName(name: string): boolean {
  const [text] = name.split('[', 1);
  return PLAIN_NAME.test(name) && text === text.trim() && !/\p{Cc}/u.test(name);
}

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

/** A part of the names in {@link QueryNames}, and the parts that follow it in them. */
interface NamePart {
  owner: string;
  endsName: boolean;
  next: Map<string, NamePart>;
}

/** Query names, each with the parameter or property that has it. */
class QueryNames {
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

/** Keeps the properties objects are sent as from filling a query name that is not theirs. */
export class ObjectQueryNames {
  private readonly queryMappers: ParameterMapper[];
  /** The names sent for an object, each with its parameter. */
  private readonly sent = new QueryNames();

  constructor(
    private readonly tool: McpOpenAPITool,
    private readonly securityNames: string[],
  ) {
    this.queryMappers = tool.mapper.filter((mapper) => mapper.type === 'query');
  }

  /**
   * Checks the names an object is sent as. One the document does not declare has to be a plain name, and the same as no
   * other property of the object.
   *
   * @throws InvalidInputError when an API can read one of them as another query parameter or property, or in parts of
   * its own
   */
  assertOwn(mapper: ParameterMapper, properties: string[]): void {
    const isDeepObject = mapper.style === 'deepObject';
    const nameOf = (property: string): string => (isDeepObject ? `${mapper.key}[${property}]` : property);
    const refused = (reason: string): InvalidInputError =>
      new InvalidInputError(`Query parameter '${mapper.key}' cannot have a property ${reason}`);

    const { parameters, objectProperties } = this.namesBeside(mapper);
    const declared = new Set(this.propertiesOf(mapper));
    const declaredNames = new QueryNames();
    for (const property of declared) declaredNames.add(nameOf(property), property);
    const undeclaredNames = new QueryNames(true);

    for (const property of properties) {
      const isDeclared = declared.has(property);
      const shown = `'${escapeControlCharacters(property)}'`;
      if (!isDeclared && !isPlainName(property)) {
        throw refused(`named ${shown}: a name is a text such as 'size'${isDeepObject ? '' : " or 'page[size]'"}`);
      }
      const name = nameOf(property);
      const owner =
        parameters.ownerOf(name) ??
        this.sent.ownerOf(name) ??
        (isDeclared ? undefined : objectProperties.ownerOf(name));
      if (owner !== undefined) throw refused(`that is sent as part of query parameter '${owner}'`);
      if (isDeclared) continue;
      const sameProperty = declaredNames.ownerOf(name) ?? undeclaredNames.ownerOf(name);
      if (sameProperty !== undefined) {
        throw refused(`${shown}, which some APIs read as its property '${escapeControlCharacters(sameProperty)}'`);
      }
      undeclaredNames.add(name, property);
    }
    for (const property of properties) this.sent.add(nameOf(property), mapper.key);
  }

  /** The names of the other query parameters and of the request's credentials, and the properties other objects declare. */
  private namesBeside(mapper: ParameterMapper): { parameters: QueryNames; objectProperties: QueryNames } {
    const parameters = new QueryNames();
    const objectProperties = new QueryNames();
    const add = (names: QueryNames, name: string, owner: string): void => {
      // `Page` beside a deepObject `page` is a choice of the document: no property of the object makes it one name
      if (mapper.style === 'deepObject' && isBeginningOf(name, mapper.key)) return;
      names.add(name, owner);
    };
    for (const other of this.queryMappers) {
      if (other === mapper) continue;
      add(parameters, other.key, other.key);
      if (other.style === 'deepObject' || !isExploded(other)) continue;
      for (const property of this.propertiesOf(other)) add(objectProperties, property, other.key);
    }
    for (const name of this.securityNames) add(parameters, name, name);
    return { parameters, objectProperties };
  }

  /** The properties an object parameter declares. */
  private propertiesOf(mapper: ParameterMapper): string[] {
    return declaredPropertyNames(this.tool.inputSchema, this.tool.inputSchema.properties?.[mapper.inputKey]);
  }
}
