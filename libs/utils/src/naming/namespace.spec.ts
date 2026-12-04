import { MAX_TOOL_NAME_LENGTH, NAMESPACED_NAME_SEPARATOR, namespacedName } from './namespace';

describe('namespacedName', () => {
  it('joins a namespace and a name with a dot', () => {
    expect(NAMESPACED_NAME_SEPARATOR).toBe('.');
    expect(namespacedName('status-tools', 'get_status')).toBe('status-tools.get_status');
  });

  it('caps a tool name at the 128 characters MCP allows', () => {
    expect(MAX_TOOL_NAME_LENGTH).toBe(128);
  });
});
