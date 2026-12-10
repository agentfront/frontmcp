// file: libs/sdk/src/skill/providers/skill-embedding.index.ts

import type { VectoriaDB } from 'vectoriadb';

import { type SkillContent } from '../../common/interfaces';
import { importOptionalPeer, importWithRequireFallback } from '../../utils/dynamic-import.utils';

/** `skillsConfig.embeddings`: rank skill search by meaning, with a local embedding model (VectoriaDB). */
export interface SkillEmbeddingOptions {
  /**
   * The sentence-embedding model `@huggingface/transformers` loads (an optional peer dependency).
   * @default 'Xenova/all-MiniLM-L6-v2'
   */
  modelName?: string;
  /**
   * Where the downloaded model is kept.
   * @default './.cache/transformers'
   */
  cacheDir?: string;
  /** An HNSW index instead of a full scan: faster on a large catalog, approximate. @default false */
  useHNSW?: boolean;
}

export const DEFAULT_SKILL_EMBEDDING_MODEL = 'Xenova/all-MiniLM-L6-v2';

/** The text a skill is embedded by: what it is for, in sentences, short enough for the model's input window. */
export function skillEmbeddingText(skill: SkillContent): string {
  const tools = skill.tools.map((tool) => tool.name);
  return [
    skill.name.replace(/[-_.:]+/g, ' '),
    skill.description,
    skill.tags?.length ? `Tags: ${skill.tags.join(', ')}` : '',
    tools.length ? `Tools: ${tools.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('. ');
}

/** VectoriaDB's `DocumentMetadata` and `SearchResult`, declared here so that the declarations need no vectoriadb (#1959). */
export interface SkillEmbeddingMetadata {
  id: string;
  [key: string]: unknown;
}

export interface SkillEmbeddingResult<T> {
  metadata: T;
  score: number;
}

export interface SkillEmbeddingSearchOptions<T> {
  topK: number;
  threshold: number;
  filter: (metadata: T) => boolean;
  negativeQuery?: string | string[];
  negativeWeight?: number;
}

/** Skill documents in a VectoriaDB, ranked by the cosine similarity of their embeddings to the query's. */
export class SkillEmbeddingIndex<T extends SkillEmbeddingMetadata> {
  private constructor(private readonly db: VectoriaDB<T>) {}

  /** Load the model; rejects when it can't be loaded (offline with nothing cached, or no transformers installed). */
  static async create<T extends SkillEmbeddingMetadata>(
    options: SkillEmbeddingOptions,
    defaults: { topK: number; threshold: number },
  ): Promise<SkillEmbeddingIndex<T>> {
    const { VectoriaDB: Db } = await importOptionalPeer('vectoriadb', 'Skill search by embeddings', () =>
      importWithRequireFallback(
        () => import('vectoriadb'),
        () => require('vectoriadb') as typeof import('vectoriadb'),
      ),
    );
    const db = new Db<T>({
      modelName: options.modelName ?? DEFAULT_SKILL_EMBEDDING_MODEL,
      ...(options.cacheDir && { cacheDir: options.cacheDir }),
      useHNSW: options.useHNSW ?? false,
      defaultTopK: defaults.topK,
      defaultSimilarityThreshold: defaults.threshold,
    });
    await db.initialize();
    return new SkillEmbeddingIndex(db);
  }

  async replace(documents: Array<{ id: string; text: string; metadata: T }>): Promise<void> {
    this.db.clear();
    if (documents.length > 0) await this.db.addMany(documents);
  }

  /** A `negativeQuery` demotes the skills close to it by `negativeWeight` times that similarity. */
  search(query: string, options: SkillEmbeddingSearchOptions<T>): Promise<SkillEmbeddingResult<T>[]> {
    return this.db.search(query, options);
  }

  /** Release the model and the index. */
  async close(): Promise<void> {
    this.db.clear();
    await this.db.close();
  }
}
