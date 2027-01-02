import {
  generateCliEntry,
  isNativeDepName,
  type CliEntryOptions,
  resolveToolCommandName,
  skilledOpenApiToolNames,
  extractTemplateParams,
  RESERVED_COMMANDS,
} from '../cli-runtime/generate-cli-entry';
import { type ExtractedSchema, type ExtractedTool } from '../cli-runtime/schema-extractor';

function makeSchema(overrides?: Partial<ExtractedSchema>): ExtractedSchema {
  return {
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    jobs: [],
    capabilities: { skills: false, jobs: false, workflows: false },
    skillAssets: [],
    ...overrides,
  };
}

function makeOptions(overrides?: Partial<CliEntryOptions>): CliEntryOptions {
  return {
    appName: 'test-app',
    appVersion: '1.0.0',
    description: 'Test application',
    serverBundleFilename: 'test-app.bundle.js',
    outputDefault: 'text',
    authRequired: false,
    excludeTools: [],
    nativeDeps: {},
    schema: makeSchema(),
    ...overrides,
  };
}

describe('generateCliEntry', () => {
  describe('doctor', () => {
    it("checks the CLI's own minimum Node.js major when the app sets no nodeVersion", () => {
      const { engines } = jest.requireActual<{ engines: { node: string } }>('../../../../../package.json');
      const minNodeMajor = engines.node.match(/\d+/)?.[0];
      const source = generateCliEntry(makeOptions());
      expect(source).toContain(`if (nodeMajor >= ${minNodeMajor})`);
      expect(source).toContain(`(>=${minNodeMajor} required)`);
    });

    it("checks the app's nodeVersion when it sets one", () => {
      const source = generateCliEntry(makeOptions({ nodeVersion: '>=26.1.0' }));
      expect(source).toContain('if (nodeMajor >= 26)');
      expect(source).toContain('(>=26 required)');
    });
  });

  it('should generate valid JavaScript with commander', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain("require('commander')");
    expect(source).toContain('.name(');
    expect(source).toContain('.version(');
    expect(source).toContain('parseAsync');
  });

  it('should include app name and version', () => {
    const source = generateCliEntry(makeOptions({
      appName: 'my-server',
      appVersion: '2.3.4',
    }));
    expect(source).toContain('"my-server"');
    expect(source).toContain('"2.3.4"');
  });

  it('records the cli build target, then the deployment env defaults, before anything else runs (#680)', () => {
    const source = generateCliEntry(makeOptions({ env: { API_BASE: 'https://api.example.com' } }));
    const head = source.split('\n').slice(0, 6).join('\n');
    expect(head).toContain("globalThis.FRONTMCP_BUILD_TARGET = globalThis.FRONTMCP_BUILD_TARGET || 'cli';");
    expect(head).toContain('if (process.env["API_BASE"] === undefined) process.env["API_BASE"] = "https://api.example.com";');
    expect(source.indexOf('FRONTMCP_BUILD_TARGET')).toBeLessThan(source.indexOf("require('commander')"));
  });

  it('should include global --output option', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain("'--output <mode>'");
  });

  describe('tool commands', () => {
    it('should generate subcommand for each tool', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'search_users',
              description: 'Search for users',
              inputSchema: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: 'Search query' },
                  limit: { type: 'integer', description: 'Max results' },
                },
                required: ['query'],
              },
            },
          ],
        }),
      }));

      expect(source).toContain('"search-users"');
      expect(source).toContain('"Search for users"');
      expect(source).toContain('"--query <value>"');
      expect(source).toContain('"--limit <number>"');
      expect(source).toContain('callTool("search_users"');
    });

    it('should convert tool names with underscores to kebab-case', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'get_user_details',
              description: 'Get user details',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"get-user-details"');
    });

    it('should exclude tools in excludeTools list', () => {
      const source = generateCliEntry(makeOptions({
        excludeTools: ['internal_tool'],
        schema: makeSchema({
          tools: [
            {
              name: 'public_tool',
              description: 'Public',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'internal_tool',
              description: 'Internal',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"public-tool"');
      expect(source).not.toContain('callTool("internal_tool"');
    });

    it('should handle tool with no properties', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [{
            name: 'ping',
            description: 'Ping the server',
            inputSchema: { type: 'object' },
          }],
        }),
      }));

      expect(source).toContain('"ping"');
      expect(source).toContain('"Ping the server"');
    });
  });

  describe('tool name conflict resolution', () => {
    it('should append -tool suffix for reserved command names', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'resource',
              description: 'A tool named resource',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"resource-tool"');
      expect(source).toContain('callTool("resource"');
    });

    it('should rename login tool to login-tool', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'login',
              description: 'A tool named login',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"login-tool"');
    });

    it('should rename skills tool to skills-tool', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'skills',
              description: 'A tool named skills',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"skills-tool"');
      expect(source).toContain('callTool("skills"');
    });

    it('should rename job tool to job-tool', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'job',
              description: 'A tool named job',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"job-tool"');
      expect(source).toContain('callTool("job"');
    });

    it('should rename workflow tool to workflow-tool', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'workflow',
              description: 'A tool named workflow',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"workflow-tool"');
      expect(source).toContain('callTool("workflow"');
    });

    it('should not rename non-conflicting tool names', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'search',
              description: 'Search tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('"search"');
      expect(source).not.toContain('"search-tool"');
    });

    it('should track tool command names for help grouping', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'my_tool',
              description: 'My tool',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('_toolCommandNames');
      expect(source).toContain('"my-tool"');
    });
  });

  describe('JSON arg parsing', () => {
    it('should wrap object-typed args in JSON.parse', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'update_config',
              description: 'Update config',
              inputSchema: {
                type: 'object',
                properties: {
                  settings: { type: 'object', description: 'Config object' },
                },
              },
            },
          ],
        }),
      }));

      expect(source).toContain('JSON.parse');
      expect(source).toContain('Invalid JSON for --settings');
    });

    it('should not JSON.parse string-typed args', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'echo',
              description: 'Echo',
              inputSchema: {
                type: 'object',
                properties: {
                  message: { type: 'string', description: 'Message' },
                },
              },
            },
          ],
        }),
      }));

      // Should not have JSON.parse for a string field
      const lines = source.split('\n');
      const messageLines = lines.filter(l => l.includes('"message"'));
      const hasJsonParse = messageLines.some(l => l.includes('JSON.parse'));
      expect(hasJsonParse).toBe(false);
    });

    it('should handle nullable object types', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'test_tool',
              description: 'Test',
              inputSchema: {
                type: 'object',
                properties: {
                  data: { type: ['object', 'null'], description: 'Data' },
                },
              },
            },
          ],
        }),
      }));

      expect(source).toContain('JSON.parse');
    });
  });

  describe('resource commands', () => {
    it('should include resource list and read commands', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'resource'");
      expect(source).toContain("'list'");
      expect(source).toContain("'read <uri>'");
      expect(source).toContain('listResources');
      expect(source).toContain('readResource');
    });
  });

  describe('template commands', () => {
    it('should generate template list and read commands', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          resourceTemplates: [
            {
              uriTemplate: 'users://{userId}/profile',
              name: 'user_profile',
              description: 'Get user profile',
            },
          ],
        }),
      }));

      expect(source).toContain("'template'");
      expect(source).toContain('listResourceTemplates');
      expect(source).toContain('"user-profile"');
      expect(source).toContain('"--user-id <value>"');
      expect(source).toContain('users://{userId}/profile');
    });

    it('should extract multiple params from template', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          resourceTemplates: [
            {
              uriTemplate: 'repos://{owner}/{repo}/issues',
              name: 'repo_issues',
              description: 'List repo issues',
            },
          ],
        }),
      }));

      expect(source).toContain('"--owner <value>"');
      expect(source).toContain('"--repo <value>"');
    });

    it('keeps simple params required and expands them through the same helper', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          resourceTemplates: [{ uriTemplate: 'users://{userId}/profile', name: 'user_profile', description: 'Profile' }],
        }),
      }));

      expect(source).toContain('.requiredOption("--user-id <value>", "Template parameter: userId")');
      expect(source).toContain('templateParams["userId"] = rawOpts["userId"];');
      expect(source).not.toContain('"--+user-id');
    });

    it('expands reserved-expansion params with their operator semantics, so "/" is not encoded', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          resourceTemplates: [
            {
              uriTemplate: 'skill://{+skillPath}/{+filePath}',
              name: 'sep2640-skill-file',
              description: 'Read a skill file',
            },
          ],
        }),
      }));

      expect(source).toContain('.option("--skill-path <value>", "Template parameter: skillPath")');
      expect(source).toContain('.option("--file-path <value>", "Template parameter: filePath")');
      expect(source).toContain('.addOption(new Option("--+skill-path <value>").hideHelp())');
      expect(source).toContain(
        'templateParams["skillPath"] = rawOpts["skillPath"] !== undefined ? rawOpts["skillPath"] : rawOpts["+skillPath"];',
      );
      expect(source).toContain(`expandUriTemplate("skill://{+skillPath}/{+filePath}", templateParams)`);
      expect(source).not.toContain('encodeURIComponent(rawOpts');
    });

    it('should not generate template commands when no templates', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ resourceTemplates: [] }),
      }));

      expect(source).toContain('// No resource templates extracted');
    });
  });

  describe('subscribe commands', () => {
    it('should include subscribe resource command', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'subscribe'");
      expect(source).toContain("'resource <uri>'");
      expect(source).toContain('subscribeResource');
      expect(source).toContain('onResourceUpdated');
    });

    it('should include subscribe notification command', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'notification <name>'");
      expect(source).toContain('onNotification');
    });

    it('should include SIGINT handler for graceful cleanup', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('SIGINT');
      expect(source).toContain('Unsubscribing');
    });

    it('should use formatSubscriptionEvent for output', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('formatSubscriptionEvent');
    });
  });

  describe('login command', () => {
    it('should include login command when authRequired', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("'login'");
      expect(source).toContain("'--server <url>'");
      expect(source).toContain("'--session <name>'");
      expect(source).toContain("'--scope <scopes>'");
      expect(source).toContain("'--no-browser'");
    });

    it('should not include login command when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain("'login'");
    });

    it('should require server URL', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain('Server URL required');
      expect(source).toContain('FRONTMCP_SERVER_URL');
    });

    it('should use oauth helper for login flow', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain('oauthHelper.startOAuthLogin');
    });

    it('should store credentials after successful login', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain('creds.createCredentialStore');
      expect(source).toContain('Logged in successfully');
    });

    it.each([true, false])('should print the account of the stored credential (native sign-in: %s)', (nativeSignIn) => {
      const source = generateCliEntry(
        makeOptions({ authRequired: true, oauthConfig: { serverUrl: 'https://mcp.example.com', nativeSignIn } }),
      );
      expect(source).toContain('console.log(oauthHelper.describeAccount(credential))');
    });

    it('should use oauthConfig defaults when provided', () => {
      const source = generateCliEntry(makeOptions({
        authRequired: true,
        oauthConfig: {
          serverUrl: 'https://auth.example.com',
          clientId: 'my-client',
          defaultScope: 'read write',
          portRange: [18000, 18050],
          timeout: 60000,
        },
      }));

      expect(source).toContain('"https://auth.example.com"');
      expect(source).toContain('"my-client"');
      expect(source).toContain('"read write"');
      expect(source).toContain('18000');
      expect(source).toContain('18050');
      expect(source).toContain('60000');
    });
  });

  describe('native sign-in (cli.oauth.nativeSignIn)', () => {
    const nativeOptions = (oauth: Partial<NonNullable<CliEntryOptions['oauthConfig']>> = {}) =>
      makeOptions({
        authRequired: true,
        oauthConfig: { serverUrl: 'https://mcp.example.com', clientId: 'my-cli', defaultScope: 'read', nativeSignIn: true, ...oauth },
      });
    const connectOptionsOf = (source: string) =>
      source.slice(source.indexOf('async function connectOptions()'), source.indexOf('async function connectInProcess('));

    it('is off by default: login posts to the server, and nothing loads @frontmcp/auth/native', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true, oauthConfig: { serverUrl: 'https://mcp.example.com' } }));
      expect(source).toContain('oauthHelper.startOAuthLogin');
      expect(source).not.toContain('@frontmcp/auth/native');
      expect(connectOptionsOf(source)).not.toContain('getNativeTokens');
    });

    it('signs in with signInNative at the configured issuer, for the resource, on the configured ports', () => {
      const source = generateCliEntry(
        nativeOptions({ issuer: 'https://idp.example.com', resource: 'https://mcp.example.com/mcp', portRange: [18000, 18010] }),
      );
      expect(source).toContain("var nativeAuth = require('@frontmcp/auth/native');");
      expect(source).toContain('await nativeAuth.signInNative({');
      // With --no-browser the user carries the URL to a browser
      expect(source).toContain('callbackFromAnyUser: !opts.browser,');
      expect(source).toContain('issuer: "https://idp.example.com" || serverUrl,');
      expect(source).toContain('clientId: "my-cli",');
      expect(source).toContain('resource: "https://mcp.example.com/mcp",');
      expect(source).toContain('redirectPort: [18000, 18010],');
      expect(source).toContain('store: nativeTokenStore(sessionName),');
      expect(source).not.toContain('oauthHelper.startOAuthLogin');
      expect(() => new Function(source.replace(/^#!.*\n/, ''))).not.toThrow();
    });

    it('signs in at the server URL when no issuer is set, on the default ports', () => {
      const source = generateCliEntry(nativeOptions());
      expect(source).toContain('issuer: "" || serverUrl,');
      expect(source).toContain('redirectPort: [17830, 17850],');
    });

    it('refreshes the stored tokens before a command, and says to log in again when it cannot', () => {
      const connectOptions = connectOptionsOf(generateCliEntry(nativeOptions()));
      expect(connectOptions).toContain('var nativeTokens = credBlob && credBlob.metadata && credBlob.metadata.nativeTokens;');
      expect(connectOptions).toContain('await nativeAuth.getNativeTokens({');
      expect(connectOptions).toContain(`throw new Error('The session expired. Run "' + APP_NAME + ' login" again.');`);
      expect(connectOptions.indexOf('getNativeTokens')).toBeLessThan(connectOptions.indexOf('if (!credBlob || !credBlob.token)'));
    });

    it('keeps the tokens in the credential store, with the access token where connect --token puts it', () => {
      const source = generateCliEntry(nativeOptions());
      expect(source).toContain('token: tokens.accessToken,');
      expect(source).toContain('metadata: { scope: tokens.scope, serverUrl: tokens.issuer, nativeTokens: tokens }');
    });

    it('generates nothing for it without authRequired', () => {
      const source = generateCliEntry(makeOptions({ oauthConfig: { serverUrl: 'https://mcp.example.com', nativeSignIn: true } }));
      expect(source).not.toContain('@frontmcp/auth/native');
    });
  });

  describe('login numbers (cli.oauth.timeout and portRange)', () => {
    const loginWith = (oauth: Record<string, unknown>, nativeSignIn: boolean) => () =>
      generateCliEntry(
        makeOptions({
          authRequired: true,
          oauthConfig: { serverUrl: 'https://mcp.example.com', nativeSignIn, ...oauth } as CliEntryOptions['oauthConfig'],
        }),
      );

    it.each([
      ['a timeout given as text', { timeout: '120000' }, 'cli.oauth.timeout'],
      ['a fractional timeout', { timeout: 1.5 }, 'cli.oauth.timeout'],
      ['a port given as text', { portRange: ['17830', 17850] }, 'cli.oauth.portRange[0]'],
      ['a port past 65535', { portRange: [17830, 70000] }, 'cli.oauth.portRange[1]'],
      ['a range of one port', { portRange: [17830] }, 'cli.oauth.portRange'],
    ])('fails the build on %s, for either login', (_case, oauth, field) => {
      for (const nativeSignIn of [true, false]) {
        expect(loginWith(oauth, nativeSignIn)).toThrow(field);
      }
    });

    it('writes whole numbers into either login as they are', () => {
      for (const nativeSignIn of [true, false]) {
        const source = loginWith({ timeout: 90_000, portRange: [18000, 18010] }, nativeSignIn)();
        expect(source).toContain(nativeSignIn ? 'redirectPort: [18000, 18010],' : 'portStart: 18000,');
        expect(source).toContain(nativeSignIn ? 'timeoutMs: 90000,' : 'timeout: 90000,');
      }
    });
  });

  describe('logout command', () => {
    it('should include logout command when authRequired', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("'logout'");
      expect(source).toContain("'--session <name>'");
      expect(source).toContain("'--all'");
    });

    it('should not include logout command when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain("'logout'");
    });

    it('should support logging out all sessions', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain('store.list()');
      expect(source).toContain('session(s)');
    });

    it('should use active session by default', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain('sessions.getActiveSessionName()');
    });
  });

  describe('auth error handling', () => {
    it('should detect AUTHORIZATION_REQUIRED in tool errors', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [{
            name: 'protected_tool',
            description: 'Needs auth',
            inputSchema: { type: 'object', properties: {} },
          }],
        }),
      }));

      expect(source).toContain("meta.code === 'AUTHORIZATION_REQUIRED'");
      expect(source).toContain('meta.authUrl');
      expect(source).not.toContain('auth_url');
      expect(source).toContain('Authorization required');
      expect(source).toContain('login');
    });
  });

  describe('auth token injection', () => {
    it('should inject auth token in getClient when authRequired', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain('credBlob');
      expect(source).toContain('authToken');
      expect(source).toContain('getActiveSessionName');
    });

    it('should not inject auth token when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain('credBlob');
      expect(source).not.toContain('Not logged in');
      expect(source).toContain("return Object.assign({ mode: 'cli' }, QUESTION_OPTIONS);");
    });

    it('refuses to connect without a stored credential, before trying the daemon', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      const connectOptions = source.slice(source.indexOf('async function connectOptions()'), source.indexOf('async function connectInProcess('));
      expect(connectOptions).toContain('if (!credBlob || !credBlob.token)');
      expect(connectOptions).toContain(
        `throw new Error('Not logged in. Run "' + APP_NAME + ' login" or "' + APP_NAME + ' connect --token <token>" first.');`,
      );
      const getClient = source.slice(source.indexOf('async function getClient()'), source.indexOf('async function closeClient()'));
      expect(getClient.indexOf('await connectOptions()')).toBeGreaterThan(-1);
      expect(getClient.indexOf('await connectOptions()')).toBeLessThan(getClient.indexOf("require('./daemon-client')"));
    });

    it('sends the stored token on the daemon path and the in-process path alike', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("return Object.assign({ authToken: credBlob.token, mode: 'cli' }, QUESTION_OPTIONS);");
      expect(source).toContain('authToken: connectOpts.authToken,');
      expect(source).toContain('_client = await connectInProcess(connectOpts);');
      expect(source).toContain('return connect(configOrClass, connectOpts);');
    });
  });

  describe('daemon routing', () => {
    function getClientOf(source: string): string {
      return source.slice(source.indexOf('async function getClient()'), source.indexOf('async function closeClient()'));
    }

    it('sends the commands to the http.entryPath the server was built with', () => {
      const source = generateCliEntry(makeOptions({ schema: makeSchema({ httpEntryPath: '/mcp' }) }));
      expect(source).toContain('var BUILT_ENTRY_PATH = "/mcp";');
      expect(getClientOf(source)).toContain("entryPath: '/' + daemonEntryPath().replace(/^\\/+|\\/+$/g, '')");
    });

    it('falls back to the entry path the SDK defaults to when the server sets none', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('var BUILT_ENTRY_PATH = null;');
      expect(source).toContain("(process.env.FRONTMCP_HTTP_ENTRY_PATH || '')");
    });

    it('starts the daemon on the entry path the commands send to', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('FRONTMCP_HTTP_ENTRY_PATH: daemonEntryPath()');
    });

    it('connects to the daemon before using it, and says why when it falls back to in-process', () => {
      const getClient = getClientOf(generateCliEntry(makeOptions()));
      expect(getClient).toContain('await dc.connect();');
      expect(getClient).toContain("'); running the command in-process.'");
      expect(getClient.indexOf('await dc.connect();')).toBeLessThan(getClient.indexOf('connectInProcess(connectOpts)'));
    });
  });

  describe('--stdio', () => {
    it('ends a server that fails to start with code 1, and forces it only after two seconds', async () => {
      const failure = new Error('no token');
      const sdk = { FrontMcpInstance: { runStdio: jest.fn().mockRejectedValue(failure) } };
      const modules: Record<string, unknown> = { '@frontmcp/sdk': sdk, '../test-app.bundle.js': { default: {} } };
      const requireModule = (id: string): unknown => modules[id] ?? jest.requireActual(id);
      const entryProcess = { argv: ['node', 'test-app', '--stdio'], env: {}, exitCode: undefined, exit: jest.fn() };
      const entryConsole = { error: jest.fn() };
      const unref = jest.fn();
      const setTimer = jest.fn((_force: () => void, _delayMs: number) => ({ unref }));
      const source = generateCliEntry(makeOptions({ selfContained: true })).replace(/^#!.*\n/, '');

      new Function('require', 'process', 'console', 'setTimeout', source)(
        requireModule,
        entryProcess,
        entryConsole,
        setTimer,
      );
      await new Promise((resolve) => setImmediate(resolve));

      expect(entryConsole.error).toHaveBeenCalledWith('Stdio server failed:', failure);
      expect(entryProcess.exitCode).toBe(1);
      expect(entryProcess.exit).not.toHaveBeenCalled();
      expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 2_000);
      expect(unref).toHaveBeenCalled();
      setTimer.mock.calls[0][0]();
      expect(entryProcess.exit).toHaveBeenCalledWith(1);
    });
  });

  describe('oauth helper require', () => {
    it('should require oauth-helper when oauthConfig is provided', () => {
      const source = generateCliEntry(makeOptions({
        oauthConfig: { serverUrl: 'https://auth.example.com' },
      }));
      expect(source).toContain("require('./oauth-helper')");
    });

    it('should not require oauth-helper at top level when no oauthConfig', () => {
      const source = generateCliEntry(makeOptions());
      // login command always requires it locally, but header shouldn't have it
      const headerSection = source.split('var program')[0];
      expect(headerSection).not.toContain("var oauthHelper = require('./oauth-helper')");
    });
  });

  describe('grouped help output', () => {
    it('should configure custom help formatter', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('configureHelp');
      expect(source).toContain('formatHelp');
    });

    it('should group commands into categories', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'Tools'");
      expect(source).toContain("'Resources & Prompts'");
      expect(source).toContain("'System'");
      expect(source).toContain("'Subscriptions'");
    });

    it('should not include Auth group when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      // Auth group should not be in the groups object
      expect(source).not.toContain("'Auth': []");
    });

    it('should include Auth group when authRequired is true', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("'Auth'");
    });

    it('should include Skills group when skills capability is true', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: true, jobs: false, workflows: false } }),
      }));
      expect(source).toContain("'Skills'");
      expect(source).toContain("'skills'");
    });

    it('should include Jobs group when jobs capability is true', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: true, workflows: false } }),
      }));
      expect(source).toContain("'Jobs'");
      expect(source).toContain("'job'");
    });

    it('should include Workflows group when workflows capability is true', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: false, workflows: true } }),
      }));
      expect(source).toContain("'Workflows'");
      expect(source).toContain("'workflow'");
    });

    it('prints the help with no command, and leaves an unknown command to commander', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("process.argv.concat('--help')");
      expect(source).not.toContain('program.action(');
      expect(source).not.toContain("program.on('command:*'");
    });
  });

  describe('system tool filtering', () => {
    it('should not include execute-job as a tool command', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            { name: 'execute-job', description: 'Execute job', inputSchema: { type: 'object', properties: {} } },
            { name: 'get-job-status', description: 'Job status', inputSchema: { type: 'object', properties: {} } },
          ],
          capabilities: { skills: false, jobs: true, workflows: false },
        }),
      }));

      expect(source).not.toContain('callTool("execute-job"');
      expect(source).not.toContain('callTool("get-job-status"');
    });

    it('should not include list-jobs, register-job, or remove-job as tool commands', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            { name: 'list-jobs', description: 'List jobs', inputSchema: { type: 'object', properties: {} } },
            { name: 'register-job', description: 'Register job', inputSchema: { type: 'object', properties: {} } },
            { name: 'remove-job', description: 'Remove job', inputSchema: { type: 'object', properties: {} } },
            { name: 'my_tool', description: 'My tool', inputSchema: { type: 'object', properties: {} } },
          ],
          capabilities: { skills: false, jobs: true, workflows: false },
        }),
      }));

      expect(source).not.toContain('callTool("list-jobs"');
      expect(source).not.toContain('callTool("register-job"');
      expect(source).not.toContain('callTool("remove-job"');
      expect(source).toContain('callTool("my_tool"');
    });

    it('should not include list-workflows, register-workflow, or remove-workflow as tool commands', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            { name: 'list-workflows', description: 'List workflows', inputSchema: { type: 'object', properties: {} } },
            { name: 'register-workflow', description: 'Register workflow', inputSchema: { type: 'object', properties: {} } },
            { name: 'remove-workflow', description: 'Remove workflow', inputSchema: { type: 'object', properties: {} } },
          ],
          capabilities: { skills: false, jobs: false, workflows: true },
        }),
      }));

      expect(source).not.toContain('callTool("list-workflows"');
      expect(source).not.toContain('callTool("register-workflow"');
      expect(source).not.toContain('callTool("remove-workflow"');
    });

    it('should not include execute-workflow as a tool command', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            { name: 'execute-workflow', description: 'Execute workflow', inputSchema: { type: 'object', properties: {} } },
            { name: 'get-workflow-status', description: 'Workflow status', inputSchema: { type: 'object', properties: {} } },
          ],
          capabilities: { skills: false, jobs: false, workflows: true },
        }),
      }));

      expect(source).not.toContain('callTool("execute-workflow"');
      expect(source).not.toContain('callTool("get-workflow-status"');
    });
  });

  describe('skills commands', () => {
    it('should generate skills commands when skills capability is true', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: true, jobs: false, workflows: false } }),
      }));

      expect(source).toContain("'skills'");
      expect(source).toContain("'search [query]'");
      expect(source).toContain("'load <ids...>'");
      expect(source).toContain("'read <name>'");
      expect(source).toContain('searchSkills');
      expect(source).toContain('loadSkills');
      expect(source).toContain('listSkills');
    });

    it('exits 1 when skills load finds fewer skills than it was asked for, naming the missing ones', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: true, jobs: false, workflows: false } }),
      }));
      const load = source.slice(source.indexOf("'load <ids...>'"), source.indexOf("'read <name>'"));
      expect(load).toContain("console.log('Loaded ' + loaded.length + ' of ' + ids.length + ' skill(s).');");
      expect(load).toContain('if (loaded.length < ids.length) {');
      expect(load).toContain('warnings.forEach(function(warning) { console.error(warning); });');
      expect(load).toContain('process.exitCode = 1;');
    });

    it("loads skills with the 'markdown' format, so each part of a skill is printed once", () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: true, jobs: false, workflows: false } }),
      }));
      const load = source.slice(source.indexOf("'load <ids...>'"), source.indexOf("'read <name>'"));
      expect(load).toContain("client.loadSkills(ids, { format: 'markdown' })");
    });

    it('exits 1 when skills read finds no skill, in text and json output', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: true, jobs: false, workflows: false } }),
      }));
      const read = source.slice(source.indexOf("'read <name>'"), source.indexOf("'List available skills'"));
      expect(read).toContain("if ((result.skills || []).length === 0) process.exitCode = 1;");
      expect(read).toContain(`console.error('Skill "' + name + '" not found.');`);
    });

    it('should not generate skills commands when skills capability is false', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: false, workflows: false } }),
      }));

      expect(source).not.toContain('searchSkills');
      expect(source).not.toContain('listSkills');
    });
  });

  describe('Skilled OpenAPI commands', () => {
    const metaTools: ExtractedTool[] = [
      { name: 'search_skill', description: 'Search skills', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'load_skill', description: 'Load skills', inputSchema: { type: 'object', properties: { skillId: { type: 'string' } } } },
      { name: 'execute_action', description: 'Run one action', inputSchema: { type: 'object', properties: { actionId: { type: 'string' } } } },
      { name: 'run_workflow', description: 'Run a script', inputSchema: { type: 'object', properties: { script: { type: 'string' } } } },
    ];
    const ownTool: ExtractedTool = { name: 'create_invoice', description: 'Create an invoice', inputSchema: { type: 'object', properties: {} } };
    const fallbackTool: ExtractedTool = { name: 'sendElicitationResult', description: 'Answer a question', inputSchema: { type: 'object', properties: {} } };
    const skillCapabilities = { skills: true, jobs: false, workflows: false };

    function sourceFor(tools: ExtractedTool[], overrides?: Partial<CliEntryOptions>): string {
      return generateCliEntry(makeOptions({ schema: makeSchema({ tools, capabilities: skillCapabilities }), ...overrides }));
    }

    it('adds the commands at the top level and under skills for a server whose only tools are the plugin\'s', () => {
      const source = sourceFor([...metaTools, fallbackTool]);

      expect(source).toContain(`require('./skilled-commands').registerSkilledCommands(program, {
  getClient: getClient,
  toolNames: ["search_skill","load_skill","execute_action","run_workflow"],
  topLevel: true
});`);
      expect(source).toContain(`else if (["search_skill","load_skill","execute","run_workflow","skills"].indexOf(name) !== -1) groups['Skills'].push(sub);`);
      expect(source).toContain('program._toolCommandNames = [];');
      expect(source).not.toContain('searchSkills');
    });

    it('adds them only under skills for a server with tools of its own, which keep their commands', () => {
      const source = sourceFor([ownTool, ...metaTools]);

      expect(source).toContain('topLevel: false');
      expect(source).toContain(`else if (["skills"].indexOf(name) !== -1) groups['Skills'].push(sub);`);
      expect(source).toContain('program._toolCommandNames = ["create-invoice"];');
      expect(source).not.toContain('.command("search-skill")');
      expect(source).not.toContain('callTool("run_workflow"');
    });

    it('keeps the standard skills commands for a server without the plugin', () => {
      const source = sourceFor([ownTool, metaTools[0]]);

      expect(source).not.toContain('registerSkilledCommands');
      expect(source).toContain('searchSkills');
      expect(source).toContain('.command("search-skill")');
    });

    it('leaves out the command of a meta-tool cli.excludeTools names', () => {
      const source = sourceFor(metaTools, { excludeTools: ['run_workflow'] });

      expect(source).toContain('toolNames: ["search_skill","load_skill","execute_action"],');
      expect(source).toContain(`["search_skill","load_skill","execute","skills"].indexOf(name)`);
    });

    it("has install read the bundle skills with the commands the CLI has, and add --refresh-skills", () => {
      const topLevel = sourceFor(metaTools, { excludeTools: ['run_workflow'] });
      const grouped = sourceFor([ownTool, ...metaTools]);

      expect(topLevel).toContain('var SKILLED = {"toolNames":["search_skill","load_skill","execute_action"],"topLevel":true};');
      expect(grouped).toContain('"topLevel":false};');
      expect(topLevel).toContain("bundleSkillsRead = await bundleSkillsModule.readBundleSkills(await getClient());");
      expect(topLevel).toContain(".option('--refresh-skills', ");
      expect(() => new Function(topLevel.replace(/^#!.*\n/, ''))).not.toThrow();
    });

    it('has install write no bundle skills for a server without the plugin', () => {
      expect(sourceFor([ownTool])).toContain('var SKILLED = null;');
    });

    it('finds the plugin when its four meta-tools are listed', () => {
      expect(skilledOpenApiToolNames(metaTools, [])).toEqual(['search_skill', 'load_skill', 'execute_action', 'run_workflow']);
      expect(skilledOpenApiToolNames(metaTools.slice(0, 3), [])).toBeUndefined();
    });
  });

  describe('questions from the server', () => {
    it('answers them in the terminal, with --yes for every yes/no one, in-process and through the daemon', () => {
      const source = generateCliEntry(makeOptions());

      expect(source).toContain("var elicitation = require('./terminal-elicitation');");
      expect(source).toContain("onElicitation: elicitation.createElicitationHandler({ assumeYes: function() { return !!program.opts().yes; } }),");
      expect(source).toContain('capabilities: { elicitation: { form: {} } }');
      expect(source).toContain('onElicitation: connectOpts.onElicitation');
      expect(source).toContain(".option('--yes', 'Answer yes to the questions the server asks, such as confirming a destructive action')");
    });

    it('has no command for the tool a server lists for clients that cannot answer', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ tools: [{ name: 'sendElicitationResult', description: 'Answer', inputSchema: { type: 'object' } }] }),
      }));

      expect(source).toContain('// No tools extracted');
    });
  });

  describe('job commands', () => {
    it('should generate job commands when jobs capability is true', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: true, workflows: false } }),
      }));

      expect(source).toContain("'job'");
      expect(source).toContain("'run'");
      expect(source).toContain("'status <runId>'");
      expect(source).toContain('listJobs');
      expect(source).toContain('executeJob');
      expect(source).toContain('getJobStatus');
    });

    it('should not generate job commands when jobs capability is false', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: false, workflows: false } }),
      }));

      expect(source).not.toContain('listJobs');
      expect(source).not.toContain('executeJob');
    });

    it('should include --input and --background options for job run', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: true, workflows: false } }),
      }));

      expect(source).toContain("'--input <json>'");
      expect(source).toContain("'--background'");
    });
  });

  describe('workflow commands', () => {
    it('should generate workflow commands when workflows capability is true', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: false, workflows: true } }),
      }));

      expect(source).toContain("'workflow'");
      expect(source).toContain('listWorkflows');
      expect(source).toContain('executeWorkflow');
      expect(source).toContain('getWorkflowStatus');
    });

    it('should not generate workflow commands when workflows capability is false', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: false, jobs: false, workflows: false } }),
      }));

      expect(source).not.toContain('listWorkflows');
      expect(source).not.toContain('executeWorkflow');
    });
  });

  describe('conditional auth commands', () => {
    it('should not include auth commands when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain("'login'");
      expect(source).not.toContain("'logout'");
      expect(source).not.toContain("'sessions'");
      expect(source).not.toContain("'connect'");
    });

    it('should include auth commands when authRequired is true', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("'login'");
      expect(source).toContain("'logout'");
      expect(source).toContain("'sessions'");
      expect(source).toContain("'connect'");
    });

    it('should not require session-manager when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain("require('./session-manager')");
      expect(source).not.toContain("require('./credential-store')");
    });

    it('should require session-manager when authRequired is true', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("require('./session-manager')");
      expect(source).toContain("require('./credential-store')");
    });
  });

  describe('prompt commands', () => {
    it('should generate subcommand for each prompt', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          prompts: [
            {
              name: 'code_review',
              description: 'Review code',
              arguments: [
                { name: 'code', description: 'Code to review', required: true },
                { name: 'language', description: 'Programming language' },
              ],
            },
          ],
        }),
      }));

      expect(source).toContain('"code-review"');
      // Per-prompt subcommand keeps the original description but appends a
      // deprecation alias hint pointing to `prompt get <name>`.
      expect(source).toContain('Review code');
      expect(source).toContain('"--code <value>"');
      expect(source).toContain('"--language <value>"');
    });

    it('should include prompt list command', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('listPrompts');
    });

    it('should include `prompt get <name>` symmetric subcommand', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          prompts: [
            {
              name: 'code_review',
              description: 'Review code',
              arguments: [
                { name: 'code', description: 'Code to review', required: true },
              ],
            },
          ],
        }),
      }));
      expect(source).toContain("promptCmd\n  .command('get <name>')");
      expect(source).toContain('Render a prompt by name');
      // Per-prompt argument spec is embedded so the get-handler can validate
      // required flags and remap kebab→original name.
      expect(source).toContain('"name":"code"');
      expect(source).toContain('"required":true');
    });

    it('should reserve `get`, `list`, `read` so user prompts cannot shadow them', () => {
      // Direct check on the exported reserved set
      const { RESERVED_COMMANDS } = require('../cli-runtime/generate-cli-entry');
      expect(RESERVED_COMMANDS.has('get')).toBe(true);
      expect(RESERVED_COMMANDS.has('list')).toBe(true);
      expect(RESERVED_COMMANDS.has('read')).toBe(true);
    });
  });

  describe('session commands', () => {
    it('should include session management commands when authRequired', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("'sessions'");
      expect(source).toContain("'switch <name>'");
      expect(source).toContain("'delete <name>'");
      expect(source).toContain('switchSession');
      expect(source).toContain('listSessions');
    });

    it('should include connect command when authRequired', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("'connect'");
      expect(source).toContain("'--token <token>'");
      expect(source).toContain("'--session <name>'");
    });

    it('should not include session commands when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain("'sessions'");
      expect(source).not.toContain("'connect'");
    });
  });

  describe('serve command', () => {
    it('should include serve command for starting HTTP server', () => {
      const source = generateCliEntry(makeOptions({
        serverBundleFilename: 'my-app.bundle.js',
      }));
      expect(source).toContain("'serve'");
      expect(source).toContain('my-app.bundle.js');
    });

    it('should use dynamic path.join require in normal mode', () => {
      const source = generateCliEntry(makeOptions({
        serverBundleFilename: 'my-app.bundle.js',
        selfContained: false,
      }));
      expect(source).toContain('require(path.join(SCRIPT_DIR');
    });

    it('should use static relative require in selfContained/SEA mode', () => {
      const source = generateCliEntry(makeOptions({
        serverBundleFilename: 'my-app.bundle.js',
        selfContained: true,
      }));
      // Serve command should use a static require that esbuild can resolve
      expect(source).toContain("require('../my-app.bundle.js')");
    });
  });

  describe('daemon commands', () => {
    it('should include daemon start/stop/status/logs', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'daemon'");
      expect(source).toContain("'start'");
      expect(source).toContain("'stop'");
      expect(source).toContain("'status'");
      expect(source).toContain("'logs'");
      expect(source).toContain('SIGTERM');
      expect(source).toContain('.pid');
    });

    it('creates the sockets directory owner-only (0700)', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 })');
      expect(source).toContain('fs.chmodSync(socketDir, 0o700)');
    });

    it('takes group and other write away from FRONTMCP_HOME, which could otherwise replace the sockets directory', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('if (homeMode & 0o022) fs.chmodSync(FRONTMCP_HOME, homeMode & ~0o022)');
    });

    it('refuses a symlinked sockets directory before setting its mode', () => {
      const source = generateCliEntry(makeOptions());
      const symlinkCheck = source.indexOf('fs.lstatSync(socketDir).isSymbolicLink()');
      expect(symlinkCheck).toBeGreaterThan(-1);
      expect(source.indexOf('fs.chmodSync(socketDir, 0o700)')).toBeGreaterThan(symlinkCheck);
    });

    it('removes a leftover socket only once no daemon is running', () => {
      const source = generateCliEntry(makeOptions());
      const runningCheck = source.indexOf("console.log('Daemon already running");
      const unlink = source.indexOf('fs.unlinkSync(socketPath)');
      expect(runningCheck).toBeGreaterThan(-1);
      expect(unlink).toBeGreaterThan(runningCheck);
    });

    it('should write the name and entry that frontmcp list and status read (#768)', () => {
      const source = generateCliEntry(makeOptions({ appName: 'my-server', selfContained: false }));
      expect(source).toContain('name: "my-server"');
      expect(source).toContain('entry: serverBundlePath');
      expect(source).toContain('restartCount: 0');
      expect(source).toContain(`cliVersion: ${JSON.stringify(makeOptions().appVersion)}`);
      expect(generateCliEntry(makeOptions({ selfContained: true }))).toContain('entry: process.execPath');
    });

    it('should spawn node with inline script in normal mode', () => {
      const source = generateCliEntry(makeOptions({
        selfContained: false,
      }));
      expect(source).toContain("spawn('node'");
      expect(source).toContain('runUnixSocket');
    });

    it.each([true, false])('lets a daemon that failed to start end by itself (selfContained: %s)', (selfContained) => {
      const failures = generateCliEntry(makeOptions({ selfContained }))
        .split('\n')
        .filter((line) => line.includes('Daemon failed:'));
      expect(failures).toHaveLength(2);
      for (const line of failures) {
        expect(line).toContain('process.exitCode = 1; setTimeout(function() { process.exit(1); }, 2000).unref();');
      }
    });

    it('should spawn process.execPath with daemon mode env in selfContained/SEA mode', () => {
      const source = generateCliEntry(makeOptions({
        appName: 'my-server',
        selfContained: true,
      }));
      // SEA mode: spawn self (process.execPath) instead of node -e
      expect(source).toContain('process.execPath');
      expect(source).toContain('__FRONTMCP_DAEMON_MODE');
      expect(source).toContain('FRONTMCP_DAEMON_SOCKET');
    });

    it('should include daemon mode handler in header for selfContained mode', () => {
      const source = generateCliEntry(makeOptions({
        serverBundleFilename: 'my-app.bundle.js',
        selfContained: true,
      }));
      // Daemon mode guard should appear before commander setup
      expect(source).toContain("process.env.__FRONTMCP_DAEMON_MODE === '1'");
      expect(source).toContain('runUnixSocket');
      expect(source).toContain("require('../my-app.bundle.js')");
      expect(source).toContain("require('@frontmcp/sdk')");
      expect(source).toContain("require('reflect-metadata')");
      const daemonIdx = source.indexOf('__FRONTMCP_DAEMON_MODE');
      const commanderIdx = source.indexOf("require('commander')");
      expect(daemonIdx).toBeLessThan(commanderIdx);
    });

    it('should not include daemon mode handler in header for non-selfContained mode', () => {
      const source = generateCliEntry(makeOptions({
        selfContained: false,
      }));
      expect(source).not.toContain('__FRONTMCP_DAEMON_MODE');
    });
  });

  describe('doctor command', () => {
    it('should include doctor command', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'doctor'");
      expect(source).toContain("'--fix'");
    });

    it('should include native dep checks when configured', () => {
      const source = generateCliEntry(makeOptions({
        nativeDeps: {
          brew: ['redis'],
          npm: ['sharp'],
        },
      }));

      expect(source).toContain('"redis"');
      expect(source).toContain("'brew'");
      expect(source).toContain('"sharp"');
      expect(source).toContain("'npm'");
    });

    it.each(['redis', 'postgresql@16', 'libssl-dev:amd64', 'libfoo=1.2-3~deb12u1', 'homebrew/cask/foo', '@img/sharp@^0.33.0'])(
      'accepts the native dependency name %s',
      (name) => {
        expect(isNativeDepName(name)).toBe(true);
      },
    );

    it.each(['', 'two words', '--global', "it's", 'name"x', 'a\nb', 42])('refuses the native dependency name %p', (name) => {
      expect(isNativeDepName(name)).toBe(false);
    });

    it('checks and installs each usable native dependency, and leaves the others out', () => {
      const source = generateCliEntry(makeOptions({
        nativeDeps: {
          brew: ['redis', 'two words'],
          apt: ['libssl-dev:amd64', "it's"],
          npm: ['@img/sharp@^0.33.0', '--global'],
        },
      }));

      expect(source).toContain('check: "brew list redis"');
      expect(source).toContain('install: "brew install redis"');
      expect(source).toContain('check: "dpkg -l libssl-dev:amd64"');
      expect(source).toContain('check: "npm ls @img/sharp@^0.33.0"');
      expect(source).toContain('install: "npm install @img/sharp@^0.33.0"');
      expect(source).not.toContain('two words');
      expect(source).not.toContain("it's");
      expect(source).not.toContain('--global');
    });
  });

  describe('install/uninstall commands', () => {
    it('should include install command', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'install'");
      expect(source).toContain('.frontmcp');
    });

    it('should include uninstall command', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'uninstall'");
      expect(source).toContain('rmSync');
    });
  });

  it('should set output default from config', () => {
    const sourceText = generateCliEntry(makeOptions({ outputDefault: 'text' }));
    expect(sourceText).toContain("'text'");

    const sourceJson = generateCliEntry(makeOptions({ outputDefault: 'json' }));
    expect(sourceJson).toContain("'json'");
  });

  it('should reference server bundle filename', () => {
    const source = generateCliEntry(makeOptions({
      serverBundleFilename: 'custom-server.bundle.js',
    }));
    expect(source).toContain('custom-server.bundle.js');
  });

  it('should define FRONTMCP_HOME variable', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('FRONTMCP_HOME');
    expect(source).toContain('.frontmcp');
  });

  it('should use relative require path in selfContained mode', () => {
    const source = generateCliEntry(makeOptions({ selfContained: true }));
    expect(source).toContain("'../test-app.bundle.js'");
    expect(source).toContain('Self-contained');
  });

  it('should use path.join for server bundle in non-selfContained mode', () => {
    const source = generateCliEntry(makeOptions({ selfContained: false }));
    expect(source).toContain('path.join(SCRIPT_DIR');
  });

  describe('install/uninstall commands', () => {
    it('should include --prefix and --bin-dir options in install command', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("'--prefix <path>'");
      expect(source).toContain("'--bin-dir <path>'");
    });

    it('should include --prefix and --bin-dir options in uninstall command', () => {
      const source = generateCliEntry(makeOptions());
      // Both install and uninstall have these options
      const installIdx = source.indexOf("'install'");
      const uninstallIdx = source.indexOf("'uninstall'");
      expect(installIdx).toBeGreaterThan(-1);
      expect(uninstallIdx).toBeGreaterThan(-1);
      const uninstallSection = source.slice(uninstallIdx);
      expect(uninstallSection).toContain("'--prefix <path>'");
      expect(uninstallSection).toContain("'--bin-dir <path>'");
    });
  });

  describe('job arg mapping with object types', () => {
    it('should use JSON.parse for object-typed job input properties', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          capabilities: { skills: false, jobs: true, workflows: false },
          jobs: [
            {
              name: 'process-data',
              description: 'Process data',
              inputSchema: {
                type: 'object',
                properties: {
                  config: { type: 'object', description: 'Configuration' },
                },
              },
            },
          ],
        }),
      }));

      expect(source).toContain('JSON.parse');
      expect(source).toContain('Invalid JSON for --config');
    });

    it('should handle nullable object type in job input', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          capabilities: { skills: false, jobs: true, workflows: false },
          jobs: [
            {
              name: 'nullable-job',
              description: 'Job with nullable object',
              inputSchema: {
                type: 'object',
                properties: {
                  data: { type: ['object', 'null'], description: 'Optional data' },
                },
              },
            },
          ],
        }),
      }));

      expect(source).toContain('JSON.parse');
    });

    it('should generate typed run subcommands for jobs with inputSchema', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          capabilities: { skills: false, jobs: true, workflows: false },
          jobs: [
            {
              name: 'send-email',
              description: 'Send email',
              inputSchema: {
                type: 'object',
                properties: {
                  to: { type: 'string', description: 'Recipient' },
                  subject: { type: 'string', description: 'Subject line' },
                },
                required: ['to'],
              },
            },
          ],
        }),
      }));

      expect(source).toContain('"send-email"');
      expect(source).toContain('"--to <value>"');
      expect(source).toContain('"--subject <value>"');
      expect(source).toContain('executeJob("send-email"');
    });
  });

  describe('skills list command', () => {
    it('should generate skills list subcommand with listSkills and next-action hints', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: true, jobs: false, workflows: false } }),
      }));

      expect(source).toContain("'list'");
      expect(source).toContain('listSkills');
      expect(source).toContain('(frontmatter.name || s.uri)');
      expect(source).toContain('skills search <query>');
      expect(source).toContain('skills read <name>');
    });
  });

  describe('skills read command', () => {
    it('should generate skills read subcommand with loadSkills', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({ capabilities: { skills: true, jobs: false, workflows: false } }),
      }));

      expect(source).toContain("'read <name>'");
      expect(source).toContain('loadSkills');
      expect(source).toContain('skills load');
    });
  });
});

describe('resolveToolCommandName', () => {
  it('should return original name when not reserved', () => {
    const result = resolveToolCommandName('search_users');
    expect(result.cmdName).toBe('search-users');
    expect(result.wasRenamed).toBe(false);
  });

  it('should append -tool for reserved names', () => {
    const result = resolveToolCommandName('resource');
    expect(result.cmdName).toBe('resource-tool');
    expect(result.wasRenamed).toBe(true);
  });

  it('should handle all reserved commands', () => {
    const reserved = [
      'resource', 'template', 'prompt', 'subscribe',
      'login', 'logout', 'connect', 'serve', 'daemon',
      'doctor', 'install', 'uninstall', 'sessions', 'help', 'version',
      'skills', 'job', 'workflow',
    ];
    reserved.forEach(name => {
      const result = resolveToolCommandName(name);
      expect(result.cmdName).toBe(`${name}-tool`);
      expect(result.wasRenamed).toBe(true);
    });
  });

  it('should convert camelCase to kebab-case', () => {
    const result = resolveToolCommandName('getUser');
    expect(result.cmdName).toBe('get-user');
    expect(result.wasRenamed).toBe(false);
  });

  it('should convert underscores to hyphens', () => {
    const result = resolveToolCommandName('get_user');
    expect(result.cmdName).toBe('get-user');
    expect(result.wasRenamed).toBe(false);
  });
});

describe('extractTemplateParams', () => {
  it('should extract single param', () => {
    expect(extractTemplateParams('users://{userId}/profile')).toEqual(['userId']);
  });

  it('should extract multiple params', () => {
    expect(extractTemplateParams('repos://{owner}/{repo}/issues')).toEqual(['owner', 'repo']);
  });

  it('should return empty array for no params', () => {
    expect(extractTemplateParams('static://resource')).toEqual([]);
  });

  it('should handle params with various characters', () => {
    expect(extractTemplateParams('data://{my-param}/{another_param}')).toEqual(['my-param', 'another_param']);
  });

  it('should strip the RFC 6570 reserved-expansion operator from the name', () => {
    expect(extractTemplateParams('skill://{+skillPath}/{+filePath}')).toEqual(['skillPath', 'filePath']);
  });
});

describe('daemon config extraction', () => {
  it('should use Reflect.getMetadata for class config resolution in daemon script', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('Reflect.getMetadata("__frontmcp:config"');
  });

  it('should require reflect-metadata in daemon script', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('require("reflect-metadata")');
  });

  it('should fall back to raw module if not a function', () => {
    const source = generateCliEntry(makeOptions());
    // The daemon script checks typeof raw === "function" before using Reflect
    expect(source).toContain('typeof raw === "function"');
  });
});

describe('doctor --fix app directory', () => {
  it('should create app directory when --fix is used', () => {
    const source = generateCliEntry(makeOptions({
      nativeDeps: {},
    }));
    expect(source).toContain('fs.mkdirSync(appDir, { recursive: true })');
    expect(source).toContain('[fixed] Created');
  });

  it('should only create directory when opts.fix is true', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('if (opts.fix)');
    expect(source).toContain('App directory not found');
  });
});

describe('subscribe commands', () => {
  it('should include setInterval for event loop keep-alive', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('setInterval(function() {}, 2147483647)');
  });

  it('should define getSubscribeClient function', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('async function getSubscribeClient()');
  });

  it('should use getSubscribeClient instead of getClient for subscribe commands', () => {
    const source = generateCliEntry(makeOptions());
    // Subscribe resource and notification should use getSubscribeClient
    expect(source).toContain('await getSubscribeClient()');
  });

  it('should detect daemon mode via _isDaemon flag', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('client._isDaemon');
  });

  it('should reconnect via in-process when daemon is detected, with the same credentials', () => {
    const source = generateCliEntry(makeOptions({ authRequired: true }));
    const subscribeClient = source.slice(source.indexOf('async function getSubscribeClient()'));
    expect(subscribeClient).toContain('_client = await connectInProcess(await connectOptions());');
  });
});

describe('RESERVED_COMMANDS', () => {
  it('should contain all expected reserved names', () => {
    expect(RESERVED_COMMANDS.has('resource')).toBe(true);
    expect(RESERVED_COMMANDS.has('template')).toBe(true);
    expect(RESERVED_COMMANDS.has('login')).toBe(true);
    expect(RESERVED_COMMANDS.has('logout')).toBe(true);
    expect(RESERVED_COMMANDS.has('subscribe')).toBe(true);
    expect(RESERVED_COMMANDS.has('help')).toBe(true);
    expect(RESERVED_COMMANDS.has('version')).toBe(true);
    expect(RESERVED_COMMANDS.has('skills')).toBe(true);
    expect(RESERVED_COMMANDS.has('job')).toBe(true);
    expect(RESERVED_COMMANDS.has('workflow')).toBe(true);
  });

  it('should not contain non-reserved names', () => {
    expect(RESERVED_COMMANDS.has('search')).toBe(false);
    expect(RESERVED_COMMANDS.has('query')).toBe(false);
  });
});

describe('generateCliEntry — install -p claude|codex (issue #411)', () => {
  it('extends the generated install command with the new -p flags', () => {
    const source = generateCliEntry(makeOptions());
    // The new flags on the install command.
    expect(source).toMatch(/-p, --provider <provider>/);
    expect(source).toMatch(/--scope <scope>/);
    expect(source).toMatch(/--no-skills/);
    expect(source).toMatch(/--no-commands/);
    expect(source).toMatch(/--only-mcp/);
    expect(source).toMatch(/--command <cmd>/);
    expect(source).toMatch(/--env <name>/);
    expect(source).toMatch(/--dir <dir>/);
    expect(source).toMatch(/--dry-run/);
    expect(source).toMatch(/--status/);
  });

  it('requires the plugin-emitter and bin-meta.json at install time', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain("require('./plugin-emitter')");
    expect(source).toContain("'bin-meta.json'");
  });

  it('dispatches to emitClaudePlugin / emitCodexEntry per provider', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('emitClaudePlugin');
    expect(source).toContain('emitCodexEntry');
    // Branch labels for unknown providers
    expect(source).toMatch(/Unknown provider/);
  });

  it('forwards --env names to Codex as env_vars instead of literal ${NAME} values', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('envVars: Array.isArray(opts.env) ? opts.env : []');
    expect(source).not.toContain("'${' + envList[ei] + '}'");
  });

  it('records the frontmcp version from bin-meta.json as installedBy, not the bin package version', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain("var cliVersion = meta.frontmcpVersion || '0.0.0';");
    expect(source).not.toContain("pathMod.join(__dirname, '..', '..', 'package.json')");
  });

  it('resolves the MCP server command from how the bin was started, or from --command', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('emitter.applyCommandOverride(opts.command, meta.mcpDefault.args)');
    expect(source).toContain('emitter.resolveSelfInvocation({');
    expect(source).toContain('invokedPath: process.argv[1]');
    expect(source).toContain('scriptPath: __filename,');
    expect(source).toContain('mcpCommand: invocation.command,');
    expect(source).toContain('command: invocation.command,');
    expect(source).not.toContain('meta.mcpDefault.command');
  });

  it('passes no script path for a single executable, which re-runs itself', () => {
    const source = generateCliEntry(makeOptions({ selfContained: true }));
    expect(source).toContain('scriptPath: undefined,');
  });

  it('names the Codex table it writes and removes', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain("'✓ Updated ' + codexConfig + ' with [mcp_servers.' + meta.name + ']'");
    expect(source).toContain("'✓ Removed [mcp_servers.' + meta.name + '] from ' + codexConfig");
    expect(source).not.toContain('[[mcp_servers]]');
  });

  it('emits --status output that branches on installed/outdated/not installed', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain("'installed'");
    expect(source).toContain("'outdated'");
    expect(source).toContain('not installed');
  });

  it('preserves the legacy ~/.frontmcp install body when -p is absent', () => {
    const source = generateCliEntry(makeOptions());
    // Sanity: the original "Installing <name>..." path is still present.
    expect(source).toContain("'Installing ");
    expect(source).toContain("'apps'");
  });
});

describe('generateCliEntry — uninstall -p claude|codex (issue #411 follow-up)', () => {
  it('extends the generated uninstall command with the same plugin flag set as install', () => {
    const source = generateCliEntry(makeOptions());
    // Locate the uninstall command block (everything from its `program.command('uninstall')`
    // up to the next top-level `program` statement) so we don't conflate flags
    // with the install command above.
    const uninstallIdx = source.indexOf("program\n  .command('uninstall')");
    expect(uninstallIdx).toBeGreaterThan(-1);
    const restAfter = source.slice(uninstallIdx);
    const nextProgramIdx = restAfter.indexOf('\nprogram', 1);
    const uninstallSection = nextProgramIdx === -1 ? restAfter : restAfter.slice(0, nextProgramIdx);

    expect(uninstallSection).toMatch(/-p, --provider <provider>/);
    expect(uninstallSection).toMatch(/--scope <scope>/);
    expect(uninstallSection).toMatch(/--dir <dir>/);
  });

  it('dispatches to removeClaudePlugin / removeCodexEntry per provider', () => {
    const source = generateCliEntry(makeOptions());
    expect(source).toContain('removeClaudePlugin');
    expect(source).toContain('removeCodexEntry');
  });

  it('reads bin-meta.json and rejects unknown providers at runtime', () => {
    const source = generateCliEntry(makeOptions());
    // Both branches must read the sidecar metadata file.
    const uninstallIdx = source.indexOf("program\n  .command('uninstall')");
    const uninstallSection = source.slice(uninstallIdx);
    expect(uninstallSection).toContain("'bin-meta.json'");
    expect(uninstallSection).toMatch(/Could not read bin-meta\.json/);
    expect(uninstallSection).toMatch(/Unknown provider/);
  });

  it('preserves the legacy ~/.frontmcp uninstall body when -p is absent', () => {
    const source = generateCliEntry(makeOptions());
    // Sanity: the legacy uninstall still removes the app dir + symlink.
    expect(source).toContain("'Uninstalled ");
    expect(source).toContain("FRONTMCP_HOME");
  });
});
