import {
    findSymbolDefinitionsDefinition,
    findSymbolReferencesDefinition,
    getDiffDefinition,
    globDefinition,
    grepDefinition,
    listCommitsDefinition,
    listReposDefinition,
    listTreeDefinition,
    readFileDefinition,
    searchCommitsDefinition,
    listBranchesDefinition,
} from "@/features/tools";
import type { ToolContext } from "@/features/tools/types";
import { DEEPSEARCH_AGENT_SOURCE } from "../constants";
import type { RunContext } from "./context";
import { toDeepSearchTool } from "./toolMiddleware";

/**
 * The code tools available to the Deep Search agent, wrapped with the
 * Deep Search middleware. Tool names match the chat agent's so that the
 * existing tool UI components can render them.
 */
export const createCodeTools = (ctx: RunContext) => {
    const toolContext: ToolContext = {
        source: DEEPSEARCH_AGENT_SOURCE,
        selectedRepos: ctx.scopeRepos,
    };

    return {
        [readFileDefinition.name]: toDeepSearchTool(readFileDefinition, toolContext, ctx),
        [listCommitsDefinition.name]: toDeepSearchTool(listCommitsDefinition, toolContext, ctx),
        [listReposDefinition.name]: toDeepSearchTool(listReposDefinition, toolContext, ctx),
        [getDiffDefinition.name]: toDeepSearchTool(getDiffDefinition, toolContext, ctx),
        [grepDefinition.name]: toDeepSearchTool(grepDefinition, toolContext, ctx),
        [globDefinition.name]: toDeepSearchTool(globDefinition, toolContext, ctx),
        [findSymbolReferencesDefinition.name]: toDeepSearchTool(findSymbolReferencesDefinition, toolContext, ctx),
        [findSymbolDefinitionsDefinition.name]: toDeepSearchTool(findSymbolDefinitionsDefinition, toolContext, ctx),
        [listTreeDefinition.name]: toDeepSearchTool(listTreeDefinition, toolContext, ctx),
        [searchCommitsDefinition.name]: toDeepSearchTool(searchCommitsDefinition, toolContext, ctx),
        [listBranchesDefinition.name]: toDeepSearchTool(listBranchesDefinition, toolContext, ctx),
    };
};

/** Read-only code tools available to sub-agents. */
export const createReadOnlyCodeTools = (ctx: RunContext) => {
    const all = createCodeTools(ctx);
    return {
        grep: all.grep,
        glob: all.glob,
        list_tree: all.list_tree,
        read_file: all.read_file,
        find_symbol_definitions: all.find_symbol_definitions,
        find_symbol_references: all.find_symbol_references,
        list_branches: all.list_branches,
    };
};
