import { describe, expect, test } from 'vitest';
import { buildChatMarkdown, buildQuestionAnswerMarkdown, ChatExportLabels, getQuestionAnswers, toExportFileName } from './exportMarkdown';
import { SBChatMessage } from './types';

const labels: ChatExportLabels = {
    question: '问题',
    answer: '回答',
    referencedFiles: '引用的文件',
    attachments: '附件',
    images: (count) => `${count} 张图片`,
    noAnswer: '没有回答',
};

const source = { type: 'file' as const, repo: 'github.com/acme/api', path: 'src/retry.ts', name: 'retry.ts', revision: 'main' };

const messages = [
    {
        id: 'u1',
        role: 'user',
        parts: [
            { type: 'text', text: '重试逻辑在哪？' },
            { type: 'data-source', data: source },
            { type: 'data-attachment', data: { name: 'error.log', mediaType: 'text/plain', content: 'x', size: 1 } },
            { type: 'data-image', data: {} },
        ],
    },
    {
        id: 'a1',
        role: 'assistant',
        parts: [
            { type: 'text', text: '思考<!--answer-->在 @file:{github.com/acme/api::src/retry.ts:10-20} 和 @file{github.com/acme/api::src/retry.ts}。' },
        ],
    },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: '第二个问题' }] },
] as unknown as SBChatMessage[];

describe('chat export', () => {
    test('collects questions, attachments and answers', () => {
        const items = getQuestionAnswers(messages);
        expect(items).toHaveLength(2);
        expect(items[0]).toMatchObject({ question: '重试逻辑在哪？', attachmentNames: ['error.log'], imageCount: 1 });
        // The answer tag is stripped and malformed references are repaired.
        expect(items[0].answerText).toBe('在 @file:{github.com/acme/api::src/retry.ts:10-20} 和 @file:{github.com/acme/api::src/retry.ts}。');
        expect(items[1].answerText).toBeUndefined();
    });

    test('builds a single question and answer with links and referenced files', () => {
        const [item] = getQuestionAnswers(messages);
        const markdown = buildQuestionAnswerMarkdown(item, 'http://10.0.0.5:3000', labels);
        expect(markdown).toContain('## 问题\n\n重试逻辑在哪？\n\n_附件: error.log · 1 张图片_');
        expect(markdown).toContain('[retry.ts:10-20](http://10.0.0.5:3000/');
        expect(markdown).toContain('**引用的文件**\n\n- [github.com/acme/api/src/retry.ts](http://10.0.0.5:3000/');
        // De-duplicated: referenced twice, listed once.
        expect(markdown.match(/^- \[/gm)).toHaveLength(1);
        expect(markdown).not.toContain('@file');
    });

    test('builds a whole chat with numbered sections', () => {
        const markdown = buildChatMarkdown({ title: '重试', items: getQuestionAnswers(messages), baseUrl: '', labels });
        expect(markdown.startsWith('# 重试\n\n## 问题 1')).toBe(true);
        expect(markdown).toContain('\n\n---\n\n## 问题 2\n\n第二个问题\n\n## 回答 2\n\n_没有回答_');
    });

    test('makes safe file names', () => {
        expect(toExportFileName('a/b: c?\nsecond line', 'chat')).toBe('a b c.md');
        expect(toExportFileName('  ', '对话')).toBe('对话.md');
        expect(toExportFileName('x'.repeat(100), 'chat')).toBe(`${'x'.repeat(60)}.md`);
    });
});
