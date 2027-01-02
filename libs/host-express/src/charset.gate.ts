import express from 'express';

import { hostKit } from '@frontmcp/sdk';

const { charsetGate } = hostKit();

/** The error body-parser refuses a charset with, so an error handler sees one kind whichever of the two refuses. */
class UnsupportedMediaTypeError extends Error {
  static {
    const shared = { name: 'UnsupportedMediaTypeError', expose: true, status: 415, statusCode: 415 };
    for (const [key, value] of Object.entries(shared)) {
      Object.defineProperty(this.prototype, key, { value, writable: true, configurable: true });
    }
  }

  constructor(refusal: Error & { charset?: string; type?: string }) {
    super(refusal.message);
    const { message, charset, type } = refusal;
    Object.defineProperty(this, 'message', { value: message, enumerable: true, writable: true, configurable: true });
    Object.assign(this, { charset, type });
  }
}

/** Refuses a JSON or form body in a charset other than UTF-8 with 415, before body-parser reads it. */
export const expressCharsetGate: express.RequestHandler = (req, res, next) =>
  charsetGate(req, res, (refusal) => next(refusal && new UnsupportedMediaTypeError(refusal as Error)));
