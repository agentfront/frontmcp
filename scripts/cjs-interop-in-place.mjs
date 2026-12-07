// Trims esbuild's CommonJS interop in a built file (#948): node scripts/cjs-interop-in-place.mjs <file.js>...
// - an entry exports its namespace object itself instead of a copy, which costs a getter per export at load;
// - `__toESM` hands back a module flagged `__esModule` itself, whose view would only copy its properties into getters,
//   and builds one view per other required module, where it built one per importing module.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const COPIED_EXPORTS = /\bmodule\.exports=__toCommonJS\(([\w$]+)\);/;
const TO_ESM =
  'var __toESM=(mod,isNodeMode,target)=>(target=mod!=null?__create(__getProtoOf(mod)):{},__copyProps(isNodeMode||!mod||!mod.__esModule?__defProp(target,"default",{value:mod,enumerable:true}):target,mod));';
const SHARED_TO_ESM =
  'var __esmViews=new WeakMap;var __toESM=(mod,isNodeMode,target)=>{if(mod==null||typeof mod!=="object"&&typeof mod!=="function")return(target={},__copyProps(__defProp(target,"default",{value:mod,enumerable:true}),mod));if(!isNodeMode&&mod.__esModule)return mod;let views=__esmViews.get(mod);if(!views)__esmViews.set(mod,views=[]);return views[isNodeMode?1:0]??=(target=__create(__getProtoOf(mod)),__copyProps(isNodeMode||!mod.__esModule?__defProp(target,"default",{value:mod,enumerable:true}):target,mod))};';

export function exportInPlace(source) {
  const match = COPIED_EXPORTS.exec(source);
  if (!match) return undefined;
  return source.replace(COPIED_EXPORTS, `module.exports=__defProp(${match[1]},"__esModule",{value:true});`);
}

export function shareInteropViews(source) {
  return source.includes(TO_ESM) ? source.replace(TO_ESM, SHARED_TO_ESM) : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const file of process.argv.slice(2)) {
    const source = readFileSync(file, 'utf8');
    const inPlace = exportInPlace(source) ?? source;
    const rewritten = shareInteropViews(inPlace) ?? inPlace;
    if (rewritten === source) throw new Error(`${file} has neither esbuild interop helper to rewrite`);
    writeFileSync(file, rewritten);
  }
}
