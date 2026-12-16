import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { MAX_SOURCE_FILE_BYTES } from './sources';

const mocks = vi.hoisted(() => ({ repoPath: '' }));

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    getRepoPath: () => ({ path: mocks.repoPath }),
}));

import { loadGuidanceSource } from './sources.server';

const git = (...args: string[]) => execFileSync('git', args, { cwd: mocks.repoPath, encoding: 'utf8' }).trim();

const write = (path: string, content: string) => {
    const file = join(mocks.repoPath, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
};

const skill = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n\nSteps for ${name}.\n`;

const createPrisma = (found: boolean) => ({
    repo: { findFirst: vi.fn().mockResolvedValue(found ? { id: 7, name: 'github.com/acme/guidance', defaultBranch: 'main' } : null) },
}) as unknown as Parameters<typeof loadGuidanceSource>[1]['prisma'];

let firstCommit = '';

beforeAll(() => {
    mocks.repoPath = mkdtempSync(join(tmpdir(), 'deepsearch-guidance-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    write('ds/AGENTS.md', '# 约定\n指标都在 sql/ 目录。\n');
    write('ds/skills/check-gmv/SKILL.md', skill('check-gmv'));
    write('ds/skills/检查口径/SKILL.md', '---\nname: check-metric\ndescription: 检查口径。\n---\n\n步骤。\n');
    write('ds/.agents/skills/review/SKILL.md', skill('review'));
    write('ds/skills/huge/SKILL.md', `${skill('huge')}${'x'.repeat(MAX_SOURCE_FILE_BYTES)}`);
    write('skills/root-skill/SKILL.md', skill('root-skill'));
    git('add', '-A');
    git('commit', '-q', '-m', 'guidance');
    firstCommit = git('rev-parse', 'HEAD');
    write('ds/skills/later/SKILL.md', skill('later'));
    git('add', '-A');
    git('commit', '-q', '-m', 'later');
});

afterAll(() => {
    rmSync(mocks.repoPath, { recursive: true, force: true });
});

describe('loadGuidanceSource', () => {
    test('reads AGENTS.md and the skills of a directory at the default branch', async () => {
        const loaded = await loadGuidanceSource({ repo: 'github.com/acme/guidance', path: 'ds' }, { prisma: createPrisma(true), orgId: 1 });
        expect(loaded.error).toBeUndefined();
        expect(loaded.revision).toBe(git('rev-parse', 'HEAD'));
        expect(loaded.agentsMd).toEqual({ path: 'ds/AGENTS.md', content: '# 约定\n指标都在 sql/ 目录。', truncated: false });
        expect(loaded.skills.map((s) => [s.name, s.path])).toEqual([
            ['review', 'ds/.agents/skills/review/SKILL.md'],
            ['check-gmv', 'ds/skills/check-gmv/SKILL.md'],
            ['later', 'ds/skills/later/SKILL.md'],
            // Non-ASCII folder names are listed without git's quoting.
            ['check-metric', 'ds/skills/检查口径/SKILL.md'],
        ]);
        expect(loaded.problems).toEqual([{ path: 'ds/skills/huge/SKILL.md', message: expect.stringContaining('larger than') }]);
    });

    test('reads a given commit and the repository root', async () => {
        const atCommit = await loadGuidanceSource({ repo: 'github.com/acme/guidance', path: 'ds', ref: firstCommit }, { prisma: createPrisma(true), orgId: 1 });
        expect(atCommit.skills.map((s) => s.name)).not.toContain('later');
        const root = await loadGuidanceSource({ repo: 'github.com/acme/guidance' }, { prisma: createPrisma(true), orgId: 1 });
        expect(root.agentsMd).toBeUndefined();
        expect(root.skills.map((s) => s.name)).toEqual(['root-skill']);
    });

    test('explains repositories, refs and paths that cannot be read', async () => {
        const hidden = await loadGuidanceSource({ repo: 'github.com/acme/secret' }, { prisma: createPrisma(false), orgId: 1 });
        expect(hidden.error).toContain('was not found, or you do not have access to it');
        const unknownRef = await loadGuidanceSource({ repo: 'github.com/acme/guidance', ref: 'nope' }, { prisma: createPrisma(true), orgId: 1 });
        expect(unknownRef.error).toContain('"nope" was not found');
        const badRef = await loadGuidanceSource({ repo: 'github.com/acme/guidance', ref: '--upload-pack=x' }, { prisma: createPrisma(true), orgId: 1 });
        expect(badRef.error).toContain('not a valid branch');
        const outside = await loadGuidanceSource({ repo: 'github.com/acme/guidance', path: '../x' }, { prisma: createPrisma(true), orgId: 1 });
        expect(outside.error).toContain('is not a directory');
    });
});
