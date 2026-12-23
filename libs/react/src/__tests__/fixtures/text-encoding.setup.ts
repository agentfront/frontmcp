// jsdom leaves out TextEncoder and TextDecoder, which every browser has and `@frontmcp/utils` uses when it loads.
import { TextDecoder, TextEncoder } from 'node:util';

Object.assign(globalThis, { TextDecoder, TextEncoder });
