// Trims esbuild's CommonJS interop in a built file (#948): node scripts/cjs-interop-in-place.mjs <file.js>...
// - an entry exports its namespace object itself instead of a copy, which costs a getter per export at load;
// - `__toESM` hands back a module flagged `__esModule` itself, whose view would only copy its properties into getters,
//   and builds one view per other required module, where it built one per importing module.
// esbuild's `lineLimit` breaks lines between tokens and inside strings (a backslash, then the break), so each helper
// is found with either allowed between any two of its characters.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const COPIED_EXPORTS = /\bmodule\.exports\n?=\n?__toCommonJS\n?\(\n?([\w$]+)\n?\)\n?;/;
const TO_ESM =
  'var __toESM=(mod,isNodeMode,target)=>(target=mod!=null?__create(__getProtoOf(mod)):{},__copyProps(isNodeMode||!mod||!mod.__esModule?__defProp(target,"default",{value:mod,enumerable:true}):target,mod));';
const SHARED_TO_ESM =
  'var __esmViews=new WeakMap;var __toESM=(mod,isNodeMode,target)=>{if(mod==null||typeof mod!=="object"&&typeof mod!=="function")return(target={},__copyProps(__defProp(target,"default",{value:mod,enumerable:true}),mod));if(!isNodeMode&&mod.__esModule)return mod;let views=__esmViews.get(mod);if(!views)__esmViews.set(mod,views=[]);return views[isNodeMode?1:0]??=(target=__create(__getProtoOf(mod)),__copyProps(isNodeMode||!mod.__esModule?__defProp(target,"default",{value:mod,enumerable:true}):target,mod))};';

/** `text` as a pattern that also matches it with a line break, or a string's line continuation, between two characters. */
function acrossLines(text) {
  return new RegExp([...text].map((char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(?:\\\\?\n)?'));
}

const TO_ESM_ACROSS_LINES = acrossLines(TO_ESM);
const REWRITTEN = /\bmodule\.exports=__defProp\([\w$]+,"__esModule",\{value:true\}\);|\bvar __esmViews=new WeakMap;/;

export function exportInPlace(source) {
  const match = COPIED_EXPORTS.exec(source);
  if (!match) return undefined;
  return source.replace(COPIED_EXPORTS, `module.exports=__defProp(${match[1]},"__esModule",{value:true});`);
}

export function shareInteropViews(source) {
  return TO_ESM_ACROSS_LINES.test(source) ? source.replace(TO_ESM_ACROSS_LINES, () => SHARED_TO_ESM) : undefined;
}

/** Whether a build step already rewrote `source`, as when a build runs again on an existing dist. */
export function isRewritten(source) {
  return REWRITTEN.test(source);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const file of process.argv.slice(2)) {
    const source = readFileSync(file, 'utf8');
    const inPlace = exportInPlace(source) ?? source;
    const rewritten = shareInteropViews(inPlace) ?? inPlace;
    if (rewritten !== source) writeFileSync(file, rewritten);
    else if (!isRewritten(source)) throw new Error(`${file} has neither esbuild interop helper to rewrite`);
  }
}
