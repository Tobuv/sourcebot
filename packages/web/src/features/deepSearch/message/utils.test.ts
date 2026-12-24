import { expect, test, vi } from 'vitest'
import { convertLLMOutputToPortableMarkdown, createFileReference, fileReferenceToString, getAnswerPartFromAssistantMessage, groupMessageIntoSteps, isSameFileSource, parseReferenceRepo, repairReferences, resolveFileReference, tryResolveFileReference } from './utils'
import { FILE_REFERENCE_REGEX, ANSWER_TAG } from './constants';
import { SBChatMessage, SBChatMessagePart } from './types';

// Mock the env module
vi.mock('@sourcebot/shared', () => ({
    env: {
        SOURCEBOT_CHAT_FILE_MAX_CHARACTERS: 4000,
    }
}));


test('fileReferenceToString formats file references correctly', () => {
    expect(fileReferenceToString({
        repo: 'github.com/sourcebot-dev/sourcebot',
        path: 'auth.ts'
    })).toBe('@file:{github.com/sourcebot-dev/sourcebot::auth.ts}');

    expect(fileReferenceToString({
        repo: 'github.com/sourcebot-dev/sourcebot',
        path: 'auth.ts',
        range: {
            startLine: 45,
            endLine: 60,
        }
    })).toBe('@file:{github.com/sourcebot-dev/sourcebot::auth.ts:45-60}');
});

test('fileReferenceToString matches FILE_REFERENCE_REGEX', () => {
    expect(FILE_REFERENCE_REGEX.test(fileReferenceToString({
        repo: 'github.com/sourcebot-dev/sourcebot',
        path: 'auth.ts'
    }))).toBe(true);

    FILE_REFERENCE_REGEX.lastIndex = 0;
    expect(FILE_REFERENCE_REGEX.test(fileReferenceToString({
        repo: 'github.com/sourcebot-dev/sourcebot',
        path: 'auth.ts',
        range: {
            startLine: 45,
            endLine: 60,
        }
    }))).toBe(true);
});

test('groupMessageIntoSteps returns an empty array when there are no parts', () => {
    const parts: SBChatMessagePart[] = []

    const steps = groupMessageIntoSteps(parts);

    expect(steps).toEqual([]);
});

test('groupMessageIntoSteps returns a single group when there is only one step-start part', () => {
    const parts: SBChatMessagePart[] = [
        {
            type: 'step-start',
        },
        {
            type: 'text',
            text: 'Hello, world!',
        }
    ]

    const steps = groupMessageIntoSteps(parts);

    expect(steps).toEqual([
        [
            {
                type: 'step-start',
            },
            {
                type: 'text',
                text: 'Hello, world!',
            }
        ]
    ]);
});

test('groupMessageIntoSteps returns a multiple groups when there is multiple step-start parts', () => {
    const parts: SBChatMessagePart[] = [
        {
            type: 'step-start',
        },
        {
            type: 'text',
            text: 'Hello, world!',
        },
        {
            type: 'step-start',
        },
        {
            type: 'text',
            text: 'Ok lets go',
        },
    ]

    const steps = groupMessageIntoSteps(parts);

    expect(steps).toEqual([
        [
            {
                type: 'step-start',
            },
            {
                type: 'text',
                text: 'Hello, world!',
            }
        ],
        [
            {
                type: 'step-start',
            },
            {
                type: 'text',
                text: 'Ok lets go',
            }
        ]
    ]);
});

test('groupMessageIntoSteps returns a single group when there is no step-start part', () => {
    const parts: SBChatMessagePart[] = [
        {
            type: 'text',
            text: 'Hello, world!',
        },
        {
            type: 'text',
            text: 'Ok lets go',
        },
    ]

    const steps = groupMessageIntoSteps(parts);

    expect(steps).toEqual([
        [
            {
                type: 'text',
                text: 'Hello, world!',
            },
            {
                type: 'text',
                text: 'Ok lets go',
            }
        ]
    ]);
});

test('getAnswerPartFromAssistantMessage returns text part when it starts with ANSWER_TAG while not streaming', () => {
    const message: SBChatMessage = {
        role: 'assistant',
        parts: [
            {
                type: 'text',
                text: 'Some initial text'
            },
            {
                type: 'text',
                text: `${ANSWER_TAG}This is the answer to your question.`
            }
        ]
    } as SBChatMessage;

    const result = getAnswerPartFromAssistantMessage(message, false);

    expect(result).toEqual({
        type: 'text',
        text: `This is the answer to your question.`
    });
});

test('getAnswerPartFromAssistantMessage returns text part when it starts with ANSWER_TAG while streaming', () => {
    const message: SBChatMessage = {
        role: 'assistant',
        parts: [
            {
                type: 'text',
                text: 'Some initial text'
            },
            {
                type: 'text',
                text: `${ANSWER_TAG}This is the answer to your question.`
            }
        ]
    } as SBChatMessage;

    const result = getAnswerPartFromAssistantMessage(message, true);

    expect(result).toEqual({
        type: 'text',
        text: `This is the answer to your question.`
    });
});

test('getAnswerPartFromAssistantMessage returns last text part as fallback when not streaming and no ANSWER_TAG', () => {
    const message: SBChatMessage = {
        role: 'assistant',
        parts: [
            {
                type: 'text',
                text: 'First text part'
            },
            {
                type: 'tool-call',
                id: 'call-1',
                name: 'search',
                args: {}
            },
            {
                type: 'text',
                text: 'This is the last text part without answer tag'
            }
        ]
    } as SBChatMessage;

    const result = getAnswerPartFromAssistantMessage(message, false);

    expect(result).toEqual({
        type: 'text',
        text: 'This is the last text part without answer tag'
    });
});

test('getAnswerPartFromAssistantMessage returns undefined when streaming and no ANSWER_TAG', () => {
    const message: SBChatMessage = {
        role: 'assistant',
        parts: [
            {
                type: 'text',
                text: 'Some text without answer tag'
            },
            {
                type: 'text',
                text: 'Another text part'
            }
        ]
    } as SBChatMessage;

    const result = getAnswerPartFromAssistantMessage(message, true);

    expect(result).toBeUndefined();
});

test('repairReferences fixes missing colon after @file', () => {
    const input = 'See the function in @file{github.com/sourcebot-dev/sourcebot::auth.ts} for details.';
    const expected = 'See the function in @file:{github.com/sourcebot-dev/sourcebot::auth.ts} for details.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences fixes missing colon with range', () => {
    const input = 'Check @file{github.com/sourcebot-dev/sourcebot::config.ts:15-20} for the configuration.';
    const expected = 'Check @file:{github.com/sourcebot-dev/sourcebot::config.ts:15-20} for the configuration.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences fixes missing braces around filename', () => {
    const input = 'The logic is in @file:github.com/sourcebot-dev/sourcebot::utils.js and handles validation.';
    const expected = 'The logic is in @file:{github.com/sourcebot-dev/sourcebot::utils.js} and handles validation.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences fixes missing braces with path', () => {
    const input = 'Look at @file:github.com/sourcebot-dev/sourcebot::src/components/Button.tsx for the component.';
    const expected = 'Look at @file:{github.com/sourcebot-dev/sourcebot::src/components/Button.tsx} for the component.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences removes multiple ranges keeping only first', () => {
    const input = 'See @file:{github.com/sourcebot-dev/sourcebot::service.ts:10-15,20-25,30-35} for implementation.';
    const expected = 'See @file:{github.com/sourcebot-dev/sourcebot::service.ts:10-15} for implementation.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences fixes malformed triple number ranges', () => {
    const input = 'Check @file:{github.com/sourcebot-dev/sourcebot::handler.ts:5-10-15} for the logic.';
    const expected = 'Check @file:{github.com/sourcebot-dev/sourcebot::handler.ts:5-10} for the logic.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences handles multiple citations in same text', () => {
    const input = 'See @file{github.com/sourcebot-dev/sourcebot::auth.ts} and @file:github.com/sourcebot-dev/sourcebot::config.js for setup details.';
    const expected = 'See @file:{github.com/sourcebot-dev/sourcebot::auth.ts} and @file:{github.com/sourcebot-dev/sourcebot::config.js} for setup details.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences leaves correctly formatted citations unchanged', () => {
    const input = 'The function @file:{github.com/sourcebot-dev/sourcebot::utils.ts:42-50} handles validation correctly.';
    expect(repairReferences(input)).toBe(input);
});

test('repairReferences handles edge cases with spaces and punctuation', () => {
    const input = 'Functions like @file:github.com/sourcebot-dev/sourcebot::helper.ts, @file{github.com/sourcebot-dev/sourcebot::main.js}, and @file:{github.com/sourcebot-dev/sourcebot::app.ts:1-5,10-15} work.';
    const expected = 'Functions like @file:{github.com/sourcebot-dev/sourcebot::helper.ts}, @file:{github.com/sourcebot-dev/sourcebot::main.js}, and @file:{github.com/sourcebot-dev/sourcebot::app.ts:1-5} work.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences returns empty string unchanged', () => {
    expect(repairReferences('')).toBe('');
});

test('repairReferences returns text without citations unchanged', () => {
    const input = 'This is just regular text without any file references.';
    expect(repairReferences(input)).toBe(input);
});

test('repairReferences handles complex file paths correctly', () => {
    const input = 'Check @file:github.com/sourcebot-dev/sourcebot::src/components/ui/Button/index.tsx for implementation.';
    const expected = 'Check @file:{github.com/sourcebot-dev/sourcebot::src/components/ui/Button/index.tsx} for implementation.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences handles files with numbers and special characters', () => {
    const input = 'See @file{github.com/sourcebot-dev/sourcebot::utils-v2.0.1.ts} and @file:github.com/sourcebot-dev/sourcebot::config_2024.json for setup.';
    const expected = 'See @file:{github.com/sourcebot-dev/sourcebot::utils-v2.0.1.ts} and @file:{github.com/sourcebot-dev/sourcebot::config_2024.json} for setup.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences handles citation at end of sentence', () => {
    const input = 'The implementation is in @file:github.com/sourcebot-dev/sourcebot::helper.ts.';
    const expected = 'The implementation is in @file:{github.com/sourcebot-dev/sourcebot::helper.ts}.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences preserves already correct citations with ranges', () => {
    const input = 'The function @file:{github.com/sourcebot-dev/sourcebot::utils.ts:10-20} and variable @file:{github.com/sourcebot-dev/sourcebot::config.js:5} work correctly.';
    expect(repairReferences(input)).toBe(input);
});

test('repairReferences handles extra closing parenthesis', () => {
    const input = 'See @file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts:5-6)} for details.';
    const expected = 'See @file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts:5-6} for details.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences handles extra colon at end of range', () => {
    const input = 'See @file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts:5-6:} for details.';
    const expected = 'See @file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts:5-6} for details.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences handles inline code blocks around file references', () => {
    const input = 'See `@file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts}` for details.';
    const expected = 'See @file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts} for details.';
    expect(repairReferences(input)).toBe(expected);
});

test('repairReferences handles malformed inline code blocks', () => {
    const input = 'See `@file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts`} for details.';
    const expected = 'See @file:{github.com/sourcebot-dev/sourcebot::packages/web/src/auth.ts} for details.';
    expect(repairReferences(input)).toBe(expected);
});

// References to a file on another branch, tag or commit: @file:{repo@revision::path}

const fileSource = (revision: string) => ({ type: 'file' as const, repo: 'github.com/acme/app', path: 'src/retry.ts', name: 'retry.ts', revision });

test('fileReferenceToString adds the revision unless it is the default branch', () => {
    expect(fileReferenceToString({ repo: 'github.com/acme/app', revision: 'release/2.3', path: 'src/retry.ts', range: { startLine: 10, endLine: 20 } }))
        .toBe('@file:{github.com/acme/app@release/2.3::src/retry.ts:10-20}');
    expect(fileReferenceToString({ repo: 'github.com/acme/app', revision: 'HEAD', path: 'src/retry.ts' }))
        .toBe('@file:{github.com/acme/app::src/retry.ts}');
});

test('references with a revision match FILE_REFERENCE_REGEX and are parsed back', () => {
    const text = 'See @file:{github.com/acme/app@release/2.3::src/retry.ts:10-20}.';
    // The regex is global: earlier .test() calls move its lastIndex, which matchAll copies.
    FILE_REFERENCE_REGEX.lastIndex = 0;
    const [match] = [...text.matchAll(FILE_REFERENCE_REGEX)];
    expect(match).toBeDefined();
    const reference = createFileReference({ repo: match[1], path: match[2], startLine: match[3], endLine: match[4] });
    expect(reference).toMatchObject({ repo: 'github.com/acme/app', revision: 'release/2.3', path: 'src/retry.ts', range: { startLine: 10, endLine: 20 } });
    expect(reference.id).not.toBe(createFileReference({ repo: 'github.com/acme/app', path: 'src/retry.ts', startLine: '10', endLine: '20' }).id);
});

test('parseReferenceRepo splits at the first @', () => {
    expect(parseReferenceRepo('github.com/acme/app')).toEqual({ repo: 'github.com/acme/app' });
    expect(parseReferenceRepo('github.com/acme/app@feature@2')).toEqual({ repo: 'github.com/acme/app', revision: 'feature@2' });
    expect(parseReferenceRepo('github.com/acme/app@HEAD')).toEqual({ repo: 'github.com/acme/app' });
    expect(parseReferenceRepo('github.com/acme/app@')).toEqual({ repo: 'github.com/acme/app@' });
});

test('tryResolveFileReference picks the cited revision, else the default branch', () => {
    const sources = [fileSource('release/2.3'), fileSource('HEAD')];
    const onBranch = createFileReference({ repo: 'github.com/acme/app@release/2.3', path: 'src/retry.ts' });
    const onDefault = createFileReference({ repo: 'github.com/acme/app', path: 'src/retry.ts' });
    expect(tryResolveFileReference(onBranch, sources)?.revision).toBe('release/2.3');
    expect(tryResolveFileReference(onDefault, sources)?.revision).toBe('HEAD');
    // Full ref names name the same revision.
    expect(tryResolveFileReference(createFileReference({ repo: 'github.com/acme/app@refs/heads/release/2.3', path: 'src/retry.ts' }), sources)?.revision).toBe('release/2.3');
});

test('tryResolveFileReference prefers the cited path over a longer path ending with it', () => {
    const at = (path: string, revision = 'HEAD') => ({ type: 'file' as const, repo: 'github.com/acme/app', path, name: path.split('/').pop()!, revision });
    const nested = at('pkg/sub/go.mod');
    const root = at('go.mod');
    expect(tryResolveFileReference(createFileReference({ repo: 'github.com/acme/app', path: 'go.mod' }), [nested, root])?.path).toBe('go.mod');
    // A shortened path still resolves to the file it ends.
    expect(tryResolveFileReference(createFileReference({ repo: 'github.com/acme/app', path: 'sub/go.mod' }), [nested, root])?.path).toBe('pkg/sub/go.mod');
    // Only whole path segments match.
    expect(tryResolveFileReference(createFileReference({ repo: 'github.com/acme/app', path: 'go.mod' }), [at('pkg/xgo.mod')])).toBeUndefined();
});

test('tryResolveFileReference falls back to wherever the file was read', () => {
    // Read only on the branch, cited without a revision: the branch.
    expect(tryResolveFileReference(createFileReference({ repo: 'github.com/acme/app', path: 'src/retry.ts' }), [fileSource('dev')])?.revision).toBe('dev');
    // Cited at a revision it was not read at: link to the cited revision.
    expect(tryResolveFileReference(createFileReference({ repo: 'github.com/acme/app@v2.0.0', path: 'src/retry.ts' }), [fileSource('HEAD')])?.revision).toBe('v2.0.0');
    // Not read at all.
    expect(tryResolveFileReference(createFileReference({ repo: 'github.com/acme/app@v2.0.0', path: 'src/other.ts' }), [fileSource('HEAD')])).toBeUndefined();
});

test('isSameFileSource compares the revision too', () => {
    expect(isSameFileSource(fileSource('dev'), fileSource('refs/heads/dev'))).toBe(true);
    expect(isSameFileSource(fileSource('dev'), fileSource('HEAD'))).toBe(false);
});

test('convertLLMOutputToPortableMarkdown links references at their revision', () => {
    const markdown = convertLLMOutputToPortableMarkdown(
        'See @file:{github.com/acme/app@release/2.3::src/retry.ts:10-20}.',
        'https://code.example.com',
        [fileSource('release/2.3'), fileSource('HEAD')],
    );
    expect(markdown).toContain('[retry.ts:10-20](https://code.example.com/');
    expect(markdown).toContain('release/2.3');
    expect(markdown).not.toContain('@file:');
});

test('resolveFileReference opens a cited file that is not among the sources', () => {
    const reference = (repo: string, path: string) => createFileReference({ repo, path, startLine: '3' });
    // A file that was read still wins.
    expect(resolveFileReference(reference('github.com/acme/app', 'src/retry.ts'), [fileSource('dev')]).revision).toBe('dev');
    // Not read: the cited file itself, at the cited revision.
    expect(resolveFileReference(reference('github.com/acme/app@v2.0.0', 'src/other.ts'), [])).toEqual({
        type: 'file', repo: 'github.com/acme/app', path: 'src/other.ts', name: 'other.ts', revision: 'v2.0.0',
    });
    expect(resolveFileReference(reference('github.com/acme/app', 'src/other.ts'), []).revision).toBe('HEAD');
    // Shortened repository names are completed, whole segments only.
    const known = ['github.com/acme/my-api', 'github.com/Acme/API', 'github.com/other/api'];
    expect(resolveFileReference(reference('api', 'main.go'), [], known).repo).toBe('github.com/Acme/API');
    expect(resolveFileReference(reference('acme/api', 'main.go'), [], known).repo).toBe('github.com/Acme/API');
    expect(resolveFileReference(reference('unknown', 'main.go'), [], known).repo).toBe('unknown');
});

test('createFileReference accepts paths written from the root', () => {
    const [plain, absolute, dotted, hidden] = ['src/a.ts', '/src/a.ts', './src/a.ts', '.github/ci.yml']
        .map((path) => createFileReference({ repo: 'github.com/acme/app', path }));
    expect(absolute).toEqual(plain);
    expect(dotted).toEqual(plain);
    expect(hidden.path).toBe('.github/ci.yml');
});

test('references to a repository on a code host with a port', () => {
    const text = 'See @file:{gitlab.corp:8443/team/app@release/2.3::src/a.ts:10-20} and @file:{gitlab.corp:8443/team/app::b.ts}.';
    const references = [...repairReferences(text).matchAll(new RegExp(FILE_REFERENCE_REGEX))]
        .map(([, repo, path, startLine, endLine]) => createFileReference({ repo, path, startLine, endLine }));
    expect(references).toMatchObject([
        { repo: 'gitlab.corp:8443/team/app', revision: 'release/2.3', path: 'src/a.ts', range: { startLine: 10, endLine: 20 } },
        { repo: 'gitlab.corp:8443/team/app', path: 'b.ts' },
    ]);
});
