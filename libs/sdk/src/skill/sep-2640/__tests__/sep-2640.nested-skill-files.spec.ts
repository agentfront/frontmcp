/** The files of a skill whose path has several segments, and of texts that are not UTF-8. */
import 'reflect-metadata';

import { tmpdir } from 'node:os';

import { joinPath, mkdir, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { createTestFetchServer, rpc20260728 } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Skill } from '../../../common';

const LATIN_1 = Uint8Array.from([0x5a, 0x6f, 0xeb]);

describe('files of a skill', () => {
  let folder: string;
  let read: (uri: string) => Promise<Record<string, any>>;
  let listed: any[];

  beforeAll(async () => {
    folder = await mkdtemp(joinPath(tmpdir(), 'nested-skill-'));
    await mkdir(joinPath(folder, 'cloud'), { recursive: true });
    await writeFile(joinPath(folder, 'cloud', 'aws.txt'), 'AWS');
    await writeFile(joinPath(folder, 'names.txt'), LATIN_1 as never);
    const resources = { assets: folder };
    @Skill({
      name: 'refunds',
      description: 'R',
      instructions: 'R',
      skillPath: ['acme', 'billing', 'refunds'],
      resources,
    })
    class Refunds {}
    @Skill({ name: 'acme', description: 'A', instructions: 'A', resources })
    class Acme {}
    @App({ id: 'desk', name: 'Desk', skills: [Refunds, Acme] })
    class DeskApp {}
    const { handler } = await createTestFetchServer({ info: { name: 'files', version: '1.0.0' }, apps: [DeskApp] });
    read = async (uri) => (await rpc20260728(handler, 'resources/read', { uri })).message;
    listed = (await rpc20260728(handler, 'skills/list', {})).message.result?.['skills'] as typeof listed;
  });

  afterAll(() => rm(folder, { recursive: true, force: true }));

  it('are read at every URI that the list of a skill names, however long its path is', async () => {
    const uris = listed.flatMap(({ resources }) => resources.map((file: { uri: string }) => file.uri));

    expect(uris).toEqual(
      expect.arrayContaining([
        'skill://acme/billing/refunds/assets/cloud/aws.txt',
        'skill://acme/assets/cloud/aws.txt',
        'skill://acme/billing/refunds/SKILL.md',
      ]),
    );
    for (const uri of uris) expect([uri, (await read(uri))['error']]).toEqual([uri, undefined]);
  });

  it('are not found under a path that is no skill', async () => {
    expect(await read('skill://acme/billing/assets/cloud/aws.txt')).toMatchObject({ error: { code: -32602 } });
    expect(await read('skill://other/billing/assets/cloud/aws.txt')).toMatchObject({ error: { code: -32602 } });
  });

  it('keep their bytes when a text is not UTF-8', async () => {
    const { result } = await read('skill://acme/assets/names.txt');

    expect(result.contents).toEqual([
      { uri: 'skill://acme/assets/names.txt', mimeType: 'text/plain', blob: Buffer.from(LATIN_1).toString('base64') },
    ]);
  });
});
