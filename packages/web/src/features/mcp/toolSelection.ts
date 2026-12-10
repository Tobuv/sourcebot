/**
 * `all`: every tool (served at `/api/mcp`).
 * `deepsearch`: only the Deep Search tools (served at `/api/mcp/deepsearch`).
 */
export type McpServerVariant = 'all' | 'deepsearch';

/** Deep Search tools that only read conversations. */
export const DEEP_SEARCH_READ_TOOL_NAMES = ['deepsearch_read', 'deepsearch_list'];
/** Deep Search tools that run research and count towards usage. */
export const DEEP_SEARCH_WRITE_TOOL_NAMES = ['deepsearch', 'code_finder'];

/**
 * Selects the tools a caller may use: Deep Search tools are only listed when
 * the caller may use them (read tools with read access, tools that run
 * research with write access), and tools disabled in the config are never
 * listed. Each tool still checks access when it is called.
 */
export const selectMcpTools = <T extends { name: string }>(
    { codeTools, deepSearchTools }: { codeTools: T[], deepSearchTools: T[] },
    variant: McpServerVariant,
    access: { read: boolean, write: boolean },
    disabled: Set<string>,
): T[] => {
    const allowedDeepSearch = deepSearchTools.filter((tool) =>
        DEEP_SEARCH_WRITE_TOOL_NAMES.includes(tool.name) ? access.write
            : DEEP_SEARCH_READ_TOOL_NAMES.includes(tool.name) ? access.read
                : false);
    const tools = variant === 'deepsearch' ? allowedDeepSearch : [...codeTools, ...allowedDeepSearch];
    return tools.filter((tool) => !disabled.has(tool.name));
};
