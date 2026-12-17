import 'server-only';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createLogger, loadConfig, env, SOURCEBOT_VERSION } from '@sourcebot/shared';
import { z } from 'zod';
import {
    findSymbolDefinitionsDefinition,
    findSymbolReferencesDefinition,
    getDiffDefinition,
    listCommitsDefinition,
    listReposDefinition,
    listTreeDefinition,
    searchCommitsDefinition,
    listBranchesDefinition,
    readFileDefinition,
    registerMcpTool,
    grepDefinition,
    ToolContext,
    globDefinition,
} from '../tools';
import type { ToolDefinition } from '../tools/types';
import {
    codeFinderDefinition,
    deepSearchDefinition,
    deepSearchListDefinition,
    deepSearchReadDefinition,
} from '../deepSearch/mcp/tools';
import { getDeepSearchViewerAccess } from '../deepSearch/service';
import { isServiceError } from '@/lib/utils';
import { McpServerVariant, selectMcpTools } from './toolSelection';

const logger = createLogger('mcp-server');

export type { McpServerVariant };

type McpToolEntry = {
    name: string;
    register: (server: McpServer, context: ToolContext) => void;
};

const entry = <TName extends string, TShape extends z.ZodRawShape, TMetadata>(def: ToolDefinition<TName, TShape, TMetadata>): McpToolEntry => ({
    name: def.name,
    register: (server, context) => registerMcpTool(server, def, context),
});

const CODE_TOOLS: McpToolEntry[] = [
    entry(grepDefinition),
    entry(globDefinition),
    entry(getDiffDefinition),
    entry(listCommitsDefinition),
    entry(listReposDefinition),
    entry(readFileDefinition),
    entry(listTreeDefinition),
    entry(searchCommitsDefinition),
    entry(listBranchesDefinition),
    entry(findSymbolDefinitionsDefinition),
    entry(findSymbolReferencesDefinition),
];

const DEEP_SEARCH_TOOLS: McpToolEntry[] = [
    entry(deepSearchDefinition),
    entry(deepSearchReadDefinition),
    entry(deepSearchListDefinition),
    entry(codeFinderDefinition),
];

/** Tool names disabled in the config file (`mcp.tools.disabled`). */
const getDisabledTools = async (): Promise<Set<string>> => {
    if (!env.CONFIG_PATH) {
        return new Set();
    }
    try {
        const config = await loadConfig(env.CONFIG_PATH);
        return new Set(config.mcp?.tools?.disabled ?? []);
    } catch (error) {
        logger.error('Failed to load the disabled MCP tools from the config file', error);
        return new Set();
    }
};

/**
 * Creates an MCP server for the current caller. Must be called within the
 * caller's auth context.
 */
export async function createMcpServer(variant: McpServerVariant = 'all'): Promise<McpServer> {
    const server = new McpServer({
        name: variant === 'deepsearch' ? 'nexuscode-deepsearch-mcp-server' : 'nexuscode-mcp-server',
        version: SOURCEBOT_VERSION,
    });

    const toolContext: ToolContext = {
        source: 'sourcebot-mcp-server',
    }

    const [viewerAccess, disabled] = await Promise.all([getDeepSearchViewerAccess(), getDisabledTools()]);
    const access = !isServiceError(viewerAccess) && viewerAccess.enabled
        ? { read: viewerAccess.read, write: viewerAccess.write }
        : { read: false, write: false };

    const tools = selectMcpTools({ codeTools: CODE_TOOLS, deepSearchTools: DEEP_SEARCH_TOOLS }, variant, access, disabled);
    for (const tool of tools) {
        tool.register(server, toolContext);
    }
    if (tools.length === 0) {
        // The SDK only answers tools/list once a tool is registered; an
        // empty list is clearer to clients than "method not found".
        server.server.registerCapabilities({ tools: {} });
        server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    }

    return server;
}
