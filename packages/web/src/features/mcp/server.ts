import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SOURCEBOT_VERSION } from '@sourcebot/shared';
import {
    findSymbolDefinitionsDefinition,
    findSymbolReferencesDefinition,
    getDiffDefinition,
    listCommitsDefinition,
    listReposDefinition,
    listTreeDefinition,
    searchCommitsDefinition,
    readFileDefinition,
    registerMcpTool,
    grepDefinition,
    ToolContext,
    globDefinition,
} from '../tools';

export async function createMcpServer(): Promise<McpServer> {
    const server = new McpServer({
        name: 'nexuscode-mcp-server',
        version: SOURCEBOT_VERSION,
    });

    const toolContext: ToolContext = {
        source: 'sourcebot-mcp-server',
    }

    registerMcpTool(server, grepDefinition, toolContext);
    registerMcpTool(server, globDefinition, toolContext);
    registerMcpTool(server, getDiffDefinition, toolContext);
    registerMcpTool(server, listCommitsDefinition, toolContext);
    registerMcpTool(server, listReposDefinition, toolContext);
    registerMcpTool(server, readFileDefinition, toolContext);
    registerMcpTool(server, listTreeDefinition, toolContext);
    registerMcpTool(server, searchCommitsDefinition, toolContext);
    registerMcpTool(server, findSymbolDefinitionsDefinition, toolContext);
    registerMcpTool(server, findSymbolReferencesDefinition, toolContext);

    return server;
}
