// The `require` variant of `#mcp-server`: the MCP SDK's Ajv validator loads with the first one built, not with the server (#948).
// Upstream, the SDK loads Ajv with the server even when it is given a validator: modelcontextprotocol/typescript-sdk#3269.
import type { AjvJsonSchemaValidator as AjvValidator } from '@modelcontextprotocol/server/validators/ajv';

export { Server, type ServerOptions } from './compat-server';

type AjvValidatorClass = typeof AjvValidator;
export type AjvJsonSchemaValidator = AjvValidator;

// Built with `new.target`, so the instance is one of this class and of a subclass, and the SDK's methods are inherited
export const AjvJsonSchemaValidator = function AjvJsonSchemaValidator(
  this: unknown,
  ...args: ConstructorParameters<AjvValidatorClass>
): AjvValidator {
  const { AjvJsonSchemaValidator: Validator } = require('@modelcontextprotocol/server/validators/ajv') as {
    AjvJsonSchemaValidator: AjvValidatorClass;
  };
  const lazyPrototype = (AjvJsonSchemaValidator as unknown as AjvValidatorClass).prototype;
  if (Object.getPrototypeOf(lazyPrototype) !== Validator.prototype)
    Object.setPrototypeOf(lazyPrototype, Validator.prototype);
  return Reflect.construct(Validator, args, new.target ?? AjvJsonSchemaValidator);
} as unknown as AjvValidatorClass;
