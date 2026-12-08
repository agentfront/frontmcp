/** The shapes the config and app metadata schemas are built from, for the parsers that build only the keys a value sets (#948). */
export const parseShapes: {
  config?: {
    base: Readonly<Record<string, unknown>>;
    multiApp: Readonly<Record<string, unknown>>;
    splitByApp: Readonly<Record<string, unknown>>;
    transform: (value: never) => unknown;
  };
  app?: Readonly<Record<string, unknown>>;
  tool?: Readonly<Record<string, unknown>>;
  http?: Readonly<Record<string, unknown>>;
  transport?: Readonly<Record<string, unknown>>;
} = {};
