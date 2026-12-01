/** A package the host uses when it is installed (`name`, or any it loads): undefined when it is not. */
export function optionalPackage<T>(load: () => T, name?: string): T | undefined {
  try {
    return load();
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    if (code === 'MODULE_NOT_FOUND' && (!name || String(message).includes(`'${name}`))) return undefined;
    throw error;
  }
}
