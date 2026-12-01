/** The part of js-yaml (which ships no types) the CLI uses. */
declare module 'js-yaml' {
  export function load(text: string): unknown;
}
