import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { detectIndexers, getMavenMirrorEnv, withMavenArgs } from './indexers';

const mockEnv = vi.hoisted(() => ({}) as Record<string, string | undefined>);
vi.mock('@sourcebot/shared', () => ({
    env: mockEnv,
}));

describe('getMavenMirrorEnv', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'scip-mirror-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('points sbt, Maven and coursier at the mirror', async () => {
        const mirror = 'https://maven.aliyun.com/repository/public';
        const env = await getMavenMirrorEnv(mirror, dir);

        expect(env.COURSIER_REPOSITORIES).toBe(`ivy2Local|${mirror}`);

        const sbtRepositories = path.join(dir, 'sbt-repositories');
        expect(env.SBT_OPTS).toContain(`-Dsbt.repository.config=${sbtRepositories}`);
        expect(env.SBT_OPTS).toContain('-Dsbt.override.build.repos=true');
        expect(await readFile(sbtRepositories, 'utf-8')).toBe(`[repositories]\n  local\n  mirror: ${mirror}\n`);

        const mavenSettings = path.join(dir, 'maven-settings.xml');
        expect(env.MAVEN_ARGS).toBe(`--settings ${mavenSettings}`);
        const settings = await readFile(mavenSettings, 'utf-8');
        expect(settings).toContain('<mirrorOf>central</mirrorOf>');
        expect(settings).toContain(`<url>${mirror}</url>`);
    });

    test('keeps existing SBT_OPTS', async () => {
        const previous = process.env.SBT_OPTS;
        process.env.SBT_OPTS = '-Dsbt.global.base=/cache/sbt';
        try {
            const env = await getMavenMirrorEnv('https://example.com/maven', dir);
            expect(env.SBT_OPTS?.startsWith('-Dsbt.global.base=/cache/sbt ')).toBe(true);
        } finally {
            if (previous === undefined) {
                delete process.env.SBT_OPTS;
            } else {
                process.env.SBT_OPTS = previous;
            }
        }
    });
});

describe('withMavenArgs', () => {
    test('appends to the MAVEN_ARGS set by the mirror settings', () => {
        expect(withMavenArgs({ MAVEN_ARGS: '--settings /tmp/s.xml', SBT_OPTS: 'x' }, ['-U']))
            .toEqual({ MAVEN_ARGS: '--settings /tmp/s.xml -U', SBT_OPTS: 'x' });
    });

    test('falls back to the worker MAVEN_ARGS', () => {
        const previous = process.env.MAVEN_ARGS;
        process.env.MAVEN_ARGS = '--batch-mode';
        try {
            expect(withMavenArgs({}, ['-U'])).toEqual({ MAVEN_ARGS: '--batch-mode -U' });
        } finally {
            if (previous === undefined) {
                delete process.env.MAVEN_ARGS;
            } else {
                process.env.MAVEN_ARGS = previous;
            }
        }
    });

    test('is a no-op without arguments', () => {
        const env = { MAVEN_ARGS: '--settings a.xml' };
        expect(withMavenArgs(env, [])).toBe(env);
    });
});

describe('detectIndexers', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'scip-detect-'));
        await writeFile(path.join(dir, 'pom.xml'), '<project/>');
        Object.assign(mockEnv, {
            PRECISE_CODE_NAV_ALLOW_BUILD_EXECUTION: 'true',
            SCIP_JAVA_PATH: 'scip-java',
            PRECISE_CODE_NAV_MAVEN_MIRROR: undefined,
        });
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    const detectJava = async (options: { forceDependencyUpdate?: boolean }) => {
        const [java] = await detectIndexers({
            projectDir: dir,
            outputDir: dir,
            projectName: 'repo',
            commitHash: 'abc123',
            enabledLanguages: new Set(['java']),
            ...options,
        });
        return java;
    }

    test('passes -U to Maven only when forcing dependency updates', async () => {
        expect((await detectJava({})).env?.MAVEN_ARGS ?? '').not.toContain('-U');
        expect((await detectJava({ forceDependencyUpdate: true })).env?.MAVEN_ARGS).toMatch(/(^| )-U$/);
    });

    test('keeps the mirror settings when forcing dependency updates', async () => {
        mockEnv.PRECISE_CODE_NAV_MAVEN_MIRROR = 'https://maven.example.com/repository/public';
        const java = await detectJava({ forceDependencyUpdate: true });
        expect(java.env?.MAVEN_ARGS).toBe(`--settings ${path.join(dir, 'maven-settings.xml')} -U`);
    });
});
