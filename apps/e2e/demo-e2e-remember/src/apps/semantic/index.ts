import { RememberPlugin, type RememberEmbedder } from '@frontmcp/plugin-remember';
import { App } from '@frontmcp/sdk';

const VOCABULARY = ['coffee', 'espresso', 'tea', 'dog', 'cat', 'pet', 'flight', 'paris', 'travel'];

/** Stands in for a remote embedding API: one dimension per vocabulary word a text mentions. */
const keywordEmbedder: RememberEmbedder = {
  async embed(texts) {
    return texts.map((text) => VOCABULARY.map((word) => (text.toLowerCase().includes(word) ? 1 : 0)));
  },
};

@App({
  name: 'semantic',
  plugins: [
    RememberPlugin.init({
      type: 'memory',
      semantic: { embedder: keywordEmbedder },
      tools: { enabled: true, prefix: 'llm_', allowedScopes: ['session'] },
    }),
  ],
})
export class SemanticApp {}
