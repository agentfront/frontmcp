/** The JWT claim for a subject identifier (RFC 9493 §4.1). */
export const SUBJECT_ID_CLAIM = 'sub_id';

/** A subject identifier of the `iss_sub` format (RFC 9493 §3.2.3): the issuer that named a subject, and the subject. */
export interface IssuerSubjectIdentifier {
  format: 'iss_sub';
  iss: string;
  sub: string;
}

/** The `sub_id` value naming `sub` with the issuer that named it. */
export function issuerSubjectIdentifier(iss: string, sub: string): IssuerSubjectIdentifier {
  return { format: 'iss_sub', iss, sub };
}

/** The issuer a token's `iss_sub` `sub_id` names for the token's own `sub` (RFC 9493 §4.1); undefined otherwise. */
export function subjectIdIssuerOf(claims: Readonly<Record<string, unknown>>): string | undefined {
  const identifier = claims[SUBJECT_ID_CLAIM];
  if (identifier === null || typeof identifier !== 'object') return undefined;
  const { format, iss, sub } = identifier as Record<string, unknown>;
  if (format !== 'iss_sub' || typeof iss !== 'string' || iss === '') return undefined;
  if (typeof sub !== 'string' || sub !== claims['sub']) return undefined;
  return iss;
}

/** A subject identifier of the `opaque` format (RFC 9493 §3.2.4): a subject this server named itself. */
export interface OpaqueSubjectIdentifier {
  format: 'opaque';
  id: string;
}

/** The `sub_id` value naming `sub` as a subject this server named, with no upstream issuer. */
export function serverSubjectIdentifier(sub: string): OpaqueSubjectIdentifier {
  return { format: 'opaque', id: sub };
}

/** Who a token's `sub_id` says named its own `sub`: an upstream issuer, or this server; undefined without one. */
export function subjectIdOriginOf(claims: Readonly<Record<string, unknown>>): 'issuer' | 'server' | undefined {
  if (subjectIdIssuerOf(claims) !== undefined) return 'issuer';
  const identifier = claims[SUBJECT_ID_CLAIM];
  if (identifier === null || typeof identifier !== 'object') return undefined;
  const { format, id } = identifier as Record<string, unknown>;
  const namesOwnSub = format === 'opaque' && typeof id === 'string' && id === claims['sub'];
  return namesOwnSub ? 'server' : undefined;
}
