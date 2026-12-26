import type { McpOpenAPITool, ParameterLocation } from 'mcp-from-openapi';

import type { ExtendedToolMetadata, InputTransform } from './openapi.types';

/** An input of a tool that an injected value is for, or a property of an input that is an object. */
export interface InjectedPlace {
  /** The input. */
  inputKey: string;
  /** The property of the input's object; without it, the input itself. */
  property?: string;
  /** The place of the request the object's properties are sent in. */
  sentIn?: ParameterLocation;
  /**
   * When the value is set: `withBody` only in a body that is sent anyway, `ifSent` only in the stead of a value the
   * caller sends. The caller's own is dropped or refused in any case.
   */
  fill: 'always' | 'withBody' | 'ifSent' | 'never';
  /** The field, parameter or credential sent beside the object whose name is refused in it, rather than dropped. */
  refusedFor?: string;
  /** Whether a value the request can't carry there is left out, rather than refused by the request. */
  isOptional?: boolean;
  /** The document's default of a required parameter, sent there when the server has no value the request can carry. */
  fallback?: unknown;
  /** Whether the document names it. */
  isNamed: boolean;
  /** Whether the object takes properties the document doesn't name, and this is one of them. */
  isFreeForm?: boolean;
  /** Whether the tool still lists the property, because a part of the object's schema (`oneOf`, `allOf`) has it. */
  isListed?: boolean;
  /** Its name in the request, where each property is sent as a pair of its own. */
  pair?: PairName;
  /** Whether the document takes the object with these properties alone. Without it, one the caller leaves out stays so. */
  takesAlone?: (properties: readonly string[]) => boolean;
  /** The document's default for the input: sent for a required one the caller leaves out, and in one that is made. */
  default?: Record<string, unknown>;
}

/** The name of a pair, which some APIs read other names as. */
export interface PairName {
  name: string;
  /** What stands before each property in its name: the `filter` of `filter[size]`, in a `deepObject`. */
  prefix?: string;
  /** Whether some API reads the name of another property of the object as this one. */
  isReadAs: (property: string) => boolean;
}

/** Told of what is left out of a place, and why, in a text that says nothing of the value itself. */
export type OnLeftOut = (place: Pick<InjectedPlace, 'inputKey' | 'property' | 'sentIn'>, text: string) => void;

/** A transform of one tool, with the places its value goes to when these are more than the input it names. */
export interface ToolInputTransform extends InputTransform {
  /** Each input and top-level property of its name: `queryId` and `bodyId` for `id`, or `id` in the input `body`. */
  places?: InjectedPlace[];
  /** Whether `inputKey` is the input of a security scheme of the tool: its value goes to no other place. */
  isCredential?: boolean;
  /** Whether it is one in another tool only: here the value goes to the input of that very name. */
  isCredentialElsewhere?: boolean;
  /** The places of the name that stay the caller's, because the value is a credential, of this tool or another. */
  callersPlaces?: InjectedPlace[];
}

/** The places a transform's value goes to; without any, the input it names. */
export function placesOfTransform({ inputKey, places }: ToolInputTransform): InjectedPlace[] {
  return places ?? [{ inputKey, fill: 'always', isNamed: true }];
}

/** The inputs of a tool that the server fills, and the properties it fills in the others. */
interface InjectedNames {
  inputs: ReadonlySet<string>;
  properties: ReadonlyMap<string, ReadonlySet<string>>;
}

const NO_TRANSFORMS: readonly InputTransform[] = [];
const NO_PROPERTIES: ReadonlySet<string> = new Set();

/** The names by the tool's list of transforms, which is made with the tool: a request asks for each of its inputs. */
const namesByTransforms = new WeakMap<readonly InputTransform[], InjectedNames>();

function injectedNamesOf({ metadata }: McpOpenAPITool): InjectedNames {
  const transforms = (metadata as ExtendedToolMetadata).adapter?.inputTransforms ?? NO_TRANSFORMS;
  const known = namesByTransforms.get(transforms);
  if (known) return known;
  const inputs = new Set<string>();
  const properties = new Map<string, Set<string>>();
  for (const { inputKey, property, refusedFor } of transforms.flatMap(placesOfTransform)) {
    if (property === undefined) inputs.add(inputKey);
    else if (refusedFor === undefined) {
      properties.set(inputKey, new Set([...(properties.get(inputKey) ?? []), property]));
    }
  }
  const names = { inputs, properties };
  namesByTransforms.set(transforms, names);
  return names;
}

/** Whether the server alone fills an input: its value is never the caller's. */
export function isInjected(tool: McpOpenAPITool, inputKey: string): boolean {
  return injectedNamesOf(tool).inputs.has(inputKey);
}

/**
 * The properties of an input that the server alone fills. What the caller sends for one is dropped before the request is
 * built, so one that is there has the server's value.
 */
export function injectedPropertiesOf(tool: McpOpenAPITool, inputKey: string): ReadonlySet<string> {
  return injectedNamesOf(tool).properties.get(inputKey) ?? NO_PROPERTIES;
}
