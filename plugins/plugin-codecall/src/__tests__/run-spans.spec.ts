import { RunJournal } from '../runs/run-journal';
import { RunSpans, type RunTelemetrySpan } from '../runs/run-spans';

function fakeSpan(): RunTelemetrySpan & { attributes: Record<string, unknown>; ended: string; children: unknown[] } {
  const span = {
    attributes: {} as Record<string, unknown>,
    ended: '',
    children: [] as unknown[],
    setAttributes(attributes: Record<string, unknown>) {
      Object.assign(span.attributes, attributes);
    },
    end() {
      span.ended = 'ok';
    },
    endWithError(error: string) {
      span.ended = `error: ${error}`;
    },
    startChildSpan(name: string, attributes?: Record<string, unknown>) {
      const child = fakeSpan();
      child.setAttributes({ name, ...attributes });
      span.children.push(child);
      return child;
    },
  };
  return span;
}

describe('RunSpans', () => {
  it('ends a call still running when the run ended as unfinished, without an error', () => {
    const runSpan = fakeSpan();
    const spans = new RunSpans(runSpan);
    const journal = new RunJournal({ observer: spans });
    journal.begin('reports.build', {});
    journal.close();
    spans.end(undefined, undefined);

    expect(runSpan.children).toEqual([
      expect.objectContaining({
        ended: 'ok',
        attributes: expect.objectContaining({
          name: 'codecall call reports.build',
          'codecall.call.outcome': 'unfinished',
        }),
      }),
    ]);
  });

  it('ends a call that was called off once its journal had closed with what the journal says of it', () => {
    const runSpan = fakeSpan();
    const spans = new RunSpans(runSpan);
    const journal = new RunJournal({ observer: spans });
    journal.begin('reports.build', {}, 0);
    journal.begin('reports.send', {}, 1);
    journal.mayEnterTool(1);
    journal.close();
    journal.callOff();
    spans.end(undefined, undefined);

    expect(journal.entriesSoFar()).toMatchObject([{ outcome: 'failure', phase: 'access' }, { outcome: 'unfinished' }]);
    expect(runSpan.children).toMatchObject([
      {
        ended: 'error: failed in the access phase',
        attributes: { 'codecall.call.outcome': 'failure', 'codecall.call.phase': 'access' },
      },
      { ended: 'ok', attributes: { 'codecall.call.outcome': 'unfinished' } },
    ]);
  });

  it('puts the review decision on the run span once a review stage set one, and no run id when none was kept', () => {
    const runSpan = fakeSpan();
    const spans = new RunSpans(runSpan);
    spans.end(
      {
        scriptHash: 'a'.repeat(64),
        status: 'ok',
        startedAt: '2026-11-23T10:00:00.000Z',
        endedAt: '2026-11-23T10:00:00.010Z',
        reviewDecision: 'approved',
        resultBytes: 2,
        journal: [],
      },
      undefined,
    );

    expect(runSpan.attributes).toEqual({
      'codecall.run.status': 'ok',
      'codecall.run.calls': 0,
      'codecall.run.result_bytes': 2,
      'codecall.review.decision': 'approved',
    });
    expect(runSpan.ended).toBe('ok');
  });

  it("puts the review's findings on the run span without suggestions, cutting a long list", () => {
    const runSpan = fakeSpan();
    const finding = { rule: 'fan-out', message: 'm'.repeat(100), suggestion: 'secret value', toolName: 'a' };

    new RunSpans(runSpan).recordFindings(Array.from({ length: 30 }, () => finding));

    expect(runSpan.attributes).toMatchObject({
      'codecall.review.findings.count': 30,
      'codecall.review.findings.rules': 'fan-out',
    });
    const json = runSpan.attributes['codecall.review.findings'] as string;
    expect(json).toHaveLength(2003);
    expect(json.endsWith('...')).toBe(true);
    expect(json).not.toContain('secret value');
  });

  it('ignores the end of a call it never started', () => {
    const runSpan = fakeSpan();
    const spans = new RunSpans(runSpan);
    spans.callEnded({ position: 1, tool: 'a', argumentsHash: '', outcome: 'success', durationMs: 0 });

    expect(runSpan.children).toEqual([]);
  });
});
