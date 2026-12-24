import { BrowseHighlightRange, getBrowsePath } from "@/app/(app)/browse/hooks/utils";
import { CreateUIMessage, TextUIPart, UIMessagePart } from "ai";
import { Descendant, Editor, Point, Range, Transforms } from "slate";
import { ANSWER_TAG, FILE_REFERENCE_PREFIX, FILE_REFERENCE_REGEX } from "./constants";
import {
    CustomEditor,
    CustomText,
    FileReference,
    FileSource,
    MentionData,
    MentionElement,
    ParagraphElement,
    SBChatMessage,
    SBChatMessagePart,
    SBChatMessageToolTypes,
    SearchScope,
    Source,
} from "./types";


export const insertMention = (editor: CustomEditor, data: MentionData, target?: Range | null) => {
    const mention: MentionElement = {
        type: 'mention',
        data,
        children: [{ text: '' }],
    }

    if (target) {
        Transforms.select(editor, target)
    }

    Transforms.insertNodes(editor, mention)
    Transforms.move(editor)
}

// @see: https://github.com/ianstormtaylor/slate/issues/4162#issuecomment-1127062098
export function word(
    editor: CustomEditor,
    location: Range,
    options: {
        terminator?: string[]
        include?: boolean
        directions?: 'both' | 'left' | 'right'
    } = {},
): Range | undefined {
    const { terminator = [' '], include = false, directions = 'both' } = options

    const { selection } = editor
    if (!selection) return

    // Get start and end, modify it as we move along.
    let [start, end] = Range.edges(location)

    let point: Point = start

    function move(direction: 'right' | 'left'): boolean {
        const next =
            direction === 'right'
                ? Editor.after(editor, point, {
                    unit: 'character',
                })
                : Editor.before(editor, point, { unit: 'character' })

        const wordNext =
            next &&
            Editor.string(
                editor,
                direction === 'right' ? { anchor: point, focus: next } : { anchor: next, focus: point },
            )

        const last = wordNext && wordNext[direction === 'right' ? 0 : wordNext.length - 1]
        if (next && last && !terminator.includes(last)) {
            point = next

            if (point.offset === 0) {
                // Means we've wrapped to beginning of another block
                return false
            }
        } else {
            return false
        }

        return true
    }

    // Move point and update start & end ranges

    // Move forwards
    if (directions !== 'left') {
        point = end
        while (move('right'));
        end = point
    }

    // Move backwards
    if (directions !== 'right') {
        point = start
        while (move('left'));
        start = point
    }

    if (include) {
        return {
            anchor: Editor.before(editor, start, { unit: 'offset' }) ?? start,
            focus: Editor.after(editor, end, { unit: 'offset' }) ?? end,
        }
    }

    return { anchor: start, focus: end }
}

export const isMentionElement = (element: Descendant): element is MentionElement => {
    return 'type' in element && element.type === 'mention';
}

export const isCustomTextElement = (element: Descendant): element is CustomText => {
    return 'text' in element && typeof element.text === 'string';
}

export const isParagraphElement = (element: Descendant): element is ParagraphElement => {
    return 'type' in element && element.type === 'paragraph';
}

export const slateContentToString = (children: Descendant[]): string => {
    return children.map((child) => {
        if (isCustomTextElement(child)) {
            return child.text;
        }

        else if (isMentionElement(child)) {
            const { type } = child.data;

            switch (type) {
                case 'file':
                    return `${fileReferenceToString({ repo: child.data.repo, path: child.data.path })} `;
                case 'skill':
                    return `/${child.data.name} `;
            }
        }

        else if (isParagraphElement(child)) {
            return `${slateContentToString(child.children)}\n`;
        }

        else {
            return "";
        }
    }).join("");
}

export const getAllMentionElements = (children: Descendant[]): MentionElement[] => {
    return children.flatMap((child) => {
        if (isCustomTextElement(child)) {
            return [];
        }

        if (isMentionElement(child)) {
            return [child];
        }

        return getAllMentionElements(child.children);
    });
}

// @see: https://stackoverflow.com/a/74102147
export const resetEditor = (editor: CustomEditor) => {
    const point = { path: [0, 0], offset: 0 }
    editor.selection = { anchor: point, focus: point };
    editor.history = { redos: [], undos: [] };
    editor.children = [{
        type: "paragraph",
        children: [{ text: "" }]
    }];
}

export const addLineNumbers = (source: string, lineOffset = 1) => {
    return source.split('\n').map((line, index) => `${index + lineOffset}: ${line}`).join('\n');
}

export const createUIMessage = (
    text: string,
    mentions: MentionData[],
    selectedSearchScopes: SearchScope[],
): CreateUIMessage<SBChatMessage> => {
    // Converts applicable mentions into sources.
    const sources: Source[] = mentions
        .map((mention) => {
            if (mention.type === 'file') {
                const fileSource: FileSource = {
                    type: 'file',
                    path: mention.path,
                    repo: mention.repo,
                    name: mention.name,
                    revision: mention.revision,
                }
                return fileSource;
            }

            return undefined;
        })
        .filter((source) => source !== undefined);

    return {
        role: 'user',
        parts: [
            {
                type: 'text',
                text,
            },
            ...sources.map((data) => ({
                type: 'data-source',
                data,
            })) as UIMessagePart<{ source: Source }, SBChatMessageToolTypes>[],
            ...mentions
                .filter((mention) => mention.type === 'skill')
                // Dedupe in case the same skill is mentioned more than once.
                .filter((mention, index, all) => all.findIndex((other) => other.id === mention.id) === index)
                .map((mention) => ({
                    type: 'data-skill' as const,
                    data: { id: mention.id, name: mention.name },
                })),
        ],
        metadata: {
            selectedSearchScopes,
        },
    }
}

/** The default branch: no revision in references. */
const isDefaultRevision = (revision: string | undefined) => !revision || revision === 'HEAD';

/**
 * Splits the repository part of a reference: `repo`, or `repo@revision` on
 * another branch, tag or commit (split at the first `@`).
 */
export const parseReferenceRepo = (value: string): { repo: string, revision?: string } => {
    const index = value.indexOf('@');
    if (index <= 0 || index === value.length - 1) {
        return { repo: value };
    }
    const revision = value.slice(index + 1);
    return isDefaultRevision(revision) ? { repo: value.slice(0, index) } : { repo: value.slice(0, index), revision };
};

const repoWithRevision = (repo: string, revision: string | undefined) =>
    isDefaultRevision(revision) ? repo : `${repo}@${revision}`;

export const getFileReferenceId = ({ repo, revision, path, range }: Omit<FileReference, 'type' | 'id'>) => {
    return `file-reference-${repoWithRevision(repo, revision)}::${path}${range ? `-${range.startLine}-${range.endLine}` : ''}`;
}

export const fileReferenceToString = ({ repo, revision, path, range }: Omit<FileReference, 'type' | 'id'>) => {
    return `${FILE_REFERENCE_PREFIX}{${repoWithRevision(repo, revision)}::${path}${range ? `:${range.startLine}-${range.endLine}` : ''}}`;
}

/** Creates a reference from the parts of FILE_REFERENCE_REGEX; `repo` may be `repo@revision`. */
export const createFileReference = ({ repo: repoPart, path: pathPart, startLine, endLine }: { repo: string, path: string, startLine?: string, endLine?: string }): FileReference => {
    const { repo, revision } = parseReferenceRepo(repoPart.trim());
    // Paths are relative to the repository root, but models sometimes write `/src/x.ts` or `./src/x.ts`.
    const path = pathPart.trim().replace(/^(?:\.?\/)+/, '');
    const range = startLine && endLine ? {
        startLine: parseInt(startLine),
        endLine: parseInt(endLine),
    } : startLine ? {
        startLine: parseInt(startLine),
        endLine: parseInt(startLine),
    } : undefined;

    return {
        type: 'file',
        id: getFileReferenceId({ repo, revision, path, range }),
        repo,
        ...(revision ? { revision } : {}),
        path,
        range,
    }
}

/**
 * Converts LLM text that includes references (e.g., @file:...) into a portable
 * Markdown format. Practically, this means converting references into Markdown
 * links and removing the answer tag.
 */
export const convertLLMOutputToPortableMarkdown = (text: string, baseUrl: string, sources: FileSource[]): string => {
    return text
        .replace(ANSWER_TAG, '')
        .replace(FILE_REFERENCE_REGEX, (_, repoPart, fileName, startLine, endLine) => {
            const reference = createFileReference({
                repo: repoPart,
                path: fileName,
                startLine,
                endLine
            });
            const source = tryResolveFileReference(reference, sources);
            if (!source) {
                return fileName;
            }

            let linkText = source.name;
            if (startLine) {
                if (endLine && startLine !== endLine) {
                    linkText += `:${startLine}-${endLine}`;
                } else {
                    linkText += `:${startLine}`;
                }
            }

            // Construct highlight range for line numbers
            const highlightRange: BrowseHighlightRange | undefined = startLine ? {
                start: { lineNumber: parseInt(startLine) },
                end: { lineNumber: parseInt(endLine || startLine) },
            } : undefined;

            // Construct full browse URL
            const browsePath = getBrowsePath({
                repoName: source.repo,
                revisionName: source.revision,
                path: fileName,
                pathType: 'blob',
                highlightRange,
            });

            const fullUrl = `${baseUrl}${browsePath}`;
            return `[${linkText}](${fullUrl})`;
        })
        .trim();
}

// Groups message parts into groups based on step-start delimiters.
export const groupMessageIntoSteps = (parts: SBChatMessagePart[]) => {
    if (!parts || parts.length === 0) {
        return [];
    }

    const steps: SBChatMessagePart[][] = [];
    let currentStep: SBChatMessagePart[] = [];

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];

        if (part.type === 'step-start') {
            if (currentStep.length > 0) {
                steps.push([...currentStep]);
            }
            currentStep = [part];
        } else {
            currentStep.push(part);
        }
    }

    if (currentStep.length > 0) {
        steps.push(currentStep);
    }

    return steps;
}

// LLMs like to not follow instructions... this takes care of some common mistakes they tend to make.
export const repairReferences = (text: string): string => {
    return text
        // Fix missing colon: @file{...} -> @file:{...}
        .replace(/@file\{([^}]+)\}/g, '@file:{$1}')
        // Fix missing braces: @file:filename -> @file:{filename}
        .replace(/@file:([^\s{]\S*?)(\s|[,;!?](?:\s|$)|\.(?:\s|$)|$)/g, '@file:{$1}$2')
        // Fix multiple ranges: keep only first range
        .replace(/@file:\{(.+?):(\d+-\d+),[\d,-]+\}/g, '@file:{$1:$2}')
        // Fix malformed ranges
        .replace(/@file:\{(.+?):(\d+)-(\d+)-(\d+)\}/g, '@file:{$1:$2-$3}')
        // Fix extra closing parenthesis: @file:{...)} -> @file:{...}
        .replace(/@file:\{([^}]+)\)\}/g, '@file:{$1}')
        // Fix extra colon at end: @file:{...range:} -> @file:{...range}
        .replace(/@file:\{(.+?):(\d+(?:-\d+)?):?\}/g, '@file:{$1:$2}')
        // Fix inline code blocks around file references: `@file:{...}` -> @file:{...}
        .replace(/`(@file:\{[^}]+\})`/g, '$1')
        // Fix malformed inline code blocks: `@file:{...`} -> @file:{...}
        .replace(/`(@file:\{[^`]+)`\}/g, '$1}');
};

// Attempts to find the part of the assistant's message
// that contains the answer.
export const getAnswerPartFromAssistantMessage = (message: SBChatMessage, isStreaming: boolean): TextUIPart | undefined => {
    const lastTextPart = message.parts
        .findLast((part) => part.type === 'text')

    if (lastTextPart?.text.includes(ANSWER_TAG)) {
        const answerIndex = lastTextPart.text.indexOf(ANSWER_TAG);
        const answer = lastTextPart.text.substring(answerIndex + ANSWER_TAG.length);
        return {
            ...lastTextPart,
            text: answer
        };
    }

    // If the agent did not include the answer tag, then fallback to using the last text part.
    // Only do this when we are no longer streaming since the agent may still be thinking.
    if (!isStreaming && lastTextPart) {
        return lastTextPart;
    }

    return undefined;
}

/**
 * Generates a unique key given a LanguageModelInfo object.
 */
export { getLanguageModelKey } from "@/features/llm/types";

/**
 * Given a file reference and a list of file sources, attempts to resolve the file source that the reference points to.
 */
export const tryResolveFileReference = (reference: FileReference, sources: FileSource[]): FileSource | undefined => {
    const matching = (repo: string) => {
        const inRepo = sources.filter((source) => source.repo.endsWith(repo));
        // The cited path itself, else a file whose path ends with it (a shortened path):
        // citing `go.mod` must not resolve to `pkg/x/go.mod` when `go.mod` was read.
        const exact = inRepo.filter((source) => source.path === reference.path);
        return exact.length > 0
            ? exact
            : inRepo.filter((source) => source.path.endsWith(`/${reference.path}`));
    };

    if (reference.revision) {
        const revision = normalizeRevisionName(reference.revision);
        const candidates = matching(reference.repo);
        const exact = candidates.find((source) => normalizeRevisionName(source.revision) === revision);
        if (exact) {
            return exact;
        }
        // An `@` that is part of the repository name rather than a revision.
        const [whole] = matching(`${reference.repo}@${reference.revision}`);
        if (whole) {
            return whole;
        }
        // The file was read at another revision: link to the cited one.
        return candidates.length > 0 ? { ...candidates[0], revision: reference.revision } : undefined;
    }

    // No revision: the default branch first, else wherever the file was read.
    const candidates = matching(reference.repo);
    return candidates.find((source) => isDefaultRevision(source.revision)) ?? candidates[0];
};

/**
 * Like tryResolveFileReference, but a reference to a file that is not among the
 * sources (e.g. only seen in search results or read by a sub-agent) resolves to
 * the cited file itself, so that it can still be opened. Whether it exists is
 * only known once it is loaded.
 *
 * @param knownRepos full repository names to complete a shortened name with, most relevant first.
 */
export const resolveFileReference = (reference: FileReference, sources: FileSource[], knownRepos: string[] = []): FileSource => {
    const resolved = tryResolveFileReference(reference, sources);
    if (resolved) {
        return resolved;
    }

    const repos = [...sources.map((source) => source.repo), ...knownRepos];
    const cited = reference.repo.toLowerCase();
    const repo = repos.find((name) => name === reference.repo)
        ?? repos.find((name) => name.toLowerCase() === cited || name.toLowerCase().endsWith(`/${cited}`))
        ?? reference.repo;

    return {
        type: 'file',
        repo,
        path: reference.path,
        name: reference.path.split('/').pop() ?? reference.path,
        revision: reference.revision ?? 'HEAD',
    };
};

/** `refs/heads/x` and `refs/tags/x` name the same revision as `x`. */
const normalizeRevisionName = (revision: string | undefined) =>
    isDefaultRevision(revision) ? 'HEAD' : revision!.replace(/^refs\/(heads|tags)\//, '');

/** Whether two file sources are the same file at the same revision. */
export const isSameFileSource = (a: FileSource, b: FileSource) =>
    a.repo === b.repo && a.path === b.path && normalizeRevisionName(a.revision) === normalizeRevisionName(b.revision);
