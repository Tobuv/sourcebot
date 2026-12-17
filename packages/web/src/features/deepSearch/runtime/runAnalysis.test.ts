import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseArtifactName } from "../artifacts/types";
import { Budget } from "./budget";
import type { RunContext } from "./context";
import { SourceLedger } from "./ledger";
import { ContextTracker } from "./contextTracker";

const mocks = vi.hoisted(() => ({
    search: vi.fn(),
    getFileSource: vi.fn(),
    getRepos: vi.fn(),
    listCommits: vi.fn(),
    saveArtifact: vi.fn(),
    findConversationArtifact: vi.fn(),
    readArtifactContent: vi.fn(),
    listBranches: vi.fn(),
    parseSearchQuery: vi.fn(),
    getQueryRevision: vi.fn(),
    getTargetRepos: vi.fn(),
    runUnindexedPart: vi.fn(),
}));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: { DATA_CACHE_DIR: '/tmp', UNINDEXED_SEARCH_MAX_REPOS: 20 },
}));
vi.mock('@/features/git/listBranchesApi', () => ({
    listBranches: mocks.listBranches,
    DEFAULT_LIST_BRANCHES_LIMIT: 100,
    MAX_LIST_BRANCHES_LIMIT: 500,
}));
vi.mock('./analysisRefSearch', () => ({
    parseSearchQuery: mocks.parseSearchQuery,
    getQueryRevision: mocks.getQueryRevision,
    getTargetRepos: mocks.getTargetRepos,
    runUnindexedPart: mocks.runUnindexedPart,
}));
vi.mock('@/features/search', () => ({ search: mocks.search }));
vi.mock('@/features/git', () => ({ getFileSource: mocks.getFileSource, listCommits: mocks.listCommits }));
vi.mock('@/actions', () => ({ getRepos: mocks.getRepos }));
vi.mock('@/features/codeNav/api', () => ({ findSearchBasedSymbolDefinitions: vi.fn(), findSearchBasedSymbolReferences: vi.fn() }));
vi.mock('../artifacts/artifacts.server', () => ({
    saveArtifact: mocks.saveArtifact,
    findConversationArtifact: mocks.findConversationArtifact,
    readArtifactContent: mocks.readArtifactContent,
}));

const { createAnalysisHost, toMatchLines } = await import('./analysisHost');
const { runAnalysis, readArtifact } = await import('./runAnalysis');
const { assertValidStorageKey } = await import('../artifacts/storage.server');

const createContext = (scopeRepos: string[] = []): RunContext => ({
    questionId: 'q1',
    conversationId: 'c1',
    userId: 'u1',
    orgId: 1,
    scopeRepos,
    models: {} as RunContext['models'],
    abortSignal: new AbortController().signal,
    budget: new Budget({ maxSteps: 100, maxTokens: 1_000_000, maxDurationMs: 600_000, answerThreshold: 0.85 }),
    ledger: new SourceLedger(),
    toolCache: new Map(),
    subagentCalls: { count: 0 },
    contextTracker: new ContextTracker(),
});

const searchResponse = {
    stats: { actualMatchCount: 3, totalMatchCount: 3, crashes: 0 },
    isSearchExhaustive: true,
    files: [{
        repository: 'github.com/acme/app',
        fileName: { text: 'main.go' },
        language: 'Go',
        chunks: [{
            content: 'a := context.TODO()\nb := 1\nc := context.TODO()',
            contentStart: { lineNumber: 10 },
            matchRanges: [{ start: { lineNumber: 10 } }, { start: { lineNumber: 12 } }, { start: { lineNumber: 12 } }],
        }],
    }],
};

beforeEach(() => {
    Object.values(mocks).forEach((mock) => mock.mockReset());
});

describe('parseArtifactName', () => {
    it('accepts plain file names with supported extensions', () => {
        expect(parseArtifactName(' usage.CSV ')).toEqual({ name: 'usage.CSV', mimeType: 'text/csv' });
        expect(parseArtifactName('图表 2024.svg')).toEqual({ name: '图表 2024.svg', mimeType: 'image/svg+xml' });
    });

    it('rejects paths, unsupported types and odd names', () => {
        for (const name of ['../x.csv', 'a/b.csv', 'page.html', 'run.js', 'noext', '.hidden.csv', '', 'a'.repeat(101) + '.csv']) {
            expect(parseArtifactName(name)).toHaveProperty('error');
        }
    });
});

describe('assertValidStorageKey', () => {
    it('only allows simple path segments', () => {
        expect(() => assertValidStorageKey('q1/abc-123')).not.toThrow();
        for (const key of ['../etc/passwd', 'q1/../x', '/abs', 'q1//x', 'q1/x.csv']) {
            expect(() => assertValidStorageKey(key)).toThrow();
        }
    });
});

describe('toMatchLines', () => {
    it('returns each matching line once, in order', () => {
        expect(toMatchLines(searchResponse.files[0].chunks)).toEqual([
            { line: 10, text: 'a := context.TODO()' },
            { line: 12, text: 'c := context.TODO()' },
        ]);
    });
});

describe('createAnalysisHost', () => {
    it('restricts searches to the scope and records them in the sources', async () => {
        mocks.search.mockResolvedValue(searchResponse);
        const ctx = createContext(['github.com/acme/app']);
        const host = createAnalysisHost(ctx, { onArtifact: vi.fn() });

        const files = await host.search(['context.TODO', { limit: 50_000, regex: false }]);

        expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({
            query: '(context.TODO) reposet:github.com/acme/app',
            options: expect.objectContaining({ matches: 10_000, isRegexEnabled: false }),
        }));
        expect(files).toEqual([{ repo: 'github.com/acme/app', path: 'main.go', language: 'Go', matches: expect.any(Array) }]);
        expect(ctx.ledger.entries).toEqual([expect.objectContaining({
            type: 'search', tool: 'run_analysis.search', query: 'context.TODO', resultCount: 3, resultRepos: ['github.com/acme/app'],
        })]);
    });

    it('reports incomplete searches as warnings', async () => {
        mocks.search.mockResolvedValue({ ...searchResponse, stats: { ...searchResponse.stats, totalMatchCount: 12_000 }, isSearchExhaustive: false });
        const onWarning = vi.fn();
        const host = createAnalysisHost(createContext(), { onArtifact: vi.fn(), onWarning });

        await host.search(['context.TODO']);

        expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('returned 3 of 12000 matches'));
    });

    it('collects every match with searchAll, searching per repository when needed', async () => {
        const repoFile = (repo: string) => ({ ...searchResponse.files[0], repository: repo });
        mocks.search.mockImplementation(async ({ query }: { query: string }) => {
            // The whole scope and the batch of both repositories have too many matches.
            if (query.endsWith('reposet:github.com/acme/app,github.com/acme/lib')) {
                return { ...searchResponse, files: [repoFile('github.com/acme/app')], stats: { ...searchResponse.stats, totalMatchCount: 20_000 }, isSearchExhaustive: false };
            }
            if (query.endsWith('reposet:github.com/acme/app')) {
                return { ...searchResponse, files: [repoFile('github.com/acme/app')] };
            }
            return { ...searchResponse, files: [repoFile('github.com/acme/lib')], stats: { ...searchResponse.stats, totalMatchCount: 15_000 }, isSearchExhaustive: false };
        });
        const ctx = createContext(['github.com/acme/app', 'github.com/acme/lib']);
        const onWarning = vi.fn();
        const host = createAnalysisHost(ctx, { onArtifact: vi.fn(), onWarning });

        const result = await host.searchAll(['context.TODO']) as { files: { repo: string }[], complete: boolean, truncatedRepos: unknown[] };

        expect(result.files.map((file) => file.repo).sort()).toEqual(['github.com/acme/app', 'github.com/acme/lib']);
        expect(result.complete).toBe(false);
        expect(result.truncatedRepos).toEqual([{ repo: 'github.com/acme/lib', returned: 2, total: 15_000 }]);
        expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('github.com/acme/lib: 2 of 15000'));
        expect(ctx.ledger.entries).toEqual([expect.objectContaining({ tool: 'run_analysis.searchAll', query: 'context.TODO' })]);
    });

    it('searches a revision in the index where it is indexed and with git elsewhere', async () => {
        mocks.search.mockResolvedValue(searchResponse);
        mocks.parseSearchQuery.mockResolvedValue({ const: true });
        mocks.getQueryRevision.mockReturnValue(undefined);
        mocks.getTargetRepos.mockResolvedValue(['github.com/acme/app', 'github.com/acme/lib']);
        const revisionFilter = { revisions: ['refs/heads/dev', 'refs/tags/dev'], defaultBranchRepos: [] };
        mocks.runUnindexedPart.mockResolvedValue({
            plan: { ref: 'dev', allRepos: false, indexedRepos: ['github.com/acme/app'], revisionFilter, unindexed: [], missingRepos: ['github.com/acme/old'], notSearchedRepos: [] },
            indexedRepos: ['github.com/acme/app'],
            revisionFilter,
            unindexed: {
                files: [{ repo: 'github.com/acme/lib', path: 'lib.go', language: 'Go', matches: [{ line: 3, text: 'context.TODO()' }] }],
                matchCount: 1, totalMatchCount: 1, complete: true, searchedRepos: 1, truncatedRepos: [], timedOutRepos: [], failedRepos: [],
            },
            notes: ['"dev" does not exist in: github.com/acme/old.'],
        });
        const onWarning = vi.fn();
        const ctx = createContext(['github.com/acme/app', 'github.com/acme/lib', 'github.com/acme/old']);
        const host = createAnalysisHost(ctx, { onArtifact: vi.fn(), onWarning });

        const files = await host.search(['context.TODO', { ref: 'dev' }]) as { repo: string }[];

        expect(mocks.runUnindexedPart).toHaveBeenCalledWith(expect.objectContaining({ ref: 'dev', targetRepos: ['github.com/acme/app', 'github.com/acme/lib'] }));
        expect(mocks.search).toHaveBeenCalledWith(expect.objectContaining({
            query: '(context.TODO) reposet:github.com/acme/app',
            revision: revisionFilter,
        }));
        expect(files.map((file) => file.repo)).toEqual(['github.com/acme/app', 'github.com/acme/lib']);
        expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('does not exist in: github.com/acme/old'));
        expect(ctx.ledger.entries).toEqual([expect.objectContaining({ query: 'context.TODO (at dev)', resultCount: 3 })]);
    });

    it('searches as before without a revision', async () => {
        mocks.search.mockResolvedValue(searchResponse);
        const host = createAnalysisHost(createContext(), { onArtifact: vi.fn() });

        await host.search(['context.TODO']);

        expect(mocks.parseSearchQuery).not.toHaveBeenCalled();
        expect(mocks.search).toHaveBeenCalledWith(expect.not.objectContaining({ revision: expect.anything() }));
    });

    it('rejects a ref option that contradicts the rev: of the query', async () => {
        mocks.parseSearchQuery.mockResolvedValue({ const: true });
        mocks.getQueryRevision.mockReturnValue('main');
        const host = createAnalysisHost(createContext(), { onArtifact: vi.fn() });

        await expect(host.search(['foo rev:main', { ref: 'dev' }])).rejects.toThrow('rev:main');
    });

    it('reads files at the default revision of a sub-agent', async () => {
        mocks.getFileSource.mockResolvedValue({ repo: 'github.com/acme/app', path: 'main.go', language: 'Go', source: 'package main' });
        const ctx = { ...createContext(['github.com/acme/app']), defaultRef: 'release/2.3' };
        const host = createAnalysisHost(ctx, { onArtifact: vi.fn() });

        await host.readFile(['github.com/acme/app', 'main.go']);
        await host.readFile(['github.com/acme/app', 'main.go', 'v1.0.0']);

        expect(mocks.getFileSource).toHaveBeenNthCalledWith(1, expect.objectContaining({ ref: 'release/2.3' }), expect.anything());
        expect(mocks.getFileSource).toHaveBeenNthCalledWith(2, expect.objectContaining({ ref: 'v1.0.0' }), expect.anything());
    });

    it('lists the branches and tags of a repository in scope', async () => {
        mocks.listBranches.mockResolvedValue({
            refs: [{ name: 'main', refName: 'refs/heads/main', type: 'branch', commit: 'abc', date: '2026-01-01T00:00:00Z', subject: 'x', isDefault: true, isIndexed: true }],
            totalCount: 3,
        });
        const onWarning = vi.fn();
        const ctx = createContext(['github.com/acme/app']);
        const host = createAnalysisHost(ctx, { onArtifact: vi.fn(), onWarning });

        await expect(host.listBranches(['github.com/acme/secret'])).rejects.toThrow('outside of the search scope');
        const refs = await host.listBranches(['github.com/acme/app', { containsCommit: 'abc', limit: 1 }]);

        expect(mocks.listBranches).toHaveBeenCalledWith(expect.objectContaining({ repo: 'github.com/acme/app', containsCommit: 'abc', limit: 1 }));
        expect(refs).toEqual([{ name: 'main', type: 'branch', commit: 'abc', date: '2026-01-01T00:00:00Z', subject: 'x', isDefault: true, isIndexed: true }]);
        expect(onWarning).toHaveBeenCalledWith(expect.stringContaining('returned 1 of 3'));
    });

    it('refuses repositories outside the scope and records files read', async () => {
        const ctx = createContext(['github.com/acme/app']);
        const host = createAnalysisHost(ctx, { onArtifact: vi.fn() });

        await expect(host.readFile(['github.com/acme/secret', 'x.go'])).rejects.toThrow('outside of the search scope');
        expect(mocks.getFileSource).not.toHaveBeenCalled();

        mocks.getFileSource.mockResolvedValue({ repo: 'github.com/acme/app', path: 'main.go', language: 'Go', source: 'package main' });
        await expect(host.readFile(['github.com/acme/app', 'main.go'])).resolves.toMatchObject({ content: 'package main' });
        expect(ctx.ledger.hasFile('github.com/acme/app', 'main.go')).toBe(true);
    });

    it('only lists indexed repositories in scope', async () => {
        mocks.getRepos.mockResolvedValue([
            { repoName: 'github.com/acme/app', codeHostType: 'github', indexedAt: new Date(), isArchived: false, isFork: false },
            { repoName: 'github.com/acme/secret', codeHostType: 'github', indexedAt: new Date(), isArchived: false, isFork: false },
            { repoName: 'github.com/acme/new', codeHostType: 'github', isArchived: false, isFork: false },
        ]);
        const host = createAnalysisHost(createContext(['github.com/acme/app', 'github.com/acme/new']), { onArtifact: vi.fn() });
        const repos = await host.listRepos([]) as { name: string }[];
        expect(repos.map((repo) => repo.name)).toEqual(['github.com/acme/app']);
    });

    it('validates arguments', async () => {
        const host = createAnalysisHost(createContext(), { onArtifact: vi.fn() });
        await expect(host.search([42])).rejects.toThrow('query must be a non-empty string');
        await expect(host.search(['x', { limit: -1 }])).rejects.toThrow('limit must be a positive number');
        await expect(host.listCommits(['repo', 'not options'])).rejects.toThrow('options must be an object');
    });

    it('writes JSON values as files of the current question', async () => {
        const artifact = { id: 'a1', name: 'data.json', mimeType: 'application/json', size: 10 };
        mocks.saveArtifact.mockResolvedValue(artifact);
        const onArtifact = vi.fn();
        const host = createAnalysisHost(createContext(), { onArtifact });

        await expect(host.writeFile(['data.json', { a: 1 }])).resolves.toEqual(artifact);
        expect(mocks.saveArtifact).toHaveBeenCalledWith({ questionId: 'q1', name: 'data.json', content: '{\n  "a": 1\n}' });
        expect(onArtifact).toHaveBeenCalledWith(artifact);
    });
});

describe('runAnalysis', () => {
    it('runs the code against the host and reports the result, logs and exported files', async () => {
        const artifact = { id: 'a1', name: 'counts.csv', mimeType: 'text/csv', size: 20 };
        const result = await runAnalysis({
            description: 'Count matches',
            code: `
                const files = await sb.search('x');
                console.log('files', files.length);
                await sb.writeFile('counts.csv', 'repo,count');
                return { files: files.length };
            `,
        }, createContext(), (onArtifact) => ({
            search: async () => [{ repo: 'r' }, { repo: 's' }],
            writeFile: async () => {
                onArtifact(artifact);
                return artifact;
            },
        }));

        expect(result.metadata).toMatchObject({
            description: 'Count matches',
            ok: true,
            hostCalls: 2,
            logs: ['files 2'],
            artifacts: [artifact],
        });
        expect(JSON.parse(result.metadata.resultPreview!)).toEqual({ files: 2 });
        expect(result.output).toContain('Result:');
        expect(result.output).toContain('- counts.csv (text/csv, 20 B, id a1)');
    });

    it('reports errors so that the model can fix the code', async () => {
        const result = await runAnalysis({ description: 'Broken', code: 'return undefinedVariable;' }, createContext(), () => ({}));
        expect(result.metadata.ok).toBe(false);
        expect(result.output).toContain('The analysis failed');
        expect(result.output).toContain('undefinedVariable');
    });

    it('points analyses that only read a file or two to read_file', async () => {
        const host = () => ({
            readFile: async () => ({ content: 'a\nb\nc' }),
            search: async () => [],
        });
        const readOnly = await runAnalysis({ description: 'Read', code: "const f = await sb.readFile('r', 'p'); return f.content.split('\\n').slice(1).join('\\n');" }, createContext(), host);
        expect(readOnly.metadata.ok).toBe(true);
        expect(readOnly.output).toContain('use `read_file` instead');

        const manyReads = await runAnalysis({ description: 'Reads', code: "for (const p of ['a', 'b', 'c']) await sb.readFile('r', p); return 1;" }, createContext(), host);
        expect(manyReads.output).not.toContain('read_file');

        const searchAndRead = await runAnalysis({ description: 'Search', code: "await sb.search('x'); await sb.readFile('r', 'p'); return 1;" }, createContext(), host);
        expect(searchAndRead.output).not.toContain('read_file');
    });
});

describe('readArtifact', () => {
    it('reads a file of the conversation and truncates long content', async () => {
        mocks.findConversationArtifact.mockResolvedValue({ id: 'a1', name: 'big.csv', mimeType: 'text/csv', size: 30_000, storageKey: 'q1/x' });
        mocks.readArtifactContent.mockResolvedValue('x'.repeat(30_000));

        const result = await readArtifact({ artifact: 'big.csv' }, createContext());

        expect(mocks.findConversationArtifact).toHaveBeenCalledWith('c1', 'big.csv');
        expect(result.metadata).toEqual({ id: 'a1', name: 'big.csv', mimeType: 'text/csv', size: 30_000, truncated: true });
        expect(result.output).toContain('[Truncated: 10000 more characters.');
    });

    it('fails for unknown files', async () => {
        mocks.findConversationArtifact.mockResolvedValue(null);
        await expect(readArtifact({ artifact: 'nope.csv' }, createContext())).rejects.toThrow('No exported file "nope.csv"');
    });
});
