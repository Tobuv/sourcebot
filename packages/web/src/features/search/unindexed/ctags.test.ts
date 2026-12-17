import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.mock('server-only', () => ({ default: vi.fn() }));
vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { findCtagsCommand, findDefinitionsWithCtags } from './ctags';

let repoPath = '';
let commit = '';

const git = (...args: string[]) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8' }).trim();
const write = (path: string, content: string) => {
    const file = join(repoPath, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
};

beforeAll(() => {
    repoPath = mkdtempSync(join(tmpdir(), 'unindexed-ctags-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    write('pkg/server/server.go', 'package server\n\nimport retry "x/retry"\n\ntype Server struct{}\n\nfunc NewServer() *Server { return nil }\n');
    write('web/client.ts', 'import { NewServer } from "./x";\nexport class Client {}\nconst s = NewServer();\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'code');
    commit = git('rev-parse', 'HEAD');
});

afterAll(() => {
    rmSync(repoPath, { recursive: true, force: true });
});

describe('findDefinitionsWithCtags', async () => {
    const hasCtags = !!(await findCtagsCommand());

    test.skipIf(!hasCtags)('returns the definitions of the symbol, not its uses', async () => {
        const definitions = await findDefinitionsWithCtags({
            repoPath,
            commit,
            symbol: 'NewServer',
            paths: ['pkg/server/server.go', 'web/client.ts', 'missing.go'],
            timeoutMs: 10_000,
        });
        expect(definitions).toEqual([{
            path: 'pkg/server/server.go',
            lineNumber: 7,
            text: 'func NewServer() *Server { return nil }',
            kind: 'func',
        }]);
    });

    test.skipIf(!hasCtags)('ignores import names and unsafe paths', async () => {
        expect(await findDefinitionsWithCtags({ repoPath, commit, symbol: 'retry', paths: ['pkg/server/server.go', '../x.go'], timeoutMs: 10_000 })).toEqual([]);
    });
});
