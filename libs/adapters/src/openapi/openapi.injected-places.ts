import type { ParameterLocation } from 'mcp-from-openapi';

import type { InputTransform } from './openapi.types';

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
