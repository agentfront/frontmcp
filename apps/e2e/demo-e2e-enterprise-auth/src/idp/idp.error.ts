/** A refusal the provider answers as an OAuth error (RFC 6749, section 5.2). */
export class IdpError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(`${error}: ${description}`);
    this.name = 'IdpError';
  }
}
