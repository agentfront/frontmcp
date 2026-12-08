// common/types/options/__tests__/http.options.spec.ts

import { httpOptionsSchema } from '../http';

describe('httpOptionsSchema', () => {
  describe('default values', () => {
    it('should apply default port of 3000 when PORT env var is not set', () => {
      const originalPort = process.env['PORT'];
      delete process.env['PORT'];
      try {
        const result = httpOptionsSchema.parse({});
        expect(result.port).toBe(3000);
      } finally {
        if (originalPort !== undefined) {
          process.env['PORT'] = originalPort;
        }
      }
    });

    it('reads PORT when the options are parsed, not when the module loads (#681), ahead of port (BC2-022)', () => {
      const originalPort = process.env['PORT'];
      process.env['PORT'] = '4123';
      try {
        expect(httpOptionsSchema.parse({}).port).toBe(4123);
        expect(httpOptionsSchema.parse({ port: 5000 }).port).toBe(4123);
        delete process.env['PORT'];
        expect(httpOptionsSchema.parse({ port: 5000 }).port).toBe(5000);
      } finally {
        if (originalPort === undefined) delete process.env['PORT'];
        else process.env['PORT'] = originalPort;
      }
    });

    it.each(['65536', '0', '-1', '3000.5', 'abc'])('skips PORT=%s, which no socket can listen on', (envPort) => {
      const originalPort = process.env['PORT'];
      process.env['PORT'] = envPort;
      try {
        expect(httpOptionsSchema.parse({ port: 3100 }).port).toBe(3100);
        expect(httpOptionsSchema.parse({ port: 65535 }).port).toBe(65535);
      } finally {
        if (originalPort === undefined) delete process.env['PORT'];
        else process.env['PORT'] = originalPort;
      }
    });

    it('takes PORT=65535, the highest port', () => {
      const originalPort = process.env['PORT'];
      process.env['PORT'] = '65535';
      try {
        expect(httpOptionsSchema.parse({ port: 3100 }).port).toBe(65535);
      } finally {
        if (originalPort === undefined) delete process.env['PORT'];
        else process.env['PORT'] = originalPort;
      }
    });

    it('should apply default entryPath of empty string', () => {
      const result = httpOptionsSchema.parse({});
      expect(result.entryPath).toBe('');
    });

    it('should leave cors as undefined by default', () => {
      const result = httpOptionsSchema.parse({});
      expect(result.cors).toBeUndefined();
    });
  });

  describe('cors option', () => {
    it('should accept cors: false to disable CORS', () => {
      const result = httpOptionsSchema.parse({ cors: false });
      expect(result.cors).toBe(false);
    });

    it('should accept cors with origin: true and credentials: true', () => {
      const result = httpOptionsSchema.parse({
        cors: { origin: true, credentials: true },
      });
      expect(result.cors).toEqual({ origin: true, credentials: true });
    });

    it('should accept cors with a specific origin string', () => {
      const result = httpOptionsSchema.parse({
        cors: { origin: 'https://example.com', maxAge: 600 },
      });
      expect(result.cors).toEqual({ origin: 'https://example.com', maxAge: 600 });
    });

    it('should accept cors with an array of origins', () => {
      const result = httpOptionsSchema.parse({
        cors: { origin: ['https://a.com', 'https://b.com'] },
      });
      expect(result.cors).toEqual({ origin: ['https://a.com', 'https://b.com'] });
    });

    it('should accept cors with origin function', () => {
      const originFn = (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
        cb(null, true);
      };
      const result = httpOptionsSchema.parse({ cors: { origin: originFn } });
      expect(typeof (result.cors as Record<string, unknown>)['origin']).toBe('function');
    });

    it('should accept cors with all fields', () => {
      const result = httpOptionsSchema.parse({
        cors: { origin: true, credentials: true, maxAge: 3600 },
      });
      expect(result.cors).toEqual({ origin: true, credentials: true, maxAge: 3600 });
    });

    it('should accept empty cors object', () => {
      const result = httpOptionsSchema.parse({ cors: {} });
      expect(result.cors).toEqual({});
    });
  });

  describe('cors negative validation', () => {
    it('should reject cors: true (only false is valid as a literal)', () => {
      expect(() => httpOptionsSchema.parse({ cors: true })).toThrow();
    });

    it('should reject cors as a string', () => {
      expect(() => httpOptionsSchema.parse({ cors: 'invalid' })).toThrow();
    });

    it('should reject cors with non-boolean credentials', () => {
      expect(() => httpOptionsSchema.parse({ cors: { credentials: 'yes' } })).toThrow();
    });

    it('should reject cors with non-number maxAge', () => {
      expect(() => httpOptionsSchema.parse({ cors: { maxAge: 'not-a-number' } })).toThrow();
    });

    it('should reject cors with numeric origin', () => {
      expect(() => httpOptionsSchema.parse({ cors: { origin: 42 } })).toThrow();
    });
  });

  describe('full config', () => {
    it('should parse complete HTTP config with cors', () => {
      const result = httpOptionsSchema.parse({
        port: 8080,
        entryPath: '/mcp',
        socketPath: '/tmp/mcp.sock',
        cors: { origin: 'https://inspector.example.com', credentials: true, maxAge: 300 },
      });

      expect(result.port).toBe(8080);
      expect(result.entryPath).toBe('/mcp');
      expect(result.socketPath).toBe('/tmp/mcp.sock');
      expect(result.cors).toEqual({
        origin: 'https://inspector.example.com',
        credentials: true,
        maxAge: 300,
      });
    });

    it('should parse config with cors disabled', () => {
      const result = httpOptionsSchema.parse({
        port: 3001,
        cors: false,
      });

      expect(result.port).toBe(3001);
      expect(result.cors).toBe(false);
    });
  });

  describe('userContent option (#1364)', () => {
    it('is off unless set', () => {
      expect(httpOptionsSchema.parse({}).userContent).toBeUndefined();
    });

    it('takes a port or a socket path, a root, allowed hosts, headers and a CSP', () => {
      const userContent = {
        port: 3001,
        root: './content',
        allowedHosts: ['content.example.com'],
        headers: { 'Cross-Origin-Resource-Policy': 'cross-origin' },
        csp: { directives: { 'default-src': "'none'", 'img-src': ["'self'", 'data:'] }, reportOnly: true },
      };

      expect(httpOptionsSchema.parse({ userContent }).userContent).toEqual(userContent);
      expect(httpOptionsSchema.parse({ userContent: { socketPath: '/tmp/c.sock', root: '/srv' } }).userContent).toEqual(
        {
          socketPath: '/tmp/c.sock',
          root: '/srv',
        },
      );
    });

    it('takes csp: false, which sends no policy', () => {
      const userContent = { port: 3001, root: '/srv', csp: false as const };

      expect(httpOptionsSchema.parse({ userContent }).userContent).toEqual(userContent);
    });

    it.each([
      ['a CSP of true', { port: 3001, root: '/srv', csp: true }, 'csp'],
      ['no port or socket path', { root: '/srv' }, 'http.userContent needs a port or a socketPath of its own'],
      ['no root', { port: 3001 }, 'root'],
      ['an empty root', { port: 3001, root: '' }, 'root'],
      ['a port out of range', { port: 70000, root: '/srv' }, 'port'],
      ['an unknown key', { port: 3001, root: '/srv', allowedHost: ['x'] }, 'allowedHost'],
      ['a CSP without directives', { port: 3001, root: '/srv', csp: {} }, 'directives'],
    ])('refuses %s', (_label, userContent, mentions) => {
      const result = httpOptionsSchema.safeParse({ userContent });

      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toContain(mentions);
    });
  });
});
