import { describe, expect, test } from 'vitest';
import { markdownToMrkdwn, truncateMrkdwn } from './mrkdwn';
import { signSlackRequest, verifySlackSignature } from './signature';
import { stripMention } from './text';
import { formatSlackAnswer, formatSlackApprovalRequest, MAX_SLACK_ANSWER_LENGTH } from './format';

describe('verifySlackSignature', () => {
    const secret = 'shhh';
    const body = '{"type":"event_callback"}';
    const now = 1_800_000_000;
    const timestamp = String(now - 10);
    const signature = signSlackRequest(secret, timestamp, body);

    test('accepts a valid signature', () => {
        expect(verifySlackSignature({ signingSecret: secret, timestamp, signature, rawBody: body, nowSeconds: now })).toBe(true);
    });

    test('rejects a tampered body, a wrong secret or a missing header', () => {
        expect(verifySlackSignature({ signingSecret: secret, timestamp, signature, rawBody: body + ' ', nowSeconds: now })).toBe(false);
        expect(verifySlackSignature({ signingSecret: 'other', timestamp, signature, rawBody: body, nowSeconds: now })).toBe(false);
        expect(verifySlackSignature({ signingSecret: secret, timestamp: null, signature, rawBody: body, nowSeconds: now })).toBe(false);
        expect(verifySlackSignature({ signingSecret: secret, timestamp, signature: null, rawBody: body, nowSeconds: now })).toBe(false);
        expect(verifySlackSignature({ signingSecret: secret, timestamp, signature: 'v0=short', rawBody: body, nowSeconds: now })).toBe(false);
    });

    test('rejects old requests (replay protection)', () => {
        const old = String(now - 6 * 60);
        expect(verifySlackSignature({ signingSecret: secret, timestamp: old, signature: signSlackRequest(secret, old, body), rawBody: body, nowSeconds: now })).toBe(false);
    });
});

describe('markdownToMrkdwn', () => {
    test('converts headings, bold, links and bullets', () => {
        expect(markdownToMrkdwn('## Summary\n**Kryo** is used, see [Foo.java:10](https://x.dev/a?b=1&c=2).\n- one\n* two'))
            .toBe('*Summary*\n*Kryo* is used, see <https://x.dev/a?b=1&c=2|Foo.java:10>.\n• one\n• two');
    });

    test('escapes special characters outside code', () => {
        expect(markdownToMrkdwn('a < b && c > d')).toBe('a &lt; b &amp;&amp; c &gt; d');
    });

    test('leaves code untouched', () => {
        expect(markdownToMrkdwn('Use `**not bold**` and\n```ts\nconst a = b && c;\n```')).toBe('Use `**not bold**` and\n```\nconst a = b && c;\n```');
    });
});

describe('truncateMrkdwn', () => {
    test('keeps short text', () => {
        expect(truncateMrkdwn('short', 100)).toEqual({ text: 'short', truncated: false });
    });

    test('cuts at a line break and closes code fences', () => {
        const text = 'intro line\n```\n' + 'x\n'.repeat(100) + '```';
        const { text: cut, truncated } = truncateMrkdwn(text, 60);
        expect(truncated).toBe(true);
        expect((cut.match(/```/g) ?? []).length % 2).toBe(0);
        expect(cut.endsWith('…')).toBe(true);
    });
});

describe('stripMention', () => {
    test('removes mentions of the bot', () => {
        expect(stripMention('<@U123> how does auth work?', 'U123')).toBe('how does auth work?');
        expect(stripMention('hey <@U123|bot>, explain <@U999>', 'U123')).toBe('hey , explain <@U999>');
    });

    test('removes the leading mention when the bot id is unknown', () => {
        expect(stripMention('<@U123> question', undefined)).toBe('question');
    });

    test('decodes Slack escapes and links', () => {
        expect(stripMention('<@U1> compare a &lt; b &amp;&amp; see <https://x.dev/deepsearch/abc|link> and <https://y.dev>', 'U1'))
            .toBe('compare a < b && see https://x.dev/deepsearch/abc and https://y.dev');
    });
});

describe('formatSlackAnswer', () => {
    const base = {
        conversationUrl: 'https://code.example.com/deepsearch/c1',
        sources: [
            { type: 'search' as const, tool: 'grep', query: 'kryo' },
            { type: 'file' as const, repo: 'github.com/acme/rpc', path: 'src/Kryo.java', revision: 'main', name: 'Kryo.java' },
        ],
        artifacts: [],
    };

    test('converts the answer and links back to the app', () => {
        const text = formatSlackAnswer({ ...base, state: 'COMPLETED', answer: '**Kryo** in @file:{github.com/acme/rpc::src/Kryo.java:3}' });
        expect(text).toContain('*Kryo* in <https://code.example.com/browse/github.com/acme/rpc@main/-/blob/src%2FKryo.java?highlightRange=3%2C3|Kryo.java:3>');
        expect(text).toContain('_1 search(es) · 1 file(s) read · <https://code.example.com/deepsearch/c1|View in NexusCode>_');
        expect(text).not.toContain('Read the full answer');
    });

    test('truncates long answers', () => {
        const text = formatSlackAnswer({ ...base, state: 'COMPLETED', answer: 'line\n'.repeat(2000) });
        expect(text.length).toBeLessThan(MAX_SLACK_ANSWER_LENGTH + 500);
        expect(text).toContain('<https://code.example.com/deepsearch/c1|Read the full answer>');
    });

    test('lists exported files', () => {
        const text = formatSlackAnswer({ ...base, state: 'COMPLETED', answer: 'ok', artifacts: [{ name: 'a.csv', url: 'https://code.example.com/api/v1/deepsearch/artifacts/a1' }] });
        expect(text).toContain('Exported files: <https://code.example.com/api/v1/deepsearch/artifacts/a1|a.csv>');
    });

    test('reports failures and cancellations', () => {
        expect(formatSlackAnswer({ ...base, state: 'ERROR', errorMessage: 'quota' })).toContain(':warning: The research failed: quota');
        expect(formatSlackAnswer({ ...base, state: 'CANCELED' })).toContain('canceled');
    });
});

describe('formatSlackApprovalRequest', () => {
    test('links to the pilot results with the estimate of the rest', () => {
        const text = formatSlackApprovalRequest({
            conversationUrl: 'https://code.example.com/deepsearch/c1',
            description: 'Check GMV',
            pilotItems: 5,
            totalItems: 120,
            estimate: { remainingItems: 115, tokensPerItem: 30_000, tokens: 3_450_000, cost: [{ currency: 'USD', amount: 0.5 }], durationMs: 25 * 60_000, quota: 5.75 },
        });
        expect(text).toContain('a pilot of 5 of the 120 items of "Check GMV"');
        expect(text).toContain('the remaining 115 (about 3,450,000 tokens, 0.50 USD, 25 min)');
        expect(text).toContain('<https://code.example.com/deepsearch/c1|Review the pilot\'s results and decide>');
    });

    test('works without an estimate', () => {
        const text = formatSlackApprovalRequest({ conversationUrl: 'https://x/deepsearch/c1', description: 'd', pilotItems: 5, totalItems: 20 });
        expect(text).toContain('the remaining 15.');
    });

    test('asks to approve a batch that has not run yet', () => {
        const text = formatSlackApprovalRequest({ conversationUrl: 'https://x/deepsearch/c1', description: 'Check GMV', pilotItems: 0, totalItems: 3 });
        expect(text).toContain('waits for your approval to run a batch of 3 items, "Check GMV".');
    });
});
