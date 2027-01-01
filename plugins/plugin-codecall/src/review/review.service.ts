import type { ReviewerTool } from '@enclave-vm/core/worker';

import { Provider, ProviderScope } from '@frontmcp/sdk';
import { canonicalJson, sha256Hex } from '@frontmcp/utils';

import type { CodeCallReviewOptions } from '../codecall.types';
import { SANDBOX_DEFAULTS } from '../sandbox-defaults';
import { loadWorkerEntry } from '../services/runtime/interpreter.runtime';
import type { CodeCallPreReviewer } from './run-review';

/** Enclave's reviewer factories. */
export interface EnclaveReviewerFactories {
  functionReviewer: typeof import('@enclave-vm/core/worker').functionReviewer;
  providerReviewer: typeof import('@enclave-vm/core/worker').providerReviewer;
}

export type EnclaveReviewerLoader = () => Promise<EnclaveReviewerFactories>;

/** From the worker entry, on either runtime: both entries recognize a `ReviewerError` from the other. */
const loadReviewerFactories: EnclaveReviewerLoader = async () =>
  (await loadWorkerEntry()) as unknown as EnclaveReviewerFactories;

/** The version of the review policy an approval is bound to: the options that decide, never the API key. */
function policyVersionOf(options: CodeCallReviewOptions): string {
  const { rules, provider, reviewer, policy, policyVersion } = options;
  return sha256Hex(
    canonicalJson({
      rules,
      model: provider?.model ?? null,
      baseUrl: provider?.baseUrl ?? null,
      reviewer: reviewer !== undefined,
      policy: policy ?? null,
      policyVersion: policyVersion ?? null,
    }),
  );
}

/** For how many lists of tools the reviewers are kept: callers are offered different ones. */
const MAX_KEPT_REVIEWERS = 32;

/** The server's `review` options, and the reviewers they configure, made once for each list of tools. */
@Provider({
  name: 'codecall:review',
  description: "Reviews CodeCall scripts and calls with the server's rules and reviewers",
  scope: ProviderScope.GLOBAL,
})
export default class CodeCallReviewService {
  readonly policyVersion: string;
  private readonly kept = new Map<string, Promise<readonly CodeCallPreReviewer[]>>();

  constructor(
    readonly options: CodeCallReviewOptions,
    private readonly loadFactories: EnclaveReviewerLoader = loadReviewerFactories,
  ) {
    this.policyVersion = policyVersionOf(options);
  }

  /** Whether the server configured a provider or a function reviewer. */
  get hasReviewers(): boolean {
    return this.options.provider !== undefined || this.options.reviewer !== undefined;
  }

  /** The provider and function reviewers for the tools a script may call, which they read as untrusted data. */
  reviewersFor(tools: readonly ReviewerTool[]): Promise<readonly CodeCallPreReviewer[]> {
    const signature = sha256Hex(canonicalJson(tools));
    const reviewers = this.kept.get(signature) ?? this.createReviewers(tools);
    // Last used, last dropped
    this.kept.delete(signature);
    this.kept.set(signature, reviewers);
    if (this.kept.size > MAX_KEPT_REVIEWERS) this.kept.delete(this.kept.keys().next().value as string);
    return reviewers;
  }

  private async createReviewers(tools: readonly ReviewerTool[]): Promise<readonly CodeCallPreReviewer[]> {
    const { provider, reviewer, policy = '' } = this.options;
    const { functionReviewer, providerReviewer } = await this.loadFactories();
    const reviewers: CodeCallPreReviewer[] = [];
    const { reviewerTimeoutMs: timeoutMs, reviewerCache: cache, reviewProviderBaseUrl } = SANDBOX_DEFAULTS;
    if (reviewer) reviewers.push(functionReviewer(reviewer, { policy, tools, timeoutMs, cache }));
    if (provider) {
      reviewers.push(
        providerReviewer({
          ...provider,
          baseUrl: provider.baseUrl ?? reviewProviderBaseUrl,
          timeoutMs: provider.timeoutMs ?? timeoutMs,
          cache,
          policy,
          tools,
        }),
      );
    }
    return reviewers;
  }
}
