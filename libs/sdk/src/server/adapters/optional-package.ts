/** A package the host uses when it is installed: undefined when `names` (any module when empty) is what is missing. */
export function optionalPackage<T>(load: () => T, names: readonly string[] = []): T | undefined {
  try {
    return load();
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (code === 'MODULE_NOT_FOUND' && (names.length === 0 || names.some((name) => missesModule(message, name)))) {
      return undefined;
    }
    throw error;
  }
}

/** Whether Node's "Cannot find module" message names the package `name` or a file of it. */
function missesModule(message: unknown, name: string): boolean {
  const text = String(message);
  return text.includes(`'${name}'`) || text.includes(`'${name}/`);
}
