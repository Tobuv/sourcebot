import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { detectIndexers, getJavaFallbacks, getMavenMirrorEnv, IndexerExitError, IndexerInvocation, runIndexerWithFallbacks, withMavenArgs } from './indexers';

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

    test('passes the extra Maven arguments, before -U and after the mirror settings', async () => {
        mockEnv.PRECISE_CODE_NAV_MAVEN_EXTRA_ARGS = ' -Ddockerfile.skip=true   -Dgpg.skip=true ';
        try {
            expect((await detectJava({})).env?.MAVEN_ARGS).toBe('-Ddockerfile.skip=true -Dgpg.skip=true');
            expect((await detectJava({ forceDependencyUpdate: true })).env?.MAVEN_ARGS).toBe('-Ddockerfile.skip=true -Dgpg.skip=true -U');

            mockEnv.PRECISE_CODE_NAV_MAVEN_MIRROR = 'https://maven.example.com/repository/public';
            expect((await detectJava({})).env?.MAVEN_ARGS)
                .toBe(`--settings ${path.join(dir, 'maven-settings.xml')} -Ddockerfile.skip=true -Dgpg.skip=true`);
        } finally {
            mockEnv.PRECISE_CODE_NAV_MAVEN_EXTRA_ARGS = undefined;
        }
    });

    test('`none` disables the extra Maven arguments', async () => {
        mockEnv.PRECISE_CODE_NAV_MAVEN_EXTRA_ARGS = ' None ';
        try {
            expect((await detectJava({})).env?.MAVEN_ARGS ?? '').toBe('');
        } finally {
            mockEnv.PRECISE_CODE_NAV_MAVEN_EXTRA_ARGS = undefined;
        }
    });

    test('keeps the mirror settings when forcing dependency updates', async () => {
        mockEnv.PRECISE_CODE_NAV_MAVEN_MIRROR = 'https://maven.example.com/repository/public';
        const java = await detectJava({ forceDependencyUpdate: true });
        expect(java.env?.MAVEN_ARGS).toBe(`--settings ${path.join(dir, 'maven-settings.xml')} -U`);
    });
});

describe('getJavaFallbacks', () => {
    let dir: string;
    let previousJavaHome: string | undefined;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'scip-jdk-'));
        await mkdir(path.join(dir, 'jdk-17', 'bin'), { recursive: true });
        await writeFile(path.join(dir, 'jdk-17', 'bin', 'java'), '');
        previousJavaHome = process.env.JAVA_HOME;
        process.env.JAVA_HOME = path.join(dir, 'jdk-21');
    });

    afterEach(async () => {
        mockEnv.PRECISE_CODE_NAV_FALLBACK_JAVA_HOME = undefined;
        if (previousJavaHome === undefined) {
            delete process.env.JAVA_HOME;
        } else {
            process.env.JAVA_HOME = previousJavaHome;
        }
        await rm(dir, { recursive: true, force: true });
    });

    test('retries with the fallback JDK, keeping the build tool settings', () => {
        const jdk17 = path.join(dir, 'jdk-17');
        mockEnv.PRECISE_CODE_NAV_FALLBACK_JAVA_HOME = jdk17;
        const [fallback] = getJavaFallbacks({ MAVEN_ARGS: '-U' })!;
        expect(fallback.env.JAVA_HOME).toBe(jdk17);
        expect(fallback.env.PATH?.startsWith(path.join(jdk17, 'bin') + path.delimiter)).toBe(true);
        expect(fallback.env.MAVEN_ARGS).toBe('-U');
    });

    test('has no fallback when unset, missing, or the same as JAVA_HOME', () => {
        expect(getJavaFallbacks({})).toBeUndefined();
        mockEnv.PRECISE_CODE_NAV_FALLBACK_JAVA_HOME = path.join(dir, 'missing');
        expect(getJavaFallbacks({})).toBeUndefined();
        mockEnv.PRECISE_CODE_NAV_FALLBACK_JAVA_HOME = path.join(dir, 'jdk-17');
        process.env.JAVA_HOME = path.join(dir, 'jdk-17') + '/';
        expect(getJavaFallbacks({})).toBeUndefined();
    });
});

describe('runIndexerWithFallbacks', () => {
    const invocation: IndexerInvocation = {
        language: 'java',
        indexer: 'scip-java',
        command: 'scip-java',
        args: [],
        env: { JAVA_HOME: '/jdk-21' },
        fallbacks: [{ description: 'JDK at /jdk-17', env: { JAVA_HOME: '/jdk-17' } }],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        defaultPositionEncoding: 0 as any,
    };
    const options = { cwd: '/tmp', timeoutMs: 1000 };

    test('does not retry when the first attempt succeeds', async () => {
        const run = vi.fn().mockResolvedValue(undefined);
        expect(await runIndexerWithFallbacks(invocation, options, { run })).toEqual({});
        expect(run).toHaveBeenCalledTimes(1);
    });

    test('retries a failed build with the fallback environment', async () => {
        const run = vi.fn()
            .mockRejectedValueOnce(new IndexerExitError('lombok NoSuchFieldError'))
            .mockResolvedValueOnce(undefined);
        const onFallback = vi.fn();
        expect(await runIndexerWithFallbacks(invocation, options, { run, onFallback })).toEqual({ fallbackUsed: 'JDK at /jdk-17' });
        expect(run.mock.calls[1][0].env).toEqual({ JAVA_HOME: '/jdk-17' });
        expect(onFallback).toHaveBeenCalledWith('JDK at /jdk-17', expect.any(Error));
    });

    test('reports both attempts when the fallback also fails', async () => {
        const run = vi.fn()
            .mockRejectedValueOnce(new IndexerExitError('first: ' + 'a'.repeat(5000)))
            .mockRejectedValueOnce(new IndexerExitError('second failure'));
        const error = await runIndexerWithFallbacks(invocation, options, { run }).catch((e) => e);
        expect(error).toBeInstanceOf(IndexerExitError);
        expect(error.message).toContain('--- Retried with JDK at /jdk-17, which also failed ---');
        expect(error.message.endsWith('second failure')).toBe(true);
        expect(error.message.length).toBeLessThan(4000);
    });

    test('does not retry timeouts or missing indexers', async () => {
        const run = vi.fn().mockRejectedValueOnce(new Error('scip-java timed out after 1800s.'));
        await expect(runIndexerWithFallbacks(invocation, options, { run })).rejects.toThrow('timed out');
        expect(run).toHaveBeenCalledTimes(1);
    });
});
