import { PublicMcpError } from './mcp.error';

/**
 * Thrown at startup when entries declare metadata that only a plugin enforces (such as `approval`
 * or `featureFlag`) and no plugin that enforces it reaches them, so the field would silently do
 * nothing.
 */
export class UnenforcedMetadataError extends PublicMcpError {
  /**
   * One line per entry and field, e.g. `Tool "wipe_disk" declares 'approval' (enforced by …)`; it names the flows a
   * plugin leaves out when its hooks cover only some of those that serve the entry.
   */
  readonly errors: string[];
  readonly suggestion: string;

  constructor(problems: string[]) {
    const shown = problems.slice(0, 5).join('; ');
    const suffix = problems.length > 5 ? `; and ${problems.length - 5} more` : '';
    super(
      `Unenforced metadata: ${shown}${suffix}. No installed plugin that enforces these fields covers ` +
        `the entries on every flow that serves them, so the fields would not protect them.`,
      'UNENFORCED_METADATA',
      500,
    );
    this.errors = problems;
    this.suggestion =
      'Install the plugin that enforces each field, on the server (@FrontMcp({ plugins })) or on an app of the ' +
      'same server, or remove the field from the entry. Tools declared inside an @Agent are enforced only by ' +
      'plugins installed on that agent. A plugin of your own needs a hook on each flow the entry is served by. The ' +
      'approval and feature flag plugins gate no job and no workflow: give those `permissions`.';
  }

  override getPublicMessage(): string {
    return `${this.message}\n\nTo fix this issue:\n${this.suggestion}`;
  }
}

/** Thrown at startup when a server installs twice a plugin that can be installed once per server (`@Plugin({ oncePerServer })`). */
export class DuplicatePluginError extends PublicMcpError {
  /** Whether one app installs it twice, so that the server cannot start or load that app before its code changes. */
  readonly isBySameApp: boolean;

  /** `installers` names what installs it, first the one that has it: `app "billing"`, or `the server`. */
  constructor(
    readonly pluginName: string,
    reason: string,
    installers?: readonly [holder: string, refused: string],
  ) {
    const [holder, refused] = installers ?? [];
    const by = holder === refused ? `twice by ${holder}` : `by ${holder} and by ${refused}`;
    super(
      `Plugin "${pluginName}" can be installed once per server, and this server installs it twice. ${reason}${holder ? ` It is installed ${by}.` : ''}`,
      'DUPLICATE_PLUGIN',
      500,
    );
    this.isBySameApp = holder !== undefined && holder === refused;
  }
}

/** Thrown at startup when one plugins list names a plugin twice, which would install only its last entry. */
export class DuplicatePluginEntryError extends PublicMcpError {
  constructor(pluginName: string, listName: string, firstEntry: number, secondEntry: number) {
    super(
      `Plugin "${pluginName}" is listed twice in ${listName} (entries ${firstEntry} and ${secondEntry}), and only ` +
        'one entry could be installed. List it once, with all its options in that entry, or install the other ' +
        'configuration on an @App of its own.',
      'DUPLICATE_PLUGIN_ENTRY',
      500,
    );
  }
}

/** Thrown at startup when a server option installs a plugin that the server's plugins list names too. */
export class PluginConfiguredTwiceError extends PublicMcpError {
  constructor(pluginClassName: string, serverOption: string) {
    super(
      `${pluginClassName} is configured twice: by @FrontMcp({ ${serverOption} }) and by an ${pluginClassName} entry ` +
        `in @FrontMcp({ plugins }). Configure it in one place: move the entry's options to ${serverOption} and ` +
        `remove the entry, or remove ${serverOption}.`,
      'PLUGIN_CONFIGURED_TWICE',
      500,
    );
  }
}
