import { areBytesAccepted, isAccepted, isDeclaredTypeAccepted, sniffMediaType } from '../file-type';

const bytes = (text: string) => new TextEncoder().encode(text);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

describe('file types', () => {
  it('names the type a signature carries', () => {
    expect(sniffMediaType(bytes('%PDF-1.7'))).toBe('application/pdf');
    expect(sniffMediaType(PNG)).toBe('image/png');
    expect(sniffMediaType(bytes('a,b\n1,2'))).toBeUndefined();
  });

  it('matches media types, wildcards and extensions', () => {
    expect(isAccepted(['image/*'], 'image/png')).toBe(true);
    expect(isAccepted(['application/pdf'], 'application/pdf; charset=binary')).toBe(true);
    expect(isAccepted(['.csv'], 'text/plain', 'data.CSV')).toBe(true);
    expect(isAccepted(['application/pdf'], 'image/png')).toBe(false);
    expect(isAccepted(undefined, 'anything/else')).toBe(true);
  });

  it('lets a generic declared type pass before the bytes arrive, when the name agrees', () => {
    expect(isDeclaredTypeAccepted(['application/pdf'], 'application/octet-stream', 'a.pdf')).toBe(true);
    expect(isDeclaredTypeAccepted(['text/csv'], 'text/plain', 'rows.csv')).toBe(true);
    expect(isDeclaredTypeAccepted(['application/pdf'], 'application/octet-stream', 'a.png')).toBe(false);
    expect(isDeclaredTypeAccepted(['application/pdf'], 'image/png', 'a.png')).toBe(false);
  });

  it('checks the bytes: their signature wins, and a type with a signature needs it', () => {
    expect(areBytesAccepted(['application/pdf'], bytes('%PDF-1.7'), 'application/octet-stream', 'x')).toBe(true);
    expect(areBytesAccepted(['application/pdf'], PNG, 'application/pdf', 'x.pdf')).toBe(false);
    expect(areBytesAccepted(['application/pdf'], bytes('not a pdf'), 'application/pdf', 'x.pdf')).toBe(false);
    expect(areBytesAccepted(['text/csv'], bytes('a,b'), 'application/octet-stream', 'x.csv')).toBe(true);
    expect(areBytesAccepted(['text/csv'], bytes('a,b'), 'application/octet-stream', 'x')).toBe(false);
    expect(areBytesAccepted(['*/*'], PNG, 'image/png')).toBe(true);
  });
});
