/**
 * The skill embedding index is typed without vectoriadb, an optional peer, so that the SDK's declarations resolve
 * without it (#1959). The type assertions below fail the `typecheck` target when vectoriadb's types stop fitting.
 */
import { EmbeddingService, type DocumentMetadata, type SearchResult } from 'vectoriadb';

import {
  SkillEmbeddingIndex,
  type SkillEmbeddingMetadata,
  type SkillEmbeddingResult,
} from '../providers/skill-embedding.index';

type AssertTrue<T extends true> = T;
type Assignable<From, To> = [From] extends [To] ? true : false;
type Skill = SkillEmbeddingMetadata & { name: string };

type _MetadataFits = AssertTrue<Assignable<DocumentMetadata, SkillEmbeddingMetadata>>;
type _MetadataIsVectorias = AssertTrue<Assignable<SkillEmbeddingMetadata, DocumentMetadata>>;
type _ResultFits = AssertTrue<Assignable<SearchResult<Skill>, SkillEmbeddingResult<Skill>>>;

afterEach(() => EmbeddingService.clearTransformersModule());

describe('SkillEmbeddingIndex', () => {
  it("ranks documents with VectoriaDB's results", async () => {
    const embed = (text: string) => new Float32Array(text.includes('invoice') ? [1, 0] : [0, 1]);
    EmbeddingService.setTransformersModule({ pipeline: async () => async (text: string) => ({ data: embed(text) }) });
    const index = await SkillEmbeddingIndex.create<Skill>({}, { topK: 5, threshold: 0.5 });
    await index.replace([{ id: 'send-invoice', text: 'send an invoice', metadata: { id: 'send-invoice', name: 'a' } }]);

    const results = await index.search('invoice', { topK: 5, threshold: 0.5, filter: () => true });

    expect(results.map(({ metadata, score }) => [metadata.id, score > 0.5])).toEqual([['send-invoice', true]]);
    await index.close();
  });
});
