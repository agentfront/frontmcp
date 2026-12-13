export interface BuildExecutorSchema {
  entry?: string;
  outputPath?: string;
  target?: 'node' | 'vercel' | 'lambda' | 'cloudflare' | 'distributed' | 'cli' | 'sdk' | 'browser' | 'mcpb';
  /** Removed in 2.0 (BC2-188): use `target`. */
  adapter?: never;
}
