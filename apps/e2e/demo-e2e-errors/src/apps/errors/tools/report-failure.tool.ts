import { z } from '@frontmcp/lazy-zod';
import { ConcurrencyLimitError, Tool, ToolContext, ToolCredentialsRequiredError, ToolError } from '@frontmcp/sdk';

/** The connect page `need-connect-page` names. */
export const CONNECT_PAGE = 'https://errors.example.com/oauth/connect?token=t';

/** Fails the way its `how` says, so a client can compare the answers (#1704). */
const inputSchema = {
  how: z.enum([
    'throw-plain',
    'fail-plain',
    'fail-message',
    'throw-tool-error',
    'throw-guard',
    'fail-guard',
    'need-credentials',
    'need-connect-page',
  ]),
};

type Input = z.infer<z.ZodObject<typeof inputSchema>>;

@Tool({
  name: 'report-failure',
  description:
    'Fails by throwing or by this.fail(), with a plain error, a message, a ToolError, a guard error or missing credentials',
  inputSchema,
})
export default class ReportFailureTool extends ToolContext {
  async execute(input: Input): Promise<{ ok: boolean }> {
    switch (input.how) {
      case 'throw-plain':
        throw new Error('the orders database refused the connection');
      case 'fail-plain':
        this.fail(new Error('the orders database refused the connection'));
        break;
      case 'fail-message':
        this.fail('City "Pariss" not found; did you mean Paris?');
        break;
      case 'throw-tool-error':
        throw new ToolError('Quota for this city is used up', { code: 'CITY_QUOTA', data: { city: 'Paris' } });
      case 'throw-guard':
        throw new ConcurrencyLimitError('report-failure', 1);
      case 'fail-guard':
        this.fail(new ConcurrencyLimitError('report-failure', 1));
        break;
      case 'need-credentials':
        throw new ToolCredentialsRequiredError({ toolId: 'report-failure', providers: ['github'] });
      case 'need-connect-page':
        throw new ToolCredentialsRequiredError({
          toolId: 'report-failure',
          providers: ['github'],
          authUrl: CONNECT_PAGE,
        });
    }
    return { ok: true };
  }
}
