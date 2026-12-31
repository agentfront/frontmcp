/**
 * @file ext-apps-detection.spec.ts
 * @description Tests for MCP Apps (ext-apps) platform detection.
 */

import {
  detectPlatformFromCapabilities,
  hasMcpAppsExtension,
  MCP_APPS_EXTENSION_KEY,
  type ClientCapabilities,
} from '../notification.service';

describe('MCP Apps Platform Detection', () => {
  describe('MCP_APPS_EXTENSION_KEY', () => {
    it('should have correct extension key', () => {
      expect(MCP_APPS_EXTENSION_KEY).toBe('io.modelcontextprotocol/ui');
    });
  });

  describe('hasMcpAppsExtension', () => {
    it('should return true when extension is present', () => {
      const capabilities: ClientCapabilities = {
        experimental: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
        },
      };
      expect(hasMcpAppsExtension(capabilities)).toBe(true);
    });

    it('should return true when extension is present but empty', () => {
      const capabilities: ClientCapabilities = {
        experimental: {
          'io.modelcontextprotocol/ui': {},
        },
      };
      expect(hasMcpAppsExtension(capabilities)).toBe(true);
    });

    it('should return true when the extension is declared under capabilities.extensions', () => {
      const capabilities: ClientCapabilities = {
        extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
      };
      expect(hasMcpAppsExtension(capabilities)).toBe(true);
      expect(detectPlatformFromCapabilities(capabilities)).toBe('ext-apps');
    });

    it('should return false for a client that names other types of pages only', () => {
      const declare = (mimeTypes: string[]) => ({ extensions: { 'io.modelcontextprotocol/ui': { mimeTypes } } });

      expect(hasMcpAppsExtension(declare(['text/uri-list']))).toBe(false);
      expect(hasMcpAppsExtension(declare([]))).toBe(false);
      expect(hasMcpAppsExtension(declare(['text/uri-list', 'text/html;profile=mcp-app']))).toBe(true);
    });

    it.each([true, 1, 'yes'])('should take %p for a declaration that names no types', (declared) => {
      const capabilities = { extensions: { 'io.modelcontextprotocol/ui': declared } } as unknown as ClientCapabilities;

      expect(hasMcpAppsExtension(capabilities)).toBe(true);
    });

    it.each([
      ['experimental', 'text/html;profile=mcp-app', 'text/uri-list', true],
      ['extensions', 'text/uri-list', 'text/html;profile=mcp-app', true],
      ['neither', 'text/uri-list', 'text/plain', false],
    ])('should look at both declarations when %s names the type', (_where, inExperimental, inExtensions, expected) => {
      const declare = (type: string) => ({ 'io.modelcontextprotocol/ui': { mimeTypes: [type] } });
      const capabilities = { experimental: declare(inExperimental), extensions: declare(inExtensions) };

      expect(hasMcpAppsExtension(capabilities)).toBe(expected);
    });

    it('should return false when capabilities.extensions has no MCP Apps entry', () => {
      const capabilities: ClientCapabilities = { extensions: { 'some-other-extension': {} } };
      expect(hasMcpAppsExtension(capabilities)).toBe(false);
    });

    it('should return false when extension is not present', () => {
      const capabilities: ClientCapabilities = {
        experimental: {
          'some-other-extension': {},
        },
      };
      expect(hasMcpAppsExtension(capabilities)).toBe(false);
    });

    it('should return false when experimental is undefined', () => {
      const capabilities: ClientCapabilities = {};
      expect(hasMcpAppsExtension(capabilities)).toBe(false);
    });

    it('should return false for undefined capabilities', () => {
      expect(hasMcpAppsExtension(undefined)).toBe(false);
    });

    it('should return false when extension value is null', () => {
      const capabilities: ClientCapabilities = {
        experimental: {
          'io.modelcontextprotocol/ui': null as unknown as { mimeTypes?: string[] },
        },
      };
      expect(hasMcpAppsExtension(capabilities)).toBe(false);
    });
  });

  describe('detectPlatformFromCapabilities', () => {
    it('should detect ext-apps when MCP Apps extension is present', () => {
      const capabilities: ClientCapabilities = {
        experimental: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
        },
      };
      expect(detectPlatformFromCapabilities(capabilities)).toBe('ext-apps');
    });

    it('should return undefined when no recognized extension', () => {
      const capabilities: ClientCapabilities = {
        roots: { listChanged: true },
      };
      expect(detectPlatformFromCapabilities(capabilities)).toBeUndefined();
    });

    it('should return undefined for undefined capabilities', () => {
      expect(detectPlatformFromCapabilities(undefined)).toBeUndefined();
    });

    it('should return undefined for empty capabilities', () => {
      expect(detectPlatformFromCapabilities({})).toBeUndefined();
    });
  });

  describe('ClientCapabilities interface', () => {
    it('should support MCP Apps extension structure', () => {
      const capabilities: ClientCapabilities = {
        roots: { listChanged: true },
        sampling: { temperature: 0.7 },
        experimental: {
          'io.modelcontextprotocol/ui': {
            mimeTypes: ['text/html;profile=mcp-app'],
          },
          'some.other/extension': { enabled: true },
        },
      };

      expect(capabilities.experimental?.[MCP_APPS_EXTENSION_KEY]).toBeDefined();
      expect(capabilities.experimental?.[MCP_APPS_EXTENSION_KEY]?.mimeTypes).toContain('text/html;profile=mcp-app');
    });
  });
});
