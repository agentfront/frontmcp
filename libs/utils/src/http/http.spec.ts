import {
  shownAddress,
  validateBaseUrl,
  withoutAddress,
  withoutPathOf,
  withShownAddress,
  withShownAddresses,
} from './http';

describe('HTTP Utils', () => {
  describe('validateBaseUrl', () => {
    it('should accept valid https URL', () => {
      const url = validateBaseUrl('https://api.example.com');
      expect(url.protocol).toBe('https:');
      expect(url.hostname).toBe('api.example.com');
    });

    it('should accept valid http URL', () => {
      const url = validateBaseUrl('http://localhost:3000');
      expect(url.protocol).toBe('http:');
      expect(url.hostname).toBe('localhost');
      expect(url.port).toBe('3000');
    });

    it('should accept URL with path', () => {
      const url = validateBaseUrl('https://api.example.com/v1');
      expect(url.pathname).toBe('/v1');
    });

    it('should throw for file:// protocol', () => {
      expect(() => validateBaseUrl('file:///etc/passwd')).toThrow('Unsupported protocol');
    });

    it('should throw for javascript: protocol', () => {
      expect(() => validateBaseUrl('javascript:alert(1)')).toThrow('Unsupported protocol');
    });

    it('should throw for data: protocol', () => {
      expect(() => validateBaseUrl('data:text/html,<script>alert(1)</script>')).toThrow('Unsupported protocol');
    });

    it('should throw for ftp: protocol', () => {
      expect(() => validateBaseUrl('ftp://files.example.com')).toThrow('Unsupported protocol');
    });

    it('should throw for invalid URL', () => {
      expect(() => validateBaseUrl('not a url')).toThrow(/^Invalid base URL: it must be an absolute URL/);
    });

    it('does not repeat an address that it refuses', () => {
      expect(() => validateBaseUrl('api.test/keys/k-12345678')).toThrow(/^(?!.*k-12345678)Invalid base URL/);
    });

    it('should throw for empty string', () => {
      expect(() => validateBaseUrl('')).toThrow('Invalid base URL');
    });

    it('should throw for malformed URL', () => {
      expect(() => validateBaseUrl('http://')).toThrow('Invalid base URL');
    });
  });

  describe('shownAddress', () => {
    it('names the scheme, host and port, and the path on request', () => {
      expect(shownAddress('https://api.example.com:8443/v1/mcp?page=2#top')).toBe('https://api.example.com:8443');
      expect(shownAddress('https://api.example.com/v1/mcp?page=2#top', { path: true })).toBe(
        'https://api.example.com/v1/mcp',
      );
    });

    it.each(['localhost:3000/mcp', 'file:///srv/spec.json', './spec.json', ''])('has a name for %j', (address) => {
      expect(shownAddress(address)).toBe('the configured endpoint');
    });

    it('stands for the address in a text', () => {
      const address = 'https://API.example.com/v1/mcp?page=2';
      const text = `no answer from ${address}, that is ${new URL(address).href}`;
      expect(withShownAddress(text, address)).toBe(
        'no answer from https://api.example.com, that is https://api.example.com',
      );
      expect(withShownAddress('ECONNREFUSED', '')).toBe('ECONNREFUSED');
    });

    it.each([
      ['Redirect to http://moved.test:8080/v2/mcp/ not followed', 'Redirect to http://moved.test:8080 not followed'],
      ['see "https://a.test/x?y=1" (or https://b.test/z).', 'see "https://a.test" (or https://b.test).'],
      [
        'no answer from http://[::1]/mcp or http://[::1]:80/a[0], http://[::1].',
        'no answer from http://[::1] or http://[::1], http://[::1].',
      ],
      ['Failed to parse URL from http://moved.test:80x/mcp', 'Failed to parse URL from an address'],
      ['connect ECONNREFUSED 127.0.0.1:80', 'connect ECONNREFUSED 127.0.0.1:80'],
    ])('names each address of %j by its host', (text, shown) => {
      expect(withShownAddresses(text)).toBe(shown);
    });

    it.each([
      ['<pre>Cannot POST /teams/crm%20eu/mcp</pre>', '<pre>Cannot POST <path></pre>'],
      ['Route POST:/teams/crm%20eu/mcp?page=1&size=20 not found', 'Route POST:<path>?<query> not found'],
      ['<a href="/teams/crm%20eu/mcp?page=1&amp;size=20">', '<a href="<path>?<query>">'],
      ['{"path":"\\/teams\\/crm eu\\/mcp"}', '{"path":"<path>"}'],
      ['/login?next=%2Fteams%2Fcrm%2520eu%2Fmcp', '/login?next=<path>'],
      ['no team crm eu in /teams', 'no team crm eu in /teams'],
    ])('leaves the path and the query of an address out of %j', (text, shown) => {
      expect(withoutPathOf(text, 'https://api.test/teams/crm%20eu/mcp?page=1&size=20')).toBe(shown);
    });

    it.each(['', '/', '/mcp', '/api/mcp', '/a?b=1'])('keeps a text for the short path %j', (path) => {
      const text = 'Cannot POST /api/mcp?b=1, see https://docs.test/help/a/b/mcp';
      expect(withoutPathOf(text, `https://api.test${path}`)).toBe(text);
    });

    it('reads a long text without an end in time that grows with its length', () => {
      const text = `https://a.test/${')'.repeat(500_000)} ${'http://'.repeat(100_000)}`;
      expect(withShownAddresses(text).length).toBeLessThan(text.length);
    });
  });
});

describe('withoutAddress', () => {
  it("leaves the address and its path out of a server's text", () => {
    const address = 'https://api.test/keys/k-12345678/mcp';

    expect(withoutAddress(`No ${address} here: /keys/k-12345678/mcp`, address)).not.toContain('k-12345678');
    expect(withoutAddress('Not Found', address)).toBe('Not Found');
  });
});
