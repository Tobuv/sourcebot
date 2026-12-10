import { describe, expect, test } from 'vitest';
import { McpServerVariant, selectMcpTools as select } from './toolSelection';

const DEEP_SEARCH = ['deepsearch', 'deepsearch_read', 'deepsearch_list', 'code_finder'];
const toTools = (list: string[]) => list.map((name) => ({ name }));
const selectMcpTools = (variant: McpServerVariant, access: { read: boolean, write: boolean }, disabled: Set<string>) =>
    select({ codeTools: toTools(['grep', 'read_file']), deepSearchTools: toTools(DEEP_SEARCH) }, variant, access, disabled);
const names = (tools: { name: string }[]) => tools.map((tool) => tool.name);

describe('selectMcpTools', () => {
    test('serves code tools and Deep Search tools on the main endpoint', () => {
        const tools = names(selectMcpTools('all', { read: true, write: true }, new Set()));
        expect(tools).toEqual(expect.arrayContaining(['grep', 'read_file', ...DEEP_SEARCH]));
    });

    test('serves only Deep Search tools on the dedicated endpoint', () => {
        expect(names(selectMcpTools('deepsearch', { read: true, write: true }, new Set()))).toEqual(DEEP_SEARCH);
    });

    test('hides tools that run research without write access', () => {
        expect(names(selectMcpTools('deepsearch', { read: true, write: false }, new Set()))).toEqual(['deepsearch_read', 'deepsearch_list']);
    });

    test('hides every Deep Search tool without read access', () => {
        const tools = names(selectMcpTools('all', { read: false, write: false }, new Set()));
        expect(tools).toContain('grep');
        expect(tools.some((name) => DEEP_SEARCH.includes(name))).toBe(false);
        expect(selectMcpTools('deepsearch', { read: false, write: false }, new Set())).toEqual([]);
    });

    test('hides disabled tools', () => {
        const tools = names(selectMcpTools('all', { read: true, write: true }, new Set(['grep', 'code_finder'])));
        expect(tools).not.toContain('grep');
        expect(tools).not.toContain('code_finder');
        expect(tools).toContain('deepsearch');
    });
});
