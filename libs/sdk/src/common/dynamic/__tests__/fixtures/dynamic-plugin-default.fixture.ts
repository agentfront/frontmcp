import { DynamicPlugin, type PluginType } from '../../../../index';

// A plugin that takes no options names no type arguments.
export class AuditPlugin extends DynamicPlugin {}

export const audit: PluginType = AuditPlugin.init();

// Naming them still works as before.
export class TaggedPlugin extends DynamicPlugin<{ tag: string }> {}

export const tagged: PluginType = TaggedPlugin.init({ tag: 'a' });
