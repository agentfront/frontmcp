import { tool, z } from '@frontmcp/sdk';

export default tool({
  name: 'multiply',
  description: 'Multiply two numbers (a discovered function tool)',
  inputSchema: { a: z.number(), b: z.number() },
})(({ a, b }) => ({ result: a * b }));
