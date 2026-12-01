import { PositionEncoding } from "@scip-code/scip";
import { env } from "@sourcebot/shared";
import { spawn } from "child_process";
import { existsSync, readFileSync } from "fs";
import { writeFile } from "fs/promises";
import path from "path";

export type ScipLanguage = 'typescript' | 'go' | 'python' | 'java';

export type IndexerInvocation = {
    language: ScipLanguage;
    /** Name stored on the ScipIndex row. */
    indexer: string;
    command: string;
    args: string[];
    env?: NodeJS.ProcessEnv;
    /**
     * Environments to retry with, in order, when the indexer exits with an error
     * (e.g. an older JDK for projects whose build doesn't support the default one).
     */
    fallbacks?: { description: string; env: NodeJS.ProcessEnv }[];
    /** Position encoding to assume when documents don't declare one. */
    defaultPositionEncoding: PositionEncoding;
};

const hasAny = (dir: string, files: string[]) => files.some((file) => existsSync(path.join(dir, file)));

const readJson = (file: string): Record<string, unknown> | undefined => {
    try {
        return JSON.parse(readFileSync(file, 'utf-8'));
    } catch {
        return undefined;
    }
}

/**
 * Returns environment variables that make the JVM build tools used by scip-java
 * resolve dependencies from `mirror` instead of Maven Central. Config files are
 * written to `outputDir`.
 */
export const getMavenMirrorEnv = async (mirror: string, outputDir: string): Promise<NodeJS.ProcessEnv> => {
    // sbt
    const sbtRepositories = path.join(outputDir, 'sbt-repositories');
    await writeFile(sbtRepositories, `[repositories]\n  local\n  mirror: ${mirror}\n`);

    // Maven (>= 3.9 reads extra command line arguments from MAVEN_ARGS)
    const mavenSettings = path.join(outputDir, 'maven-settings.xml');
    await writeFile(mavenSettings, [
        '<settings>',
        '  <mirrors>',
        '    <mirror>',
        '      <id>precise-code-nav-mirror</id>',
        '      <mirrorOf>central</mirrorOf>',
        `      <url>${mirror}</url>`,
        '    </mirror>',
        '  </mirrors>',
        '</settings>',
        '',
    ].join('\n'));

    return {
        // Dependencies scip-java fetches itself (e.g. the SemanticDB compiler plugins).
        COURSIER_REPOSITORIES: `ivy2Local|${mirror}`,
        SBT_OPTS: [process.env.SBT_OPTS, `-Dsbt.repository.config=${sbtRepositories}`, '-Dsbt.override.build.repos=true'].filter(Boolean).join(' '),
        MAVEN_ARGS: [process.env.MAVEN_ARGS, '--settings', mavenSettings].filter(Boolean).join(' '),
    };
}

/**
 * Appends `args` to the `MAVEN_ARGS` in `envVars` (falling back to the worker's own
 * `MAVEN_ARGS`). Maven >= 3.9 reads extra command line arguments from it.
 */
export const withMavenArgs = (envVars: NodeJS.ProcessEnv, args: string[]): NodeJS.ProcessEnv => {
    if (args.length === 0) {
        return envVars;
    }
    const base = envVars.MAVEN_ARGS ?? process.env.MAVEN_ARGS;
    return {
        ...envVars,
        MAVEN_ARGS: [base, ...args].filter(Boolean).join(' '),
    };
}

/** Environment that makes a JDK at `javaHome` the one used by scip-java and the build tool. */
export const getJavaHomeEnv = (javaHome: string): NodeJS.ProcessEnv => ({
    JAVA_HOME: javaHome,
    PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
});

/**
 * The JDK in PRECISE_CODE_NAV_FALLBACK_JAVA_HOME is used to retry scip-java when the
 * build fails with the default JDK (e.g. Lombok < 1.18.30 doesn't support JDK 21).
 */
export const getJavaFallbacks = (buildToolEnv: NodeJS.ProcessEnv): IndexerInvocation['fallbacks'] => {
    const fallbackHome = env.PRECISE_CODE_NAV_FALLBACK_JAVA_HOME;
    if (!fallbackHome) {
        return undefined;
    }
    if (process.env.JAVA_HOME && path.resolve(fallbackHome) === path.resolve(process.env.JAVA_HOME)) {
        return undefined;
    }
    if (!existsSync(path.join(fallbackHome, 'bin', 'java'))) {
        return undefined;
    }
    return [{
        description: `JDK at ${fallbackHome}`,
        env: {
            ...getJavaHomeEnv(fallbackHome),
            ...buildToolEnv,
        },
    }];
}

/** Splits a whitespace-separated argument list (no quoting support). */
export const splitArgs = (value: string | undefined): string[] =>
    (value ?? '').split(/\s+/).filter(Boolean);

/**
 * PRECISE_CODE_NAV_MAVEN_EXTRA_ARGS as a list. `none` disables it (an empty value
 * can't, since empty environment variables fall back to the default).
 */
export const getMavenExtraArgs = (value: string | undefined): string[] =>
    value?.trim().toLowerCase() === 'none' ? [] : splitArgs(value);

export const getEnabledLanguages = (): Set<ScipLanguage> => {
    const supported: ScipLanguage[] = ['typescript', 'go', 'python', 'java'];
    const requested = env.PRECISE_CODE_NAV_LANGUAGES
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter((value): value is ScipLanguage => (supported as string[]).includes(value));
    return new Set(requested);
}

/**
 * Detects which SCIP indexers apply to the project checked out at `projectDir` and
 * returns how to invoke them. `outputDir` is where each indexer writes its index.
 */
export const detectIndexers = async ({
    projectDir,
    outputDir,
    projectName,
    commitHash,
    enabledLanguages = getEnabledLanguages(),
    forceDependencyUpdate = false,
}: {
    projectDir: string;
    outputDir: string;
    projectName: string;
    commitHash: string;
    enabledLanguages?: Set<ScipLanguage>;
    /**
     * Re-check remote repositories for dependencies the build tool previously failed
     * to download (Maven caches such failures for a day), i.e. `mvn -U`.
     */
    forceDependencyUpdate?: boolean;
}): Promise<IndexerInvocation[]> => {
    const invocations: IndexerInvocation[] = [];

    if (enabledLanguages.has('typescript') && hasAny(projectDir, ['tsconfig.json', 'jsconfig.json', 'package.json'])) {
        const args = ['index', '--output', path.join(outputDir, 'typescript.scip')];
        const packageJson = readJson(path.join(projectDir, 'package.json'));

        if (existsSync(path.join(projectDir, 'pnpm-workspace.yaml'))) {
            args.push('--pnpm-workspaces');
        } else if (packageJson && 'workspaces' in packageJson) {
            args.push('--yarn-workspaces');
        } else if (!hasAny(projectDir, ['tsconfig.json'])) {
            // Without a tsconfig.json, let scip-typescript infer one (covers plain JS projects).
            args.push('--infer-tsconfig');
        }

        invocations.push({
            language: 'typescript',
            indexer: 'scip-typescript',
            command: env.SCIP_TYPESCRIPT_PATH,
            args,
            env: {
                // Large projects can exceed the default heap size.
                NODE_OPTIONS: '--max-old-space-size=8192',
            },
            defaultPositionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        });
    }

    if (enabledLanguages.has('go') && hasAny(projectDir, ['go.mod'])) {
        invocations.push({
            language: 'go',
            indexer: 'scip-go',
            command: env.SCIP_GO_PATH,
            args: [
                'index',
                '--output', path.join(outputDir, 'go.scip'),
                // The project is exported without a .git directory, so the version
                // can't be inferred.
                '--module-version', commitHash.slice(0, 12),
            ],
            env: {
                // Never prompt for credentials when downloading modules.
                GIT_TERMINAL_PROMPT: '0',
            },
            // go/token columns are byte offsets.
            defaultPositionEncoding: PositionEncoding.UTF8CodeUnitOffsetFromLineStart,
        });
    }

    if (enabledLanguages.has('python') && hasAny(projectDir, ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile'])) {
        // scip-python normally shells out to `pip` to discover installed packages.
        // Passing an explicit (empty) environment avoids depending on the worker's
        // Python environment and keeps the run hermetic.
        const environmentFile = path.join(outputDir, 'python-environment.json');
        await writeFile(environmentFile, '[]');

        invocations.push({
            language: 'python',
            indexer: 'scip-python',
            command: env.SCIP_PYTHON_PATH,
            args: [
                'index', '.',
                '--project-name', projectName,
                // The project is exported without a .git directory, so the version
                // can't be inferred (scip-python crashes without one).
                '--project-version', commitHash.slice(0, 12),
                '--environment', environmentFile,
                '--output', path.join(outputDir, 'python.scip'),
            ],
            env: {
                NODE_OPTIONS: '--max-old-space-size=8192',
            },
            defaultPositionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        });
    }

    const buildToolEnv = withMavenArgs(
        env.PRECISE_CODE_NAV_MAVEN_MIRROR ? await getMavenMirrorEnv(env.PRECISE_CODE_NAV_MAVEN_MIRROR, outputDir) : {},
        [
            ...getMavenExtraArgs(env.PRECISE_CODE_NAV_MAVEN_EXTRA_ARGS),
            ...(forceDependencyUpdate ? ['-U'] : []),
        ],
    );
    if (
        enabledLanguages.has('java') &&
        env.PRECISE_CODE_NAV_ALLOW_BUILD_EXECUTION === 'true' &&
        hasAny(projectDir, ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'build.sbt'])
    ) {
        invocations.push({
            language: 'java',
            indexer: 'scip-java',
            command: env.SCIP_JAVA_PATH,
            args: ['index', '--output', path.join(outputDir, 'java.scip')],
            env: {
                // scip-java resolves `java` (and the build tool) from PATH. Honor JAVA_HOME
                // so a JDK doesn't need to be installed globally.
                ...(process.env.JAVA_HOME ? getJavaHomeEnv(process.env.JAVA_HOME) : {}),
                ...buildToolEnv,
            },
            fallbacks: getJavaFallbacks(buildToolEnv),
            defaultPositionEncoding: PositionEncoding.UTF16CodeUnitOffsetFromLineStart,
        });
    }

    return invocations;
}

/** The indexer ran but exited with a non-zero code (as opposed to timing out or being aborted). */
export class IndexerExitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'IndexerExitError';
    }
}

/** Output kept from each attempt when every attempt failed. */
const FIRST_ATTEMPT_OUTPUT_LENGTH = 1500;
const LAST_ATTEMPT_OUTPUT_LENGTH = 2300;

/**
 * Runs `invocation`, retrying with each of its `fallbacks` environments when it exits
 * with an error. Timeouts, aborts and missing indexers are not retried. Resolves with
 * the description of the fallback that succeeded, if any.
 */
export const runIndexerWithFallbacks = async (
    invocation: IndexerInvocation,
    options: Parameters<typeof runIndexer>[1],
    {
        run = runIndexer,
        onFallback,
    }: {
        run?: typeof runIndexer;
        onFallback?: (fallback: string, error: Error) => void;
    } = {},
): Promise<{ fallbackUsed?: string }> => {
    try {
        await run(invocation, options);
        return {};
    } catch (error) {
        if (!(error instanceof IndexerExitError) || !invocation.fallbacks?.length) {
            throw error;
        }

        let lastError: Error = error;
        for (const fallback of invocation.fallbacks) {
            onFallback?.(fallback.description, lastError);
            try {
                await run({ ...invocation, env: fallback.env, fallbacks: undefined }, options);
                return { fallbackUsed: fallback.description };
            } catch (fallbackError) {
                if (!(fallbackError instanceof IndexerExitError)) {
                    throw fallbackError;
                }
                lastError = fallbackError;
            }
        }

        const descriptions = invocation.fallbacks.map((fallback) => fallback.description).join(', ');
        throw new IndexerExitError([
            error.message.slice(-FIRST_ATTEMPT_OUTPUT_LENGTH),
            '',
            `--- Retried with ${descriptions}, which also failed ---`,
            lastError.message.slice(-LAST_ATTEMPT_OUTPUT_LENGTH),
        ].join('\n'));
    }
}

export class IndexerNotInstalledError extends Error {
    constructor(command: string) {
        super(`SCIP indexer "${command}" is not installed or not on PATH.`);
        this.name = 'IndexerNotInstalledError';
    }
}

const MAX_CAPTURED_OUTPUT = 16 * 1024;

/**
 * Runs an indexer to completion. Rejects with the tail of its output on failure.
 */
export const runIndexer = (
    invocation: IndexerInvocation,
    { cwd, signal, timeoutMs }: { cwd: string; signal?: AbortSignal; timeoutMs: number },
): Promise<void> => {
    return new Promise((resolve, reject) => {
        let output = '';
        const append = (chunk: Buffer) => {
            output = (output + chunk.toString()).slice(-MAX_CAPTURED_OUTPUT);
        }

        const child = spawn(invocation.command, invocation.args, {
            cwd,
            env: {
                ...process.env,
                ...invocation.env,
            },
            // Run in its own process group so the whole tree can be killed on timeout.
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const kill = () => {
            if (child.pid !== undefined) {
                try {
                    process.kill(-child.pid, 'SIGKILL');
                } catch {
                    child.kill('SIGKILL');
                }
            }
        }

        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            kill();
        }, timeoutMs);

        const onAbort = () => kill();
        signal?.addEventListener('abort', onAbort);

        child.stdout.on('data', append);
        child.stderr.on('data', append);

        child.on('error', (error: NodeJS.ErrnoException) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (error.code === 'ENOENT') {
                reject(new IndexerNotInstalledError(invocation.command));
                return;
            }
            reject(error);
        });

        child.on('close', (code) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (timedOut) {
                reject(new Error(`${invocation.indexer} timed out after ${Math.round(timeoutMs / 1000)}s.\n${output}`));
                return;
            }
            if (signal?.aborted) {
                reject(new Error(`${invocation.indexer} was aborted.`));
                return;
            }
            if (code !== 0) {
                reject(new IndexerExitError(`${invocation.indexer} exited with code ${code}.\n${output}`));
                return;
            }
            resolve();
        });
    });
}
