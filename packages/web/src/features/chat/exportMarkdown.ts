import { getBrowsePath } from "@/app/(app)/browse/hooks/utils";
import { FileSource, SBChatMessage, Source } from "./types";
import { extractFileReferences } from "./useExtractReferences";
import { pairMessages } from "./useMessagePairs";
import { convertLLMOutputToPortableMarkdown, getAnswerPartFromAssistantMessage, repairReferences, tryResolveFileReference } from "./utils";

/** Localized text used in exported files. */
export type ChatExportLabels = {
    question: string;
    answer: string;
    referencedFiles: string;
    attachments: string;
    images: (count: number) => string;
    noAnswer: string;
};

export type QuestionAnswer = {
    question: string;
    attachmentNames: string[];
    imageCount: number;
    /** The answer text as produced by the model (with `@file:{...}` references), or undefined if there is none. */
    answerText?: string;
    /** File sources the answer's references are resolved against. */
    sources: FileSource[];
};

/** File sources referenced by an answer, de-duplicated, in order of first reference. */
export const getReferencedFileSources = (answerText: string, sources: FileSource[]): FileSource[] => {
    const referenced: FileSource[] = [];
    for (const reference of extractFileReferences(answerText)) {
        const source = tryResolveFileReference(reference, sources);
        if (source && !referenced.some((file) => file.repo === source.repo && file.path === source.path && file.revision === source.revision)) {
            referenced.push(source);
        }
    }
    return referenced;
}

/** Collects the question, attachments, answer and sources of each user/assistant pair. */
export const getQuestionAnswers = (messages: SBChatMessage[]): QuestionAnswer[] => {
    const fileSources = messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === 'data-source')
        .map((part) => part.data)
        .filter((source: Source): source is FileSource => source.type === 'file');

    return pairMessages(messages).map(([userMessage, assistantMessage]) => {
        const firstPart = userMessage.parts[0];
        const answerPart = assistantMessage ? getAnswerPartFromAssistantMessage(assistantMessage, false) : undefined;
        return {
            question: firstPart?.type === 'text' ? firstPart.text : '',
            attachmentNames: userMessage.parts.filter((part) => part.type === 'data-attachment').map((part) => part.data.name),
            imageCount: userMessage.parts.filter((part) => part.type === 'data-image').length,
            answerText: answerPart ? repairReferences(answerPart.text) : undefined,
            sources: fileSources,
        };
    });
}

const buildSection = (item: QuestionAnswer, baseUrl: string, labels: ChatExportLabels, number?: number): string => {
    const suffix = number === undefined ? '' : ` ${number}`;
    const lines: string[] = [`## ${labels.question}${suffix}`, '', item.question.trim()];

    const extras = [
        item.attachmentNames.length > 0 ? `${labels.attachments}: ${item.attachmentNames.join(', ')}` : undefined,
        item.imageCount > 0 ? labels.images(item.imageCount) : undefined,
    ].filter(Boolean);
    if (extras.length > 0) {
        lines.push('', `_${extras.join(' · ')}_`);
    }

    lines.push('', `## ${labels.answer}${suffix}`, '');
    if (!item.answerText) {
        lines.push(`_${labels.noAnswer}_`);
        return lines.join('\n');
    }

    const referenced = getReferencedFileSources(item.answerText, item.sources);
    lines.push(convertLLMOutputToPortableMarkdown(item.answerText, baseUrl, referenced));

    if (referenced.length > 0) {
        lines.push('', `**${labels.referencedFiles}**`, '');
        for (const source of referenced) {
            const path = getBrowsePath({ repoName: source.repo, revisionName: source.revision, path: source.path, pathType: 'blob' });
            lines.push(`- [${source.repo}/${source.path}](${baseUrl}${path})`);
        }
    }
    return lines.join('\n');
}

/** Markdown for a single question and its answer. */
export const buildQuestionAnswerMarkdown = (item: QuestionAnswer, baseUrl: string, labels: ChatExportLabels): string => {
    return `${buildSection(item, baseUrl, labels)}\n`;
}

/** Markdown for a whole chat: the title, then every question and answer. */
export const buildChatMarkdown = ({ title, items, baseUrl, labels }: {
    title: string;
    items: QuestionAnswer[];
    baseUrl: string;
    labels: ChatExportLabels;
}): string => {
    const numbered = items.length > 1;
    const sections = items.map((item, index) => buildSection(item, baseUrl, labels, numbered ? index + 1 : undefined));
    return `# ${title.trim()}\n\n${sections.join('\n\n---\n\n')}\n`;
}

/** A file name derived from free text, safe on Windows, macOS, Linux and iOS. */
export const toExportFileName = (text: string, fallback: string): string => {
    const name = text
        .split('\n')[0]
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60)
        .trim()
        .replace(/^\.+/, '');
    return `${name || fallback}.md`;
}

/**
 * Downloads text as a file. Uses a blob link instead of the clipboard or other
 * APIs that need a secure context, so it works over plain HTTP as well.
 */
export const downloadTextFile = (fileName: string, content: string) => {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoking immediately can cancel the download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
