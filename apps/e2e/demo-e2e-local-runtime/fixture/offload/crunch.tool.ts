import { join } from 'node:path';

import { z } from '@frontmcp/lazy-zod';
import { MissingClientCapabilityError, Tool, ToolContext } from '@frontmcp/sdk';

import type { spin } from './spin';

/** Runs in the worker: a protocol error, answered -32021 in tools/call as it would be on the main thread. */
export function needSampling(): never {
  throw new MissingClientCapabilityError({ sampling: {} }, 'Crunching asks the client to sample');
}

@Tool({
  name: 'crunch',
  description: 'Spins a worker thread for a while',
  inputSchema: { ms: z.number().int().positive(), needSampling: z.boolean().optional() },
})
export class CrunchTool extends ToolContext {
  async execute({ ms, needSampling: sample }: { ms: number; needSampling?: boolean }) {
    if (sample) {
      return this.offload<typeof needSampling>({ module: __filename, export: 'needSampling' }, []);
    }
    const turns = await this.offload<typeof spin>({ module: join(__dirname, 'spin.ts'), export: 'spin' }, [ms]);
    return { turns };
  }
}
