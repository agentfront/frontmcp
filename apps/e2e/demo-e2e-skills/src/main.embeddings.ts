/**
 * A server whose skill search ranks by embeddings (`skillsConfig.embeddings`). The sentence-embedding model is a
 * stand-in loaded through VectoriaDB's transformers hook, so the run needs no download: it embeds a text by the
 * concepts its words name. `EMBEDDINGS_OFFLINE=1` makes the model fail to load, as offline with nothing cached.
 */
import { EmbeddingService } from 'vectoriadb';

import { App, FrontMcp, LogLevel, skill } from '@frontmcp/sdk';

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

EmbeddingService.setTransformersModule({
  pipeline: async () => {
    if (process.env['EMBEDDINGS_OFFLINE'] === '1') throw new TypeError('fetch failed');
    return async (text: string) => ({ data: embed(text) });
  },
});

const SendInvoiceSkill = skill({
  name: 'send-invoice',
  description: 'Create an invoice and email it',
  instructions: 'Draft the invoice, then email it.',
});

const RollOutSkill = skill({
  name: 'roll-out',
  description: 'Ship a new version to production',
  instructions: 'Build, then ship.',
});

@App({ name: 'embeddings', skills: [SendInvoiceSkill, RollOutSkill] })
class EmbeddingsApp {}

const port = parseInt(process.env['PORT'] ?? '3107', 10);

@FrontMcp({
  info: { name: 'Demo E2E Skills Embeddings', version: '0.1.0' },
  apps: [EmbeddingsApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  skillsConfig: { embeddings: { modelName: 'e2e/concepts' } },
})
export default class Server {}
