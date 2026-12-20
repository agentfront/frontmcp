// file: libs/sdk/src/channel/reply/reply.types.ts

import { internalZ as z } from '@frontmcp/lazy-zod';

/**
 * Input schema for the channel reply tool.
 */
export const channelReplyInputSchema = {
  channel_name: z.string().describe('The name of the channel to reply to'),
  text: z.string().describe('The reply text to send back through the channel'),
  reply_token: z.string().optional().describe('The reply_token attribute of the channel message this reply answers'),
  meta: z
    .record(z.string(), z.string())
    .optional()
    .describe('Metadata for a reply without a reply_token, where the server allows one; otherwise not used'),
};

/**
 * Input type for the channel reply tool.
 */
export type ChannelReplyInput = z.infer<z.ZodObject<typeof channelReplyInputSchema>>;
