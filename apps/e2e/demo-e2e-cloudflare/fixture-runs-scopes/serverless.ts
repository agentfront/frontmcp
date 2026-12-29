// Loaded first: `@FrontMcp` then keeps its config for `createDecoratedWorker()`, as in a built Worker.
process.env['FRONTMCP_SERVERLESS'] = '1';
process.env['FRONTMCP_WORKER'] = '1';

export {};
