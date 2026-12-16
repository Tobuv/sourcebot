import { beforeEach, describe, expect, test, vi } from 'vitest';
import { buildSystemPrompt } from '../runtime/promptBuilder';
import { loadAgentContext } from './context.server';
import { getGlobalGuidance, getGlobalGuidanceConfig } from './guidance.server';
import type { LoadedSource } from './sources.server';

const mocks = vi.hoisted(() => ({
    loadConfig: vi.fn(),
    findMany: vi.fn(),
    loadGuidanceSource: vi.fn(),
    env: { CONFIG_PATH: '/config.json' as string | undefined },
}));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: mocks.env,
    loadConfig: mocks.loadConfig,
}));
vi.mock('@/prisma', () => ({ __unsafePrisma: { deepSearchGuidance: { findMany: mocks.findMany } } }));
vi.mock('./sources.server', () => ({ loadGuidanceSource: mocks.loadGuidanceSource }));

const storedSkill = (name: string, scope: 'WORKSPACE' | 'PERSONAL', overrides: Record<string, unknown> = {}) => ({
    id: `${scope}-${name}`,
    name,
    description: `${scope} ${name}`,
    instructions: `Do ${name}.`,
    scope,
    autoInvoke: true,
    ...overrides,
});

const createPrisma = (skills: ReturnType<typeof storedSkill>[]) => ({
    chatSkill: { findMany: vi.fn().mockResolvedValue(skills) },
}) as unknown as Parameters<typeof loadAgentContext>[0]['prisma'];

const loaded = (repo: string, overrides: Partial<LoadedSource> = {}): LoadedSource => ({
    source: { repo },
    revision: 'abcdef1234',
    skills: [],
    problems: [],
    ...overrides,
});

beforeEach(() => {
    mocks.env.CONFIG_PATH = '/config.json';
    mocks.loadConfig.mockReset();
    mocks.findMany.mockReset();
    mocks.loadGuidanceSource.mockReset();
});

describe('getGlobalGuidance', () => {
    test('reads deepSearch.guidance from the config file', async () => {
        mocks.loadConfig.mockResolvedValue({ deepSearch: { guidance: '  Use main.  ' } });
        expect(await getGlobalGuidance()).toBe('Use main.');
    });

    test('returns undefined without a config file, without guidance, or when the config cannot be read', async () => {
        mocks.env.CONFIG_PATH = undefined;
        expect(await getGlobalGuidance()).toBeUndefined();
        mocks.env.CONFIG_PATH = '/config.json';
        mocks.loadConfig.mockResolvedValue({});
        expect(await getGlobalGuidance()).toBeUndefined();
        mocks.loadConfig.mockRejectedValue(new Error('bad config'));
        expect(await getGlobalGuidance()).toBeUndefined();
    });

    test('reads the global guidance repository', async () => {
        mocks.loadConfig.mockResolvedValue({ deepSearch: { source: { repo: 'github.com/acme/guidance', path: 'ds' } } });
        expect(await getGlobalGuidanceConfig()).toEqual({ source: { repo: 'github.com/acme/guidance', path: 'ds' } });
    });
});

describe('loadAgentContext', () => {
    test('orders guidance layers from global to personal, drops empty ones and adds AGENTS.md after the text', async () => {
        mocks.loadConfig.mockResolvedValue({ deepSearch: { guidance: 'global rules' } });
        mocks.findMany.mockResolvedValue([
            { scope: 'USER', content: 'my rules', sourceRepo: null },
            { scope: 'WORKSPACE', content: '   ', sourceRepo: 'github.com/acme/guidance', sourcePath: 'ds', sourceRef: null },
        ]);
        mocks.loadGuidanceSource.mockResolvedValue(loaded('github.com/acme/guidance', {
            source: { repo: 'github.com/acme/guidance', path: 'ds' },
            agentsMd: { path: 'ds/AGENTS.md', content: 'Metrics live in sql/.', truncated: false },
        }));

        const context = await loadAgentContext({ prisma: createPrisma([]), orgId: 1, userId: 'u1' });
        expect(context.guidance).toEqual([
            { scope: 'global', content: 'global rules' },
            { scope: 'workspace', content: '(From ds/AGENTS.md in github.com/acme/guidance/ds)\nMetrics live in sql/.' },
            { scope: 'user', content: 'my rules' },
        ]);
        expect(mocks.loadGuidanceSource).toHaveBeenCalledTimes(1);
        expect(mocks.loadGuidanceSource).toHaveBeenCalledWith({ repo: 'github.com/acme/guidance', path: 'ds' }, expect.objectContaining({ orgId: 1 }));
        expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { orgId: 1, OR: [{ scope: 'WORKSPACE' }, { scope: 'USER', userId: 'u1' }] },
        }));
        expect(context.sources).toEqual([expect.objectContaining({ level: 'workspace', agentsMd: { path: 'ds/AGENTS.md', chars: 21, truncated: false } })]);
    });

    test('merges skills: built-in < global repo < workspace repo < workspace < personal repo < personal', async () => {
        mocks.loadConfig.mockResolvedValue({ deepSearch: { source: { repo: 'global-repo' } } });
        mocks.findMany.mockResolvedValue([
            { scope: 'WORKSPACE', content: '', sourceRepo: 'workspace-repo' },
            { scope: 'USER', content: '', sourceRepo: 'user-repo' },
        ]);
        const repoSkill = (name: string, repo: string) => ({ name, description: `${repo} ${name}`, instructions: `${repo} says ${name}`, path: `skills/${name}/SKILL.md` });
        mocks.loadGuidanceSource.mockImplementation(async (source: { repo: string }) => {
            switch (source.repo) {
                case 'global-repo': return loaded('global-repo', { skills: [repoSkill('cross-repo-consistency-check', 'global-repo'), repoSkill('a', 'global-repo')] });
                case 'workspace-repo': return loaded('workspace-repo', { skills: [repoSkill('a', 'workspace-repo'), repoSkill('b', 'workspace-repo')] });
                default: return loaded('user-repo', { skills: [repoSkill('c', 'user-repo')] });
            }
        });
        const prisma = createPrisma([storedSkill('b', 'WORKSPACE'), storedSkill('c', 'WORKSPACE'), storedSkill('d', 'PERSONAL')]);

        const context = await loadAgentContext({ prisma, orgId: 1, userId: 'u1' });
        const byName = Object.fromEntries(context.skills.map((skill) => [skill.name, skill]));
        expect(Object.keys(byName)).toEqual(['a', 'b', 'c', 'cross-repo-consistency-check', 'd']);
        // A global repository skill replaces the built-in one with its name.
        expect(byName['cross-repo-consistency-check']).toMatchObject({ origin: 'repo', level: 'global' });
        expect(byName['a']).toMatchObject({ origin: 'repo', level: 'workspace', source: { repo: 'workspace-repo', path: 'skills/a/SKILL.md' } });
        expect(byName['b']).toMatchObject({ origin: 'stored', level: 'workspace' });
        expect(byName['c']).toMatchObject({ origin: 'repo', level: 'user' });
        expect(byName['d']).toMatchObject({ origin: 'stored', level: 'user' });
        expect(context.shadowed.map((skill) => skill.id).sort()).toEqual([
            'WORKSPACE-c',
            'builtin:cross-repo-consistency-check',
            'repo:global:a',
            'repo:workspace:b',
        ]);
        expect(prisma.chatSkill.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { orgId: 1, OR: [{ scope: 'WORKSPACE' }, { scope: 'PERSONAL', createdById: 'u1' }] },
        }));
    });

    test('reports repositories that could not be read without failing', async () => {
        mocks.loadConfig.mockResolvedValue({});
        mocks.findMany.mockResolvedValue([{ scope: 'WORKSPACE', content: 'rules', sourceRepo: 'hidden-repo' }]);
        mocks.loadGuidanceSource.mockRejectedValue(new Error('git failed'));

        const context = await loadAgentContext({ prisma: createPrisma([]), orgId: 1, userId: 'u1' });
        expect(context.guidance).toEqual([{ scope: 'workspace', content: 'rules' }]);
        expect(context.sources).toEqual([expect.objectContaining({ level: 'workspace', error: 'Failed to read hidden-repo.' })]);
        expect(context.skills.map((skill) => skill.name)).toEqual(['cross-repo-consistency-check']);
    });
});

describe('buildSystemPrompt', () => {
    const base = { scopeRepos: [], mentionedFiles: [], skills: [], externalServers: [], maxSteps: 10 };

    test('renders guidance layers in precedence order', () => {
        const prompt = buildSystemPrompt({
            ...base,
            guidance: [
                { scope: 'global', content: 'G' },
                { scope: 'workspace', content: 'W' },
                { scope: 'user', content: 'U' },
            ],
        });
        const global = prompt.indexOf('<guidance_global>');
        const workspace = prompt.indexOf('<guidance_workspace>');
        const user = prompt.indexOf('<guidance_user>');
        expect(global).toBeGreaterThan(-1);
        expect(global).toBeLessThan(workspace);
        expect(workspace).toBeLessThan(user);
        expect(prompt).toContain('code_finder');
    });

    test('includes the instructions of skills invoked with /name', () => {
        const prompt = buildSystemPrompt({ ...base, guidance: [], invokedSkills: [{ name: 'check-gmv', instructions: 'Compare the GMV formulas.' }] });
        expect(prompt).toContain('<invoked_skills>');
        expect(prompt).toContain('<skill name="check-gmv">\nCompare the GMV formulas.\n</skill>');
        expect(buildSystemPrompt({ ...base, guidance: [] })).not.toContain('<invoked_skills>');
    });
});
