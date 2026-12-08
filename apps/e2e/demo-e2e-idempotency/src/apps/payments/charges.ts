import { randomUUID } from '@frontmcp/utils';

let charges = 0;

/** Run one charge: a new id each time, so a replayed result is told apart from a second run. */
export function recordCharge(amount: number, currency: string) {
  charges += 1;
  return { chargeId: randomUUID(), amount, currency, server: process.env['SERVER_NAME'] ?? 'server' };
}

export function chargeCount(): number {
  return charges;
}
