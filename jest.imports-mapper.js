/**
 * Jest moduleNameMapper entries for resolving #imports (package.json "imports" field).
 *
 * Jest does not natively support Node.js conditional #imports, so we resolve
 * them explicitly to the "default" (Node) condition. Spread these into any
 * jest config that defines its own moduleNameMapper (which overrides the preset).
 */
const path = require('path');

const root = __dirname;

module.exports = {
  // @frontmcp/utils conditionals
  '^#crypto-provider$': path.resolve(root, 'libs/utils/src/crypto/node.ts'),
  '^#async-context$': path.resolve(root, 'libs/utils/src/async-context/node-async-context.ts'),
  '^#event-emitter$': path.resolve(root, 'libs/utils/src/event-emitter/node-event-emitter.ts'),
  '^#env$': path.resolve(root, 'libs/utils/src/env/node-env.ts'),
  '^#path$': path.resolve(root, 'libs/utils/src/path/node-path.ts'),

  // @frontmcp/protocol MCP conditionals
  '^#mcp-streamable-http$': path.resolve(root, 'libs/protocol/src/node-mcp-streamable-http.ts'),
  '^#mcp-server$': path.resolve(root, 'libs/protocol/src/node-mcp-server.ts'),
  '^#server-types$': path.resolve(root, 'libs/protocol/src/node-server-types.ts'),

  // @frontmcp/sdk conditionals
  '^#sse-transport$': path.resolve(root, 'libs/sdk/src/transport/adapters/polyfills/node-sse-transport.ts'),
  '^#shared-server$': path.resolve(root, 'libs/sdk/src/shared/index.ts'),
  '^#enclave-core$': path.resolve(root, 'libs/sdk/src/job/enclave/enclave-core.ts'),
  '^#import-computed$': path.resolve(root, 'libs/sdk/src/esm-loader/import-computed.ts'),
  '^#js-yaml$': path.resolve(root, 'libs/sdk/src/third-party/js-yaml.ts'),
  '^#semver$': path.resolve(root, 'libs/sdk/src/third-party/semver.ts'),
  '^#uipack-render$': path.resolve(root, 'libs/sdk/src/third-party/uipack-render.ts'),
  '^#protocol-client$': path.resolve(root, 'libs/sdk/src/third-party/protocol-client.ts'),
  '^#observability$': path.resolve(root, 'libs/sdk/src/third-party/observability.ts'),

  // @frontmcp/plugin-codecall conditionals
  '^#node-vm-enclave$': path.resolve(root, 'plugins/plugin-codecall/src/services/runtime/node-vm-enclave.ts'),

  // One ioredis for every package under test: @frontmcp/utils opens every Redis client (#1503), so a
  // spec's jest.mock('ioredis') must reach the copy utils loads, not a package's own nested copy.
  '^ioredis$': require.resolve('ioredis', { paths: [root] }),
};
