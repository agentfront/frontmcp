import { frontmcpConfigSchema } from '../frontmcp-config.schema';

describe('frontmcpConfigSchema', () => {
  describe('valid configs', () => {
    it('should accept minimal config', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node' }],
      });
      expect(result.success).toBe(true);
    });

    it('should accept full multi-target config', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        version: '1.0.0',
        entry: './src/main.ts',
        deployments: [
          {
            target: 'distributed',
            ha: { heartbeatIntervalMs: 5000 },
            server: {
              http: { port: 8080, cors: { origins: ['https://app.example.com'], credentials: true } },
              csp: { enabled: true, directives: { 'default-src': "'self'" } },
              cookies: { affinity: '__myapp_node', sameSite: 'Strict' },
              headers: { hsts: 'max-age=31536000', custom: { 'X-App': 'frontmcp' } },
            },
          },
          { target: 'cli', js: true, cli: { description: 'My CLI', outputDefault: 'text' } },
          { target: 'cloudflare', wrangler: { name: 'my-worker' } },
          { target: 'browser' },
          { target: 'vercel' },
          { target: 'lambda' },
          { target: 'sdk' },
        ],
        build: {
          esbuild: { external: ['better-sqlite3'], minify: true },
        },
      });
      expect(result.success).toBe(true);
    });

    it('should accept distributed target with HA config', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'ha-server',
        deployments: [
          {
            target: 'distributed',
            ha: {
              heartbeatIntervalMs: 5000,
              heartbeatTtlMs: 15000,
              takeoverGracePeriodMs: 3000,
              redisKeyPrefix: 'myapp:ha:',
            },
            server: { http: { port: 8080 }, cookies: { affinity: '__myapp' } },
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('should accept node target with server.http config', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'node-server',
        deployments: [{ target: 'node', server: { http: { port: 4000 } } }],
      });
      expect(result.success).toBe(true);
    });

    it('should accept cloudflare with server (cors/cookies but no port)', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'cf-server',
        deployments: [
          {
            target: 'cloudflare',
            server: {
              http: { cors: { origins: ['https://app.com'] } },
              cookies: { affinity: '__cf_node' },
              csp: { enabled: true, directives: { 'default-src': "'self'" } },
            },
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('should accept Durable Object sessions on cloudflare', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'cf-server',
        deployments: [
          { target: 'cloudflare', sessions: {} },
          {
            target: 'cloudflare',
            outDir: 'dist/desk',
            sessions: { binding: 'DESK_SESSIONS', className: 'DeskSession' },
          },
          {
            target: 'cloudflare',
            outDir: 'dist/auth',
            authStore: { binding: 'DESK_AUTH', className: 'DeskAuthStore' },
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('should accept $schema field', () => {
      const result = frontmcpConfigSchema.safeParse({
        $schema: './node_modules/@frontmcp/cli/frontmcp.schema.json',
        name: 'my-server',
        deployments: [{ target: 'node' }],
      });
      expect(result.success).toBe(true);
    });

    it('should accept per-target env vars', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [
          {
            target: 'distributed',
            env: { REDIS_HOST: 'redis.prod.internal', NODE_ENV: 'production' },
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('should accept minimal mcpb target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'mcpb' }],
      });
      expect(result.success).toBe(true);
    });

    it('should accept fully populated mcpb target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        version: '1.2.3',
        deployments: [
          {
            target: 'mcpb',
            displayName: 'My Server',
            longDescription: '# My Server\n\nA sample MCP bundle.',
            author: { name: 'Acme', email: 'hello@acme.dev', url: 'https://acme.dev' },
            license: 'Apache-2.0',
            homepage: 'https://acme.dev/my-server',
            repository: { type: 'git', url: 'https://github.com/acme/my-server' },
            documentation: 'https://docs.acme.dev',
            support: 'https://github.com/acme/my-server/issues',
            icon: 'assets/icon.png',
            keywords: ['mcp', 'demo'],
            privacyPolicies: ['https://acme.dev/privacy'],
            compatibility: {
              claude_desktop: '>=1.0.0',
              platforms: ['darwin', 'linux', 'win32'],
              runtimes: { node: '>=22.0.0' },
            },
            userConfig: {
              apiKey: {
                type: 'string',
                title: 'API Key',
                description: 'API token for the external service',
                required: true,
                sensitive: true,
              },
              maxItems: {
                type: 'number',
                title: 'Max Items',
                default: 50,
                min: 1,
                max: 1000,
              },
            },
            sea: { enabled: true, mergeFrom: './dist/ci-binaries' },
            deterministic: true,
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it.each([true, false])('refuses mcpb includeNodeModules: %p, removed in 2.0 (BC2-188)', (includeNodeModules) => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'mcpb', includeNodeModules }],
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.message)).toContainEqual(
        expect.stringContaining('includeNodeModules is removed (BC2-188)'),
      );
    });

    it('should accept mcpb target with string repository', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [
          {
            target: 'mcpb',
            repository: 'https://github.com/acme/my-server',
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('accepts an explicit env name on an mcpb userConfig entry', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [
          { target: 'mcpb', userConfig: { deskApiKey: { type: 'string', title: 'Key', env: 'HELPDESK_TOKEN' } } },
        ],
      });
      expect(result.error?.issues ?? []).toEqual([]);
    });

    it('accepts a setup questionnaire next to deployments', () => {
      const tokenSchema = { parse: (value: unknown) => value };
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'mcpb' }],
        setup: {
          steps: [
            { id: 'api-token', prompt: 'API token', env: 'API_TOKEN', sensitive: true, schema: tokenSchema },
            {
              id: 'region',
              prompt: 'Region',
              jsonSchema: { type: 'string', enum: ['eu', 'us'] },
              next: { eu: 'eu-host' },
            },
            { id: 'eu-host', prompt: 'EU host', showWhen: { region: 'eu' }, group: 'Network' },
          ],
        },
      });
      expect(result.error?.issues ?? []).toEqual([]);
      expect(result.data?.setup?.steps[0].schema).toBe(tokenSchema);
    });

    it('should accept CSP with array directives inside deployment', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'csp-server',
        deployments: [
          {
            target: 'node',
            server: {
              csp: {
                enabled: true,
                directives: {
                  'default-src': "'self'",
                  'script-src': ["'self'", 'https://cdn.example.com'],
                },
              },
            },
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('accepts the native sign-in options of cli.oauth', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [
          {
            target: 'cli',
            cli: {
              authRequired: true,
              oauth: {
                serverUrl: 'https://mcp.example.com',
                nativeSignIn: true,
                issuer: 'https://idp.example.com',
                resource: 'https://mcp.example.com/mcp',
              },
            },
          },
        ],
      });
      expect(result.success).toBe(true);
    });
  });

  describe('invalid configs', () => {
    it('rejects a setup step with an unknown key', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node' }],
        setup: { steps: [{ id: 'a', prompt: 'A', question: 'typo' }] },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an env name that is not an environment variable name', () => {
      const setupResult = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node' }],
        setup: { steps: [{ id: 'a', prompt: 'A', env: 'API-TOKEN' }] },
      });
      const userConfigResult = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'mcpb', userConfig: { key: { type: 'string', title: 'Key', env: '1KEY' } } }],
      });
      expect(setupResult.error?.issues[0]?.message).toMatch(/environment variable name/);
      expect(userConfigResult.error?.issues[0]?.message).toMatch(/environment variable name/);
    });

    it('should reject missing name', () => {
      const result = frontmcpConfigSchema.safeParse({
        deployments: [{ target: 'node' }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject invalid name', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'invalid name with spaces',
        deployments: [{ target: 'node' }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject empty deployments', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [],
      });
      expect(result.success).toBe(false);
    });

    it('should reject unknown deployment target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'docker' }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject invalid port inside deployment', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node', server: { http: { port: 99999 } } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject ha on non-distributed target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node', ha: { heartbeatIntervalMs: 5000 } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject sessions on a non-cloudflare target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node', sessions: {} }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject an authStore binding that is not an identifier', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'cloudflare', authStore: { binding: 'desk auth' } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject a sessions class name the entry cannot export', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'cloudflare', sessions: { className: 'Desk-Session' } }],
      });
      expect(result.success).toBe(false);
    });

    it.each(['worker', 'class', 'default', 'createDecoratedWorker', 'optionalPeer0'])(
      'should reject the store class name %s, which the generated entry cannot export',
      (className) => {
        const result = frontmcpConfigSchema.safeParse({
          name: 'my-server',
          deployments: [{ target: 'cloudflare', storage: { durableObject: { className } } }],
        });
        expect(result.success).toBe(false);
      },
    );

    it('should accept the default store class name and other identifiers', () => {
      for (const className of ['FrontMcpStore', 'Workers', '$Store']) {
        const result = frontmcpConfigSchema.safeParse({
          name: 'my-server',
          deployments: [{ target: 'cloudflare', storage: { durableObject: { className } } }],
        });
        expect(result.success).toBe(true);
      }
    });

    it('should reject wrangler on non-cloudflare target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node', wrangler: { name: 'test' } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject cli config on non-cli target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node', cli: { description: 'test' } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject invalid sameSite value inside deployment', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'node', server: { cookies: { sameSite: 'Invalid' as 'Strict' } } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject server on browser target', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'browser', server: { http: { port: 3000 } } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject mcpb userConfig entry with unknown type', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [
          {
            target: 'mcpb',
            userConfig: {
              // biome-ignore lint/suspicious/noExplicitAny: intentional invalid type
              foo: { type: 'bogus' as any, title: 'Foo' },
            },
          },
        ],
      });
      expect(result.success).toBe(false);
    });

    it('should reject mcpb with invalid email in author', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [{ target: 'mcpb', author: { name: 'Acme', email: 'not-an-email' } }],
      });
      expect(result.success).toBe(false);
    });

    it('should reject mcpb with invalid platforms', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'my-server',
        deployments: [
          {
            target: 'mcpb',
            // biome-ignore lint/suspicious/noExplicitAny: intentional invalid platform
            compatibility: { platforms: ['bsd' as any] },
          },
        ],
      });
      expect(result.success).toBe(false);
    });
  });

  describe('registry (frontmcp registry publish defaults)', () => {
    it('accepts the url, npm package and registry URL', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'weather',
        deployments: [{ target: 'node' }],
        registry: {
          url: 'https://mcp.example.com/mcp',
          packages: ['npm'],
          registryUrl: 'https://staging.registry.modelcontextprotocol.io',
        },
      });
      expect(result.success).toBe(true);
    });

    it('rejects unknown keys and package types', () => {
      const unknownKey = frontmcpConfigSchema.safeParse({
        name: 'weather',
        deployments: [{ target: 'node' }],
        registry: { name: 'com.example/weather' },
      });
      const unknownPackage = frontmcpConfigSchema.safeParse({
        name: 'weather',
        deployments: [{ target: 'node' }],
        registry: { packages: ['pypi'] },
      });
      expect(unknownKey.success).toBe(false);
      expect(unknownPackage.success).toBe(false);
    });
  });

  describe('clients (issue #400 — Verdaccio E2E regression)', () => {
    // The scaffold emits `clients: { 'claude-code': {…} }` and nothing
    // else. A `z.record(z.enum([...]), …)` (the pre-fix shape) requires
    // every enum value, so the scaffold-generated config failed parsing
    // inside the Verdaccio docker E2E with "expected object, received
    // undefined" for claude-desktop / cursor / windsurf / vscode.
    // `partialRecord` keeps the enum-keyed type signature but lets users
    // opt into clients individually.
    it('accepts a config with only one client entry (the scaffold default)', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'test-npm-docker',
        deployments: [{ target: 'node' }],
        clients: {
          'claude-code': {
            name: 'test-npm-docker',
            transport: 'http',
            url: 'http://127.0.0.1:3000/mcp',
          },
        },
      });
      expect(result.success).toBe(true);
    });

    it('accepts a config with several but not all client entries', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'demo',
        deployments: [{ target: 'node' }],
        clients: {
          'claude-code': { transport: 'stdio' },
          cursor: { transport: 'stdio' },
        },
      });
      expect(result.success).toBe(true);
    });

    it('still rejects an unknown client key (enum constraint preserved)', () => {
      const result = frontmcpConfigSchema.safeParse({
        name: 'demo',
        deployments: [{ target: 'node' }],
        // biome-ignore lint/suspicious/noExplicitAny: intentional invalid key
        clients: { 'not-a-real-client': { transport: 'stdio' } } as any,
      });
      expect(result.success).toBe(false);
    });
  });
});
