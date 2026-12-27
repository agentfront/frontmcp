// The MCP Server for browser and Worker builds: v2's server picks its shims through its own export conditions.
export { Server, type ServerOptions } from './compat-server';
// v2's Ajv validator is a 154 KB pre-bundled build of Ajv, and it makes code from each schema, which a Worker refuses to
// run. Its `@cfworker/json-schema` one (which its browser and Worker shims load anyway) checks the same schemas, so these
// builds ship only that one.
export { CfWorkerJsonSchemaValidator as AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/cf-worker';
