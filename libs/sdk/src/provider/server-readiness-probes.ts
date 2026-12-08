import type { HealthProbeDefinition } from '../common/types/options/health/interfaces';

/**
 * The readiness checks of the server's shared providers (`@FrontMcp({ providers })`, built once before any scope): a
 * shared `@Duty` or `@Worker` adds its check here, and every scope's `/readyz` runs it.
 */
export class ServerReadinessProbes {
  private readonly probes: HealthProbeDefinition[] = [];

  /** Add a check; returns a function that removes it. */
  register(probe: HealthProbeDefinition): () => void {
    const registration: HealthProbeDefinition = { name: probe.name, check: () => probe.check() };
    this.probes.push(registration);
    return () => {
      const index = this.probes.indexOf(registration);
      if (index !== -1) this.probes.splice(index, 1);
    };
  }

  /** The checks added and not removed. */
  get list(): readonly HealthProbeDefinition[] {
    return this.probes;
  }
}
