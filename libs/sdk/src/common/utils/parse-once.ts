// A decorator parses its metadata once: zod would compile a fast path for each object schema it parses (#948)
export const PARSE_ONCE = { jitless: true } as const;
