import { MissingPackageError } from '@frontmcp/sdk';

import type { RememberEmbedder, RememberSemanticOptions } from '../remember.types';

/** The local model when `semantic.model` is unset: VectoriaDB's default. */
const DEFAULT_LOCAL_MODEL = 'Xenova/all-MiniLM-L6-v2';

/** The lowest score `search()` returns when neither the call nor `semantic.minScore` sets one. */
export const DEFAULT_MIN_SCORE = 0.3;

/** Digits kept per vector component: stored vectors stay small, and cosine scores move by less than 1e-5. */
const VECTOR_DIGITS = 5;

interface LocalEmbeddingService {
  initialize(): Promise<void>;
  generateEmbeddings(texts: string[]): Promise<Float32Array[]>;
}

/** VectoriaDB's embedding service, loaded only when the local embedder is first used. */
export function localEmbedder(model = DEFAULT_LOCAL_MODEL, cacheDir?: string): RememberEmbedder {
  let service: Promise<LocalEmbeddingService> | undefined;
  const load = async (): Promise<LocalEmbeddingService> => {
    let vectoria: typeof import('vectoriadb');
    try {
      vectoria = await import('vectoriadb');
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') throw error;
      throw new MissingPackageError(
        'vectoriadb',
        'RememberPlugin semantic recall with the local embedder (or pass semantic.embedder: { embed })',
      );
    }
    const created = new vectoria.EmbeddingService(model, cacheDir);
    await created.initialize();
    return created;
  };
  return {
    async embed(texts) {
      service ??= load().catch((error: unknown) => {
        service = undefined;
        throw error;
      });
      const vectors = await (await service).generateEmbeddings(texts);
      return vectors.map((vector) => Array.from(vector));
    },
  };
}

/** The embedder `semantic` names: the caller's own, or the local one. */
export function embedderOf(options: RememberSemanticOptions): RememberEmbedder {
  const { embedder = 'local' } = options;
  return embedder === 'local' ? localEmbedder(options.model, options.cacheDir) : embedder;
}

/** The text of a value to embed: `field` of an object value, else the value itself as text. */
export function embeddingText(value: unknown, field: string | undefined): string | undefined {
  const picked = field ? field.split('.').reduce<unknown>((current, part) => fieldOf(current, part), value) : value;
  if (picked === undefined || picked === null) return undefined;
  return typeof picked === 'string' ? picked : JSON.stringify(picked);
}

function fieldOf(value: unknown, part: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[part] : undefined;
}

/**
 * A vector as stored: scaled to unit length, which keeps its direction (all cosine similarity reads) however small its
 * components, then rounded, so a value's entry does not grow by full-precision floats.
 */
export function compactVector(vector: number[]): number[] {
  const largest = vector.reduce((max, component) => Math.max(max, Math.abs(component)), 0);
  if (!Number.isFinite(largest) || largest === 0) return vector.map(roundComponent);
  const scaled = vector.map((component) => component / largest);
  const norm = Math.sqrt(scaled.reduce((sum, component) => sum + component * component, 0));
  return scaled.map((component) => roundComponent(component / norm));
}

function roundComponent(component: number): number {
  return Number(component.toFixed(VECTOR_DIGITS));
}

/** Cosine similarity of two vectors of one length; 0 when either has no length or they differ. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}
