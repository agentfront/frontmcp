import { brandFrontMcpError, FRONTMCP_ERROR_BRAND, isFrontMcpError } from './error-brand';

describe('the FrontMCP error brand', () => {
  class BrandedError extends Error {
    readonly code = 'BRANDED';
  }
  brandFrontMcpError(BrandedError);
  class SubError extends BrandedError {}

  it("is Symbol.for('frontmcp.error'), shared by every copy of every package", () => {
    expect(FRONTMCP_ERROR_BRAND).toBe(Symbol.for('frontmcp.error'));
  });

  it('marks instances of a branded class and its subclasses', () => {
    expect(isFrontMcpError(new BrandedError('x'))).toBe(true);
    expect(isFrontMcpError(new SubError('x'))).toBe(true);
  });

  it('recognises an error of another copy: any object carrying the brand and a string code', () => {
    class OtherCopyError extends Error {
      readonly code = 'OTHER';
    }
    Object.defineProperty(OtherCopyError.prototype, Symbol.for('frontmcp.error'), { value: true });

    expect(isFrontMcpError(new OtherCopyError('x'))).toBe(true);
  });

  it('needs both the brand and a string code', () => {
    expect(isFrontMcpError(Object.assign(new Error('x'), { code: 'LOOKS_LIKE_ONE' }))).toBe(false);
    expect(isFrontMcpError(Object.assign(new BrandedError('x'), { code: 42 }))).toBe(false);
    expect(isFrontMcpError(null)).toBe(false);
    expect(isFrontMcpError('BRANDED')).toBe(false);
  });

  it('cannot be removed from a branded class', () => {
    expect(() => {
      'use strict';
      delete (BrandedError.prototype as unknown as Record<symbol, unknown>)[FRONTMCP_ERROR_BRAND];
    }).toThrow(TypeError);
  });
});
