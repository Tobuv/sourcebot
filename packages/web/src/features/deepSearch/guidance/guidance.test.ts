import { beforeEach, describe, expect, test, vi } from 'vitest';
import { buildSystemPrompt } from '../runtime/promptBuilder';
import { getGlobalGuidance, loadGuidanceLayers } from './guidance.server';

const mocks = vi.hoisted(() => ({
    loadConfig: vi.fn(),
    findMany: vi.fn(),
    env: { CONFIG_PATH: '/config.json' as string | undefined },
}));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: mocks.env,
    loadConfig: mocks.loadConfig,
}));
vi.mock('@/prisma', () => ({ __unsafePrisma: { deepSearchGuidance: { findMany: mocks.findMany } } }));

beforeEach(() => {
    mocks.env.CONFIG_PATH = '/config.json';
    mocks.loadConfig.mockReset();
    mocks.findMany.mockReset();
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
});

describe('loadGuidanceLayers', () => {
    test('orders layers from global to personal and drops empty ones', async () => {
        mocks.loadConfig.mockResolvedValue({ deepSearch: { guidance: 'global rules' } });
        mocks.findMany.mockResolvedValue([
            { scope: 'USER', content: 'my rules' },
            { scope: 'WORKSPACE', content: '   ' },
        ]);
        expect(await loadGuidanceLayers(1, 'u1')).toEqual([
            { scope: 'global', content: 'global rules' },
            { scope: 'user', content: 'my rules' },
        ]);
        expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { orgId: 1, OR: [{ scope: 'WORKSPACE' }, { scope: 'USER', userId: 'u1' }] },
        }));
    });

    test('are rendered in precedence order in the system prompt', () => {
        const prompt = buildSystemPrompt({
            scopeRepos: [],
            mentionedFiles: [],
            skills: [],
            externalServers: [],
            guidance: [
                { scope: 'global', content: 'G' },
                { scope: 'workspace', content: 'W' },
                { scope: 'user', content: 'U' },
            ],
            maxSteps: 10,
        });
        const global = prompt.indexOf('<guidance_global>');
        const workspace = prompt.indexOf('<guidance_workspace>');
        const user = prompt.indexOf('<guidance_user>');
        expect(global).toBeGreaterThan(-1);
        expect(global).toBeLessThan(workspace);
        expect(workspace).toBeLessThan(user);
        expect(prompt).toContain('code_finder');
    });
});
