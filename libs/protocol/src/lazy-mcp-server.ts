// The `require` variant of `#mcp-server`: the MCP SDK's Ajv validator loads with the first one built, not with the server (#948).
import type { AjvJsonSchemaValidator as AjvValidator } from '@modelcontextprotocol/server/validators/ajv';

export { Server, type ServerOptions } from './compat-server';

type AjvValidatorClass = typeof AjvValidator;
export type AjvJsonSchemaValidator = AjvValidator;

export const AjvJsonSchemaValidator = function AjvJsonSchemaValidator(
  ...args: ConstructorParameters<AjvValidatorClass>
): AjvValidator {
  const { AjvJsonSchemaValidator: Validator } = require('@modelcontextprotocol/server/validators/ajv') as {
    AjvJsonSchemaValidator: AjvValidatorClass;
  };
  return new Validator(...args);
} as unknown as AjvValidatorClass;
