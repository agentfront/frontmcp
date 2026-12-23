// The MCP SDK as a Node process loads it from @frontmcp/protocol: its CommonJS builds bundled into dist/mcp/ (#948).
// Its shims build Ajv only when a server or client is given no validator, which FrontMCP always gives, and the
// bundles are written as ASCII, so V8 keeps their source one byte per character. Browser and workerd builds keep
// importing the SDK's packages (see the #mcp-sdk/* imports of package.json).
const path = require('node:path');
const { copyFileSync, mkdirSync, readFileSync } = require('node:fs');
const esbuild = require('esbuild');

const NAMESPACE = 'mcp-sdk';
// What the core bundle's zod reads a schema deferred by DEFERRED from
const DEFERRED_SCHEMA = '__frontmcpDeferredSchema';
// The SDK's zod is the one FrontMCP's schemas use, so a server loads a single copy (#951)
const BUNDLED_ZOD = new Set(['zod', 'zod/v4']);
// The protocol's schemas, of which a server uses a few, are built with FrontMCP's lazy factories on first use (#948)
const LAZY_SCHEMA_BUNDLES = new Set(['core']);
const LAZY_ZOD = `const zod=require("@frontmcp/lazy-zod/zod");const{internalZ,lazyZ}=require("@frontmcp/lazy-zod");
const lazy={};for(const name of Object.keys(zod))lazy[name]=typeof internalZ[name]==="function"?internalZ[name]:zod[name];
module.exports=lazy;Object.defineProperty(lazy,${JSON.stringify(DEFERRED_SCHEMA)},{value:lazyZ});
Object.defineProperty(lazy,"__esModule",{value:true});`;
const SDK_PACKAGE = /^@modelcontextprotocol\/(core|server|client|node)(\/.*)?$/;
// Dependencies the SDK reads only behind an option FrontMCP never sets, loaded the first time one of their exports is
// read: @opentelemetry/api, read by a Server or Client built with `openTelemetry: true`
const ON_FIRST_READ = new Set(['@opentelemetry/api']);
// Module-level values of the SDK that build protocol schemas when it loads, each built on first use instead (#948):
// a core schema that reads another one (see READS_SCHEMA), the core lists and records whose issues limitIssues() caps by
// replacing their `_zod.run`, and the elicitation key sets that read five schemas' shapes.
const DEFERRED = [
  {
    file: /[\\/]@modelcontextprotocol[\\/]core[\\/]dist[\\/]schemas-[\w-]+\.cjs$/,
    schemaReaders: true,
    builders: ['limitIssues'],
  },
  { file: /[\\/]@modelcontextprotocol[\\/]core[\\/]dist[\\/]auth-[\w-]+\.cjs$/, schemaReaders: true },
  {
    file: /[\\/]@modelcontextprotocol[\\/]server[\\/]dist[\\/]src-[\w-]+\.cjs$/,
    values: ['ROOT_KEYS', 'PROPERTY_KEYS_BY_TYPE', 'SUPPORTED_STRING_FORMATS'],
  },
];

const OWN_SOURCES = path.join(__dirname, 'src', 'mcp-sdk');
// The SDK's Responses and Headers: plain ones inside a request the Node transport handles (src/mcp-sdk/node-web.ts)
const NODE_WEB_GLOBALS = 'var{Response,Headers}=require("./web.js");';

// Each bundle by the SDK modules it holds; a second module of a bundle is read the first time one of its exports is.
// web and node are FrontMCP's own: the Node transport without @hono/node-server and Node's fetch implementation (#948)
const BUNDLES = {
  core: { from: '@modelcontextprotocol/core/internal' },
  server: {
    from: '@modelcontextprotocol/server',
    lazy: { StdioServerTransport: '@modelcontextprotocol/server/stdio' },
    banner: NODE_WEB_GLOBALS,
  },
  'server-ajv': { from: '@modelcontextprotocol/server/validators/ajv' },
  web: { file: path.join(OWN_SOURCES, 'node-web.ts') },
  node: { file: path.join(OWN_SOURCES, 'node-streamable-http.ts') },
  client: {
    from: '@modelcontextprotocol/client',
    lazy: { StdioClientTransport: '@modelcontextprotocol/client/stdio' },
  },
};

// The bundle that serves each SDK specifier FrontMCP or the SDK imports, and the #mcp-sdk/* import FrontMCP's build
// names it by
const BUNDLE_OF = {
  '@modelcontextprotocol/core': ['core', 'core'],
  '@modelcontextprotocol/core/internal': ['core', 'core-internal'],
  '@modelcontextprotocol/server': ['server', 'server'],
  '@modelcontextprotocol/server/stdio': ['server', 'server-stdio'],
  '@modelcontextprotocol/server/validators/ajv': ['server-ajv', 'server-ajv'],
  '@modelcontextprotocol/node': ['node', 'node'],
  '@modelcontextprotocol/client': ['client', 'client'],
  '@modelcontextprotocol/client/stdio': ['client', 'client-stdio'],
};

// The SDK's shims load Ajv with the server or client; these load it on the first read of the default validator
// (modelcontextprotocol/typescript-sdk#3269)
const SHIMS = {
  '@modelcontextprotocol/server/_shims': `exports.process=require("node:process");
Object.defineProperty(exports,"DefaultJsonSchemaValidator",{enumerable:true,get:()=>require("./server-ajv.js").AjvJsonSchemaValidator});`,
  '@modelcontextprotocol/client/_shims': `exports.CORS_IS_POSSIBLE=false;
Object.defineProperty(exports,"DefaultJsonSchemaValidator",{enumerable:true,get:()=>require("./server-ajv.js").AjvJsonSchemaValidator});`,
};

// A JS string literal of value, with the characters JSON.stringify leaves that can end a script or a line escaped
const literal = (value) =>
  JSON.stringify(value).replace(
    /[<>/\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

function entrySource({ from, lazy = {} }) {
  const lazyExports = Object.entries(lazy).map(
    ([name, specifier]) =>
      `Object.defineProperty(exports,${literal(name)},{enumerable:true,get:()=>require(${literal(specifier)})[${literal(name)}]});`,
  );
  return `Object.defineProperties(exports,Object.getOwnPropertyDescriptors(require(${literal(from)})));${lazyExports.join('')}`;
}

/** Where `const <name> = <init>;` starts at the start of a line, and where its initializer starts and ends. */
function constDeclaration(source, name) {
  const declaration = `const ${name} = `;
  const start = source.startsWith(declaration) ? 0 : source.indexOf(`\n${declaration}`) + 1;
  if (start === 0 && !source.startsWith(declaration)) {
    throw new Error(
      `The MCP SDK no longer declares ${name} at the top of a module: update DEFERRED in esbuild.mcp-sdk.js`,
    );
  }
  const from = start + declaration.length;
  let depth = 0;
  let quote;
  for (let index = from; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (char === '\\') index++;
      else if (char === quote) quote = undefined;
    } else if (char === '`') {
      throw new Error(`${name} is initialized with a template literal, which DEFERRED doesn't read`);
    } else if (char === '"' || char === "'") quote = char;
    else if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth--;
    else if (char === ';' && depth === 0) return { start, from, end: index };
  }
  throw new Error(`${name}'s declaration doesn't end`);
}

// What builds a lazy-zod stand-in when it is read: its shape, and the schema methods lazy-zod doesn't chain
const READS_SCHEMA = /\.(?:shape|meta|overwrite)\b/;

/** The module-level `const <name>Schema = ...;` of a module whose initializer builds another schema. */
function schemasReadingSchemas(source) {
  const names = [...source.matchAll(/^const (\w+Schema) = /gm)].map((match) => match[1]);
  const readers = names.filter((name) => {
    const { from, end } = constDeclaration(source, name);
    return READS_SCHEMA.test(source.slice(from, end));
  });
  if (names.length > 0 && readers.length === 0)
    throw new Error('No MCP SDK schema reads another one any more: drop schemaReaders');
  return readers;
}

/**
 * The source of an SDK module with the module-level values DEFERRED names built on first use: a schema becomes a
 * lazy-zod stand-in, a builder (a function that returns a schema) returns a stand-in that calls it on first use, and a
 * value becomes a function that builds it once, called where the value was read.
 */
function withDeferredValues(source, { schemas = [], values = [], builders = [], schemaReaders = false }) {
  let result = source;
  if (schemaReaders) schemas = [...schemas, ...schemasReadingSchemas(source)];
  for (const name of builders) {
    const declaration = `\nfunction ${name}(`;
    const start = `\n${result}`.indexOf(declaration);
    if (start === -1) {
      throw new Error(
        `The MCP SDK no longer declares ${name}() at the top of a module: update DEFERRED in esbuild.mcp-sdk.js`,
      );
    }
    const rest = result.slice(start + declaration.length - 1);
    const parameters = rest.slice(0, rest.indexOf(')'));
    const deferred = `require("zod/v4").${DEFERRED_SCHEMA}(() => ${name}$(${parameters}))`;
    result = `${result.slice(0, start)}function ${name}(${parameters}) { return ${deferred}; }\nfunction ${name}$(${rest}`;
  }
  for (const name of schemas) {
    const { from, end } = constDeclaration(result, name);
    const init = result.slice(from, end);
    result = `${result.slice(0, from)}require("zod/v4").${DEFERRED_SCHEMA}(() => ${init})${result.slice(end)}`;
  }
  for (const name of values) {
    const { start, from, end } = constDeclaration(result, name);
    const init = result.slice(from, end);
    const rest = result.slice(end + 1).replace(/\w+/g, (word) => (word === name ? `${name}$()` : word));
    if (!rest.includes(`${name}$()`)) throw new Error(`${name} is declared but never read`);
    result = `${result.slice(0, start)}let ${name}$value;\nconst ${name}$ = () => (${name}$value ??= ${init});${rest}`;
  }
  return result;
}

/** A module whose exports are those of the module `load` requires, required the first time one of them is read. */
function onFirstReadSource(load) {
  return `let loaded;module.exports=new Proxy({},{get:(_,key)=>(loaded??=${load})[key]});`;
}

// FrontMCP's own Node transport, which the node bundle holds, and the `require` variant that loads it from there
const NODE_TRANSPORT = /^\.\/mcp-sdk\/node-streamable-http$/;
const LAZY_NODE_TRANSPORT = /[\\/]lazy-mcp-streamable-http\.ts$/;

/** Points `@modelcontextprotocol/*` imports of FrontMCP's own build at `#mcp-sdk/<bundle>`, and the lazy Node transport at `#mcp-sdk/node`. */
const mcpSdkImports = {
  name: 'mcp-sdk-imports',
  setup(build) {
    build.onResolve({ filter: SDK_PACKAGE }, (args) =>
      BUNDLE_OF[args.path] ? { path: `#mcp-sdk/${BUNDLE_OF[args.path][1]}`, external: true } : undefined,
    );
    build.onResolve({ filter: NODE_TRANSPORT }, (args) =>
      LAZY_NODE_TRANSPORT.test(args.importer) ? { path: '#mcp-sdk/node', external: true } : undefined,
    );
  },
};

function vendorPlugin(name, owner) {
  // Not require.resolve(): with it esbuild adds interop helpers that rename the SDK's, which cjs-interop-in-place then misses
  const ownerRequire = `require("node:module").createRequire(require("node:module").createRequire(__filename).resolve(${literal(owner)}))`;
  return {
    name: 'mcp-sdk-vendor',
    setup(build) {
      build.onResolve({ filter: /.*/, namespace: NAMESPACE }, (args) => ({ path: args.path, external: true }));
      build.onResolve({ filter: /^\.\/node-web$/ }, () =>
        name === 'web' ? undefined : { path: './web.js', external: true },
      );
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (args.kind === 'entry-point') return undefined;
        if (SHIMS[args.path]) return { path: args.path, namespace: NAMESPACE, pluginData: 'shim' };
        const [bundle] = BUNDLE_OF[args.path] ?? [];
        if (bundle) return bundle === name ? undefined : { path: `./${bundle}.js`, external: true };
        if (SDK_PACKAGE.test(args.path)) throw new Error(`${args.path} is not one of the MCP SDK bundles`);
        if (args.path.startsWith('node:')) return { path: args.path, external: true };
        if (BUNDLED_ZOD.has(args.path)) {
          return LAZY_SCHEMA_BUNDLES.has(name)
            ? { path: args.path, namespace: NAMESPACE, pluginData: 'lazy-zod' }
            : { path: '@frontmcp/lazy-zod/zod', external: true };
        }
        const pluginData = ON_FIRST_READ.has(args.path) ? 'on-first-read' : 'dependency';
        return { path: args.path, namespace: NAMESPACE, pluginData };
      });
      build.onLoad({ filter: /\.cjs$/ }, (args) => {
        const deferred = DEFERRED.find(({ file }) => file.test(args.path));
        return deferred
          ? { contents: withDeferredValues(readFileSync(args.path, 'utf8'), deferred), loader: 'js' }
          : undefined;
      });
      build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) => ({
        contents:
          args.pluginData === 'shim'
            ? SHIMS[args.path]
            : args.pluginData === 'lazy-zod'
              ? LAZY_ZOD
              : args.pluginData === 'on-first-read'
                ? onFirstReadSource(`${ownerRequire}(${literal(args.path)})`)
                : `module.exports=${ownerRequire}(${literal(args.path)});`,
        loader: 'js',
      }));
    },
  };
}

/** Writes dist/mcp/<bundle>.js for each bundle, with the SDK's license next to them. */
async function buildMcpSdk(outdir) {
  mkdirSync(outdir, { recursive: true });
  for (const [name, bundle] of Object.entries(BUNDLES)) {
    const owner = bundle.from?.split('/').slice(0, 2).join('/') ?? '@modelcontextprotocol/server';
    await esbuild.build({
      ...(bundle.file
        ? { entryPoints: [bundle.file] }
        : {
            stdin: {
              contents: entrySource(bundle),
              resolveDir: process.cwd(),
              loader: 'js',
              sourcefile: `mcp-sdk/${name}.js`,
            },
          }),
      ...(bundle.banner ? { banner: { js: bundle.banner } } : {}),
      outfile: path.join(outdir, `${name}.js`),
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node24',
      minifyWhitespace: true,
      lineLimit: 200,
      charset: 'ascii',
      legalComments: 'none',
      logLevel: 'warning',
      plugins: [vendorPlugin(name, owner)],
    });
  }
  const serverPackage = path.resolve(path.dirname(require.resolve('@modelcontextprotocol/server')), '..');
  copyFileSync(path.join(serverPackage, 'LICENSE'), path.join(outdir, 'LICENSE'));
}

module.exports = { BUNDLE_OF, buildMcpSdk, mcpSdkImports, onFirstReadSource, withDeferredValues };

if (require.main === module) {
  buildMcpSdk(path.resolve(process.argv[2] ?? 'libs/protocol/dist/mcp')).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
