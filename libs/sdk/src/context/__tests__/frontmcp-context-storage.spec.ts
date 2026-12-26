/**
 * Unit tests for FrontMcpContextStorage
 */

import 'reflect-metadata';

import { ServerRequestTokens } from '../../common/tokens';
import { RequestContextNotAvailableError } from '../../errors/mcp.error';
import { onConnection } from '../../notification/request-connection';
import { FrontMcpContext } from '../frontmcp-context';
import { FrontMcpContextStorage, runningRequestOn } from '../frontmcp-context-storage';

describe('FrontMcpContextStorage', () => {
  let storage: FrontMcpContextStorage;

  beforeEach(() => {
    storage = new FrontMcpContextStorage();
  });

  describe('configure', () => {
    it("applies the server's defaults to every context it creates, under each context's own config", () => {
      storage.configure({ forwardCallerTokenTo: ['https://api.example.com'], requestTimeout: 1000 });

      storage.run({ sessionId: 'configured', scopeId: 'scope', config: { requestTimeout: 2000 } }, () => {
        const config = storage.getStoreOrThrow().config;
        expect(config.forwardCallerTokenTo).toEqual(['https://api.example.com']);
        expect(config.requestTimeout).toBe(2000);
      });
    });
  });

  it('names the running call to its own connection alone, also when its requests go by another one', () => {
    const [own, first] = [{}, {}] as Array<Parameters<typeof runningRequestOn>[0]>;
    const transport = onConnection({ server: own, isAnswering: (id: unknown) => id === 7 }, first);
    const callOf = (jsonRpcRequestId: number) =>
      storage.run({ sessionId: 'two-transports', scopeId: 'scope' }, () => {
        const sendElicitRequest = jest.fn();
        storage.getStoreOrThrow().setTransport({ type: 'test', sendElicitRequest, jsonRpcRequestId, transport });
        return [runningRequestOn(own), runningRequestOn(first)];
      });

    expect([callOf(7), callOf(8), runningRequestOn(own)]).toEqual([[7, undefined], [undefined, undefined], undefined]);
  });

  describe('runForHttpRequest', () => {
    it("uses the request's mcp-session-id, trace context and metadata", () => {
      storage.runForHttpRequest(
        {
          headers: {
            'mcp-session-id': 'session-from-header',
            'user-agent': 'spec-agent/1.0',
            traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
          },
        },
        'scope',
        () => {
          const ctx = storage.getStoreOrThrow();
          expect(ctx.sessionId).toBe('session-from-header');
          expect(ctx.metadata.userAgent).toBe('spec-agent/1.0');
          expect(ctx.traceContext.traceId).toBe('0af7651916cd43dd8448eb211c80319c');
        },
      );
    });

    it('gives a request without an mcp-session-id its own anonymous session id', () => {
      const sessionIds = [1, 2].map(() =>
        storage.runForHttpRequest({ headers: {} }, 'scope', () => storage.getStoreOrThrow().sessionId),
      );

      expect(sessionIds[0]).toMatch(/^anon:/);
      expect(sessionIds[0]).not.toBe(sessionIds[1]);
    });

    it('holds the request as unverified until its caller is admitted, which records the auth info', () => {
      const request = { headers: { authorization: 'Bearer t' } };

      storage.runForHttpRequest(request, 'scope', () => {
        const ctx = storage.getStoreOrThrow();
        expect(ctx.unverifiedRequest).toBe(request);
        ctx.recordAuthorization({ token: 't', clientId: 'alice' });
        expect(ctx.unverifiedRequest).toBeUndefined();
        expect(ctx.authInfo).toMatchObject({ token: 't', clientId: 'alice' });
      });
    });

    it('treats a request the stdio transport hands over as the local process, not an unverified caller', () => {
      const request = { headers: {}, [ServerRequestTokens.stdio]: { principal: 'stdio:1' } };

      storage.runForHttpRequest(request, 'scope', () => {
        expect(storage.getStoreOrThrow().unverifiedRequest).toBeUndefined();
      });
    });

    it("records the server's base URL from the request's scheme and Host, ignoring forwarded headers by default", () => {
      const serverUrl = storage.runForHttpRequest(
        { headers: { host: 'mcp.example.com', 'x-forwarded-host': 'attacker.example' }, protocol: 'https' },
        'scope',
        () => storage.getStoreOrThrow().metadata.serverUrl,
      );

      expect(serverUrl).toBe('https://mcp.example.com');
    });

    it('records no base URL for a request without a Host', () => {
      expect(
        storage.runForHttpRequest({ headers: {} }, 'scope', () => storage.getStoreOrThrow().metadata.serverUrl),
      ).toBeUndefined();
    });
  });

  describe('run', () => {
    it('should run callback with context available', () => {
      const result = storage.run({ sessionId: 'test-session', scopeId: 'test-scope' }, () => {
        const ctx = storage.getStore();
        expect(ctx).toBeDefined();
        expect(ctx?.sessionId).toBe('test-session');
        return 'success';
      });

      expect(result).toBe('success');
    });

    it('should support async callbacks', async () => {
      const result = await storage.run({ sessionId: 'test-session', scopeId: 'test-scope' }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const ctx = storage.getStore();
        return ctx?.sessionId;
      });

      expect(result).toBe('test-session');
    });

    it('should pass all args to FrontMcpContext constructor', () => {
      storage.run(
        {
          sessionId: 'my-session',
          scopeId: 'my-scope',
          requestId: 'custom-request-id',
          timestamp: 1234567890,
          authInfo: { token: 'test-token' },
          config: { requestTimeout: 5000 },
        },
        () => {
          const ctx = storage.getStore()!;

          expect(ctx.sessionId).toBe('my-session');
          expect(ctx.scopeId).toBe('my-scope');
          expect(ctx.requestId).toBe('custom-request-id');
          expect(ctx.timestamp).toBe(1234567890);
          expect(ctx.authInfo.token).toBe('test-token');
          expect(ctx.config.requestTimeout).toBe(5000);
        },
      );
    });

    it('should isolate context between parallel runs', async () => {
      const results = await Promise.all([
        storage.run({ sessionId: 'session-1', scopeId: 'scope' }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return storage.getStore()?.sessionId;
        }),
        storage.run({ sessionId: 'session-2', scopeId: 'scope' }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return storage.getStore()?.sessionId;
        }),
      ]);

      expect(results).toEqual(['session-1', 'session-2']);
    });

    it('should support nested runs', () => {
      storage.run({ sessionId: 'outer', scopeId: 'scope' }, () => {
        expect(storage.getStore()?.sessionId).toBe('outer');

        storage.run({ sessionId: 'inner', scopeId: 'scope' }, () => {
          expect(storage.getStore()?.sessionId).toBe('inner');
        });

        // After inner run completes, outer context is restored
        expect(storage.getStore()?.sessionId).toBe('outer');
      });
    });
  });

  describe('runFromHeaders', () => {
    it('should extract trace context from traceparent header', () => {
      const headers = {
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      };

      storage.runFromHeaders(headers, { sessionId: 'test-session', scopeId: 'test-scope' }, () => {
        const ctx = storage.getStore()!;

        expect(ctx.traceContext.traceId).toBe('0af7651916cd43dd8448eb211c80319c');
        expect(ctx.traceContext.parentId).toBe('b7ad6b7169203331');
        expect(ctx.traceContext.traceFlags).toBe(1);
      });
    });

    it('should extract metadata from headers', () => {
      const headers = {
        'user-agent': 'TestClient/1.0',
        'content-type': 'application/json',
        accept: 'application/json',
        'x-forwarded-for': '192.168.1.100, 10.0.0.1',
        'x-frontmcp-tenant': 'tenant-123',
        'x-frontmcp-org': 'org-456',
      };

      // No trusted proxy is declared, so the forwarded header is ignored and the socket peer
      // supplies the client IP (GHSA-p3qf-fcwm-35x4).
      storage.runFromHeaders(
        headers,
        { sessionId: 'test-session', scopeId: 'test-scope', peerAddress: '203.0.113.9' },
        () => {
          const ctx = storage.getStore()!;

          expect(ctx.metadata.userAgent).toBe('TestClient/1.0');
          expect(ctx.metadata.contentType).toBe('application/json');
          expect(ctx.metadata.accept).toBe('application/json');
          expect(ctx.metadata.clientIp).toBe('203.0.113.9');
          expect(ctx.metadata.customHeaders['x-frontmcp-tenant']).toBe('tenant-123');
          expect(ctx.metadata.customHeaders['x-frontmcp-org']).toBe('org-456');
        },
      );
    });

    it('should generate trace context if not provided', () => {
      storage.runFromHeaders({}, { sessionId: 'test-session', scopeId: 'test-scope' }, () => {
        const ctx = storage.getStore()!;

        expect(ctx.traceContext).toBeDefined();
        expect(ctx.traceContext.traceId).toHaveLength(32);
        expect(ctx.traceContext.parentId).toHaveLength(16);
      });
    });

    it('should support x-frontmcp-trace-id fallback', () => {
      const headers = {
        'x-frontmcp-trace-id': 'abcd1234abcd1234abcd1234abcd1234',
      };

      storage.runFromHeaders(headers, { sessionId: 'test-session', scopeId: 'test-scope' }, () => {
        const ctx = storage.getStore()!;

        expect(ctx.traceContext.traceId).toBe('abcd1234abcd1234abcd1234abcd1234');
      });
    });
  });

  describe('runWithContext', () => {
    it('should run with an existing context', () => {
      const existingContext = new FrontMcpContext({
        sessionId: 'existing-session',
        scopeId: 'existing-scope',
        requestId: 'existing-request',
      });

      storage.runWithContext(existingContext, () => {
        const ctx = storage.getStore();

        expect(ctx).toBe(existingContext);
        expect(ctx?.sessionId).toBe('existing-session');
        expect(ctx?.requestId).toBe('existing-request');
      });
    });

    it('should preserve context state', () => {
      const existingContext = new FrontMcpContext({
        sessionId: 'existing-session',
        scopeId: 'existing-scope',
      });

      // Modify context before running
      existingContext.set('key', 'value');
      existingContext.updateAuthInfo({ token: 'preserved-token' });
      existingContext.mark('custom-mark');

      storage.runWithContext(existingContext, () => {
        const ctx = storage.getStore()!;

        expect(ctx.get('key')).toBe('value');
        expect(ctx.authInfo.token).toBe('preserved-token');
        expect(ctx.getMarks().has('custom-mark')).toBe(true);
      });
    });
  });

  describe('getStore', () => {
    it('should return undefined when not in context', () => {
      const ctx = storage.getStore();

      expect(ctx).toBeUndefined();
    });

    it('should return context when in context scope', () => {
      storage.run({ sessionId: 'test', scopeId: 'scope' }, () => {
        const ctx = storage.getStore();

        expect(ctx).toBeDefined();
        expect(ctx).toBeInstanceOf(FrontMcpContext);
      });
    });
  });

  describe('getStoreOrThrow', () => {
    it('should throw RequestContextNotAvailableError when not in context', () => {
      expect(() => storage.getStoreOrThrow()).toThrow(RequestContextNotAvailableError);
      expect(() => storage.getStoreOrThrow()).toThrow('FrontMcpContext not available');
    });

    it('should return context when in context scope', () => {
      storage.run({ sessionId: 'test', scopeId: 'scope' }, () => {
        const ctx = storage.getStoreOrThrow();

        expect(ctx).toBeDefined();
        expect(ctx).toBeInstanceOf(FrontMcpContext);
        expect(ctx.sessionId).toBe('test');
      });
    });
  });

  describe('hasContext', () => {
    it('should return false when not in context', () => {
      expect(storage.hasContext()).toBe(false);
    });

    it('should return true when in context scope', () => {
      storage.run({ sessionId: 'test', scopeId: 'scope' }, () => {
        expect(storage.hasContext()).toBe(true);
      });
    });
  });

  describe('updateAuthInfo', () => {
    it('should update authInfo on current context', () => {
      storage.run({ sessionId: 'test', scopeId: 'scope' }, () => {
        storage.updateAuthInfo({ token: 'new-token' }, () => {
          const ctx = storage.getStore()!;

          expect(ctx.authInfo.token).toBe('new-token');
        });
      });
    });

    it('should merge authInfo fields', () => {
      storage.run({ sessionId: 'test', scopeId: 'scope', authInfo: { clientId: 'initial-client' } }, () => {
        storage.updateAuthInfo({ token: 'new-token' }, () => {
          const ctx = storage.getStore()!;

          expect(ctx.authInfo.clientId).toBe('initial-client');
          expect(ctx.authInfo.token).toBe('new-token');
        });
      });
    });

    it('should throw when called outside context', () => {
      expect(() => storage.updateAuthInfo({ token: 'test' }, () => {})).toThrow(RequestContextNotAvailableError);
    });

    it('should return callback result', () => {
      const result = storage.run({ sessionId: 'test', scopeId: 'scope' }, () => {
        return storage.updateAuthInfo({ token: 'test' }, () => 'callback-result');
      });

      expect(result).toBe('callback-result');
    });

    it('should support async callbacks', async () => {
      const result = await storage.run({ sessionId: 'test', scopeId: 'scope' }, async () => {
        return storage.updateAuthInfo({ token: 'test' }, async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return 'async-result';
        });
      });

      expect(result).toBe('async-result');
    });
  });
});
