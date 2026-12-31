/**
 * A server of skills without FrontMCP: the official MCP server package, which is imported here on purpose, as an
 * independent peer. It serves the skill folders below `SKILL_FOLDERS`.
 */
import { createServer } from 'node:http';

import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';

async function main() {
  const skills = await loadSkills(process.env['SKILL_FOLDERS'] ?? '');
  const answer = toNodeHandler(
    createMcpHandler(() => new McpServer({ name: 'official', version: '1.0.0' }, { extensions: [skills] })),
  );
  createServer((request, response) => {
    if (request.method === 'GET') return void response.end('ok');
    void answer(request, response);
  }).listen(parseInt(process.env['PORT'] ?? '3126', 10), '127.0.0.1');
}

void main();
