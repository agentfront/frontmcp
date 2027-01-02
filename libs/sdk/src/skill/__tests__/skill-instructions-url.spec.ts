import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { SkillInstructionFetchError } from '../../errors';
import { fetchInstructions } from '../skill-instructions-url';
import { loadInstructions } from '../skill.utils';

describe('fetchInstructions()', () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      if (request.url === '/SKILL.md') response.end('---\nname: review\n---\nRead the diff first.');
      else if (request.url === '/moved') response.writeHead(302, { location: '/SKILL.md' }).end();
      else if (request.url === '/elsewhere')
        response.writeHead(302, { location: `http://127.0.0.1:${port}/SKILL.md` }).end();
      else response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const allowed = { allow: ['localhost'] };

  it.each(['/SKILL.md', '/moved'])('gives the text at %s of an allowed host without its front matter', async (path) => {
    expect(await fetchInstructions(`http://localhost:${port}${path}`, allowed)).toBe('Read the diff first.');
  });

  it('refuses a private address that fetch.egress does not allow, also one that a redirect names', async () => {
    const denied = { code: 'EGRESS_DENIED' };
    await expect(fetchInstructions(`http://127.0.0.1:${port}/SKILL.md`)).rejects.toMatchObject(denied);
    await expect(fetchInstructions(`http://localhost:${port}/elsewhere`, allowed)).rejects.toMatchObject(denied);
  });

  it('says the status of an answer that is not the text', async () => {
    await expect(fetchInstructions(`http://localhost:${port}/none`, allowed)).rejects.toBeInstanceOf(
      SkillInstructionFetchError,
    );
  });

  it('is what loadInstructions() uses for a URL, with the rules it is given', async () => {
    const source = { url: `http://127.0.0.1:${port}/SKILL.md` };
    await expect(loadInstructions(source)).rejects.toMatchObject({ code: 'EGRESS_DENIED' });
    expect(await loadInstructions(source, undefined, { allowPrivate: true })).toBe('Read the diff first.');
  });
});
