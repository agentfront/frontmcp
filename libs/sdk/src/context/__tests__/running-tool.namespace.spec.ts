import { runningToolOf } from '../running-tool';

/**
 * The running tool of a package's or a remote server's tool names the namespace its app put before the tool's own
 * name, so code that keys data by tool (Remember's `tool` scope) can tell the namespace from the name.
 */
describe('runningToolOf', () => {
  it("gives the namespace of an App.esm() tool, from the package's own tool name", () => {
    const tool = {
      name: 'esm.echo',
      fullName: 'billing.esm.echo',
      metadata: { annotations: { 'frontmcp:esm': true, 'frontmcp:esmTool': 'echo' } },
    };

    expect(runningToolOf(tool)).toEqual({ name: 'esm.echo', fullName: 'billing.esm.echo', namespace: 'esm' });
  });

  it("gives the namespace of an App.remote() tool, and keeps the dots of the server's own tool name", () => {
    const tool = {
      name: 'crm.users.list',
      fullName: 'crm.crm.users.list',
      metadata: { annotations: { 'frontmcp:remote': true, 'frontmcp:remoteTool': 'users.list' } },
    };

    expect(runningToolOf(tool)).toMatchObject({ namespace: 'crm' });
  });

  it('gives no namespace to a tool the app declares, or to a package tool loaded without one', () => {
    expect(runningToolOf({ name: 'notes', fullName: 'notebook.notes', metadata: {} })).toEqual({
      name: 'notes',
      fullName: 'notebook.notes',
    });
    expect(
      runningToolOf({
        name: 'echo',
        fullName: 'entries.echo',
        metadata: { annotations: { 'frontmcp:esmTool': 'echo' } },
      }),
    ).not.toHaveProperty('namespace');
  });
});
