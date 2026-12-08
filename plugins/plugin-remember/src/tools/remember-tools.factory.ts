import { Tool, type ToolType } from '@frontmcp/sdk';

import ForgetTool, { forgetToolMetadata } from './forget.tool';
import ListMemoriesTool, { listMemoriesToolMetadata } from './list-memories.tool';
import RecallTool, { recallToolMetadata } from './recall.tool';
import RememberThisTool, { rememberThisToolMetadata } from './remember-this.tool';
import { rememberToolNames } from './remember-tool-names';
import SearchMemoriesTool, { searchMemoriesToolMetadata } from './search-memories.tool';

/**
 * The memory tools under `prefix`, with `search_memories` when `semantic` recall is on. With no prefix they are the tool classes themselves; with one
 * they are subclasses registered under the prefixed names, whose descriptions name the prefixed
 * siblings (a model told to call `recall` when only `memory_recall` exists would not find it).
 */
export function createRememberTools(prefix = '', semantic = false): ToolType[] {
  if (!prefix) {
    return [RememberThisTool, RecallTool, ForgetTool, ListMemoriesTool, ...(semantic ? [SearchMemoriesTool] : [])];
  }

  const names = rememberToolNames(prefix);

  @Tool(rememberThisToolMetadata(names))
  class PrefixedRememberThisTool extends RememberThisTool {}

  @Tool(recallToolMetadata(names))
  class PrefixedRecallTool extends RecallTool {}

  @Tool(forgetToolMetadata(names))
  class PrefixedForgetTool extends ForgetTool {}

  @Tool(listMemoriesToolMetadata(names))
  class PrefixedListMemoriesTool extends ListMemoriesTool {}

  @Tool(searchMemoriesToolMetadata(names))
  class PrefixedSearchMemoriesTool extends SearchMemoriesTool {}

  return [
    PrefixedRememberThisTool,
    PrefixedRecallTool,
    PrefixedForgetTool,
    PrefixedListMemoriesTool,
    ...(semantic ? [PrefixedSearchMemoriesTool] : []),
  ];
}
