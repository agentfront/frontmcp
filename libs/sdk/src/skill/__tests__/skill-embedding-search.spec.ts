/**
 * Skill search by embeddings (`skillsConfig.embeddings`, the `vectordb` storage): the skills and the query are
 * embedded and ranked by meaning, so a query that shares no word with a skill still finds it. A model that can't be
 * loaded is reported once, and search falls back to TF-IDF.
 */
import 'reflect-metadata';

import { EmbeddingService } from 'vectoriadb';

import { type SkillContent } from '../../common/interfaces';
import { MemorySkillProvider } from '../providers/memory-skill.provider';
import { createSkillStorageProvider } from '../skill-storage.factory';

/** Each concept's words; a text's vector counts them, so texts about one concept are close. */
const CONCEPTS = [
  ['invoice', 'invoices', 'bill', 'billing', 'charge', 'payment', 'customer'],
  ['deploy', 'release', 'ship', 'rollout', 'production', 'cluster'],
];

function embed(text: string): Float32Array {
  const words = text.toLowerCase().split(/[^a-z]+/);
  const vector = [...CONCEPTS.map((concept) => words.filter((word) => concept.includes(word)).length), 0.1];
  const norm = Math.hypot(...vector);
  return new Float32Array(vector.map((value) => value / norm));
}

const conceptModel = { pipeline: async () => async (text: string) => ({ data: embed(text) }) };
const offlineModel = {
  pipeline: async () => {
    throw new TypeError('fetch failed');
  },
};

function skill(id: string, description: string): SkillContent {
  return { id, name: id, description, instructions: description, tools: [] } as SkillContent;
}

const SKILLS = [
  skill('send-invoice', 'Create an invoice and email it'),
  skill('roll-out', 'Ship a new version to production'),
];

async function providerWith(options: ConstructorParameters<typeof MemorySkillProvider>[0]) {
  const provider = new MemorySkillProvider(options);
  await provider.initialize();
  for (const content of SKILLS) await provider.add(content);
  return provider;
}

const ids = (results: Array<{ metadata: { id?: string; name: string } }>) =>
  results.map((result) => result.metadata.id ?? result.metadata.name);

afterEach(() => EmbeddingService.clearTransformersModule());

describe('skill search by embeddings', () => {
  it('finds a skill by meaning, for a query that shares no word with it', async () => {
    EmbeddingService.setTransformersModule(conceptModel);
    const provider = await providerWith({ embeddings: {} });

    expect(ids(await provider.search('bill the customer'))).toEqual(['send-invoice']);
    expect(ids(await provider.search('release to the cluster'))[0]).toBe('roll-out');
  });

  it('reindexes after a skill is added', async () => {
    EmbeddingService.setTransformersModule(conceptModel);
    const provider = await providerWith({ embeddings: {} });
    await provider.search('bill the customer');

    await provider.add(skill('refund', 'Return a payment'));

    expect(ids(await provider.search('charge back a payment'))).toEqual(
      expect.arrayContaining(['refund', 'send-invoice']),
    );
  });

  it('logs once and ranks with TF-IDF when the model cannot be loaded', async () => {
    EmbeddingService.setTransformersModule(offlineModel);
    const warn = jest.fn();
    const provider = await providerWith({ embeddings: { modelName: 'acme/minilm' }, logger: { warn } });

    expect(ids(await provider.search('invoice'))).toEqual(['send-invoice']);
    expect(ids(await provider.search('production'))).toEqual(['roll-out']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/could not use embedding model "acme\/minilm" \(.*fetch failed\)/);
  });

  it("is what createSkillStorageProvider's vectordb storage searches with", async () => {
    EmbeddingService.setTransformersModule(conceptModel);
    const { provider, type } = createSkillStorageProvider({ provider: 'vectordb' });
    await provider.initialize();
    for (const content of SKILLS) await (provider as MemorySkillProvider).add(content);

    expect(type).toBe('vectordb');
    expect(ids(await provider.search('bill the customer'))).toEqual(['send-invoice']);
  });
});
