import type { Attributes, AttributeValue, HrTime } from '@opentelemetry/api';

/** A value as OTLP/JSON writes it. */
export interface OtlpValue {
  stringValue?: string;
  intValue?: string;
  /** `NaN` and the infinities as text: JSON has no number for them. */
  doubleValue?: number | string;
  boolValue?: boolean;
  arrayValue?: { values: OtlpValue[] };
}

export interface OtlpAttribute {
  key: string;
  value: OtlpValue;
}

const MAX_TEXT_CHARACTERS = 32_768;

/** A text as an export holds it: limited, and without half characters, for which a collector can refuse the export. */
export function otlpText(text: string): string {
  return String(text)
    .slice(0, MAX_TEXT_CHARACTERS)
    .replace(/\p{Surrogate}/gu, '\ufffd');
}

/** Any other value as JSON. */
export function otlpJson(value: unknown): string {
  if (typeof value === 'bigint') return otlpText(String(value));
  try {
    return otlpText(JSON.stringify(value) ?? '');
  } catch {
    return '[not JSON]';
  }
}

/** A number as an integer, unless `String()` can write an exponent for it, which is no 64-bit integer. */
export function otlpNumber(value: number): OtlpValue {
  if (Number.isSafeInteger(value)) return { intValue: String(value) };
  return { doubleValue: Number.isFinite(value) ? value : String(value) };
}

function otlpValue(value: AttributeValue | null | undefined): OtlpValue {
  if (typeof value === 'string') return { stringValue: otlpText(value) };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return otlpNumber(value);
  return Array.isArray(value) ? { arrayValue: { values: value.map(otlpValue) } } : {};
}

export function otlpAttributes(attributes: Attributes = {}): OtlpAttribute[] {
  return Object.entries(attributes).flatMap(([key, value]) =>
    value == null ? [] : [{ key: otlpText(key), value: otlpValue(value) }],
  );
}

/** A time in nanoseconds, more than a number holds exactly. */
export function otlpTime([seconds, nanoseconds]: HrTime): string {
  return String(BigInt(seconds) * 1_000_000_000n + BigInt(nanoseconds));
}
