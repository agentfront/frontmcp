import { CompletionHook, Plugin, type FlowCtxOf } from '@frontmcp/sdk';

/** Offers the formats of `summarize-notes` to a `completion/complete` of its `format` argument. */
@Plugin({ name: 'summary-format-completion' })
export class SummaryFormatCompletionPlugin {
  @CompletionHook.Did('complete')
  offerFormats(ctx: FlowCtxOf<'completion:complete'>) {
    const { prompt, argument } = ctx.state;
    if (prompt?.name !== 'summarize-notes' || argument?.name !== 'format') return;
    const values = ['brief', 'detailed'].filter((format) => format.startsWith(argument.value));
    ctx.state.set('output', { completion: { values } });
  }
}
