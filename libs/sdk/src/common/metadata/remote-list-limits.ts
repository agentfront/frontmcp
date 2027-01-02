import { internalZ as z } from '@frontmcp/lazy-zod';

import { type RawZodShape } from '../types';
import { type RemoteTransportOptions } from './app.metadata';

/** The limits of a remote's lists, in `transportOptions`. */
export const remoteListLimitsSchema = z.object({
  maxListEntries: z.number().int().positive().optional(),
  maxListBytes: z.number().int().positive().optional(),
} satisfies RawZodShape<Pick<RemoteTransportOptions, 'maxListEntries' | 'maxListBytes'>>);
