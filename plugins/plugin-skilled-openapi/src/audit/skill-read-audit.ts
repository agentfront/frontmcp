import { BundleStore, SkillAuditWriterToken, type SkillAuditWriter } from '@frontmcp/adapters/skills';
import { type FrontMcpLogger, type ToolContext } from '@frontmcp/sdk';

/** Writes the audit records of `search_skill` and `load_skill` when `skillsConfig.audit` is on; detached, never failing the call. */
export class SkillReadAudit {
  private constructor(
    private readonly writer: SkillAuditWriter,
    private readonly base: { subject: string; bundleId: string; bundleVersion: string },
    private readonly logger: FrontMcpLogger,
  ) {}

  static of(ctx: ToolContext, logger: FrontMcpLogger): SkillReadAudit | undefined {
    const writer = ctx.tryGet<SkillAuditWriter>(SkillAuditWriterToken);
    if (!writer) return undefined;
    const bundle = ctx.get(BundleStore).current();
    return new SkillReadAudit(
      writer,
      {
        subject: ctx.authInfo?.user?.sub ?? 'anonymous',
        bundleId: bundle?.bundleId ?? '',
        bundleVersion: bundle?.version ?? '',
      },
      logger,
    );
  }

  search(input: unknown, resultSkillIds: readonly string[]): void {
    this.detach(this.writer.writeSkillSearch({ ...this.base, input }, resultSkillIds), 'skill-search');
  }

  /** A skill returned, with the bundle version it was loaded from when it carries one. */
  load(input: unknown, skillId: string, bundleVersion?: string): void {
    const bundle = { ...this.base, bundleVersion: bundleVersion ?? this.base.bundleVersion };
    this.detach(this.writer.writeSkillLoad({ ...bundle, input, skillId }), 'skill-load');
  }

  private detach(write: Promise<void>, phase: string): void {
    write.catch((error: unknown) =>
      this.logger.warn(
        `[skill-audit] ${phase} write failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}
