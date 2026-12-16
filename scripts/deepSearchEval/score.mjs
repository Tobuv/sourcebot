#!/usr/bin/env node
/**
 * Scores a Deep Search answer of the consistency evaluation against
 * expected.json: reads the `<metric>-consistency.csv` file exported by the
 * question (columns repo, verdict, difference) and reports the recall of the
 * planted differences and the false positives.
 *
 * Usage:
 *   SOURCEBOT_URL=http://localhost:3000 SOURCEBOT_API_KEY=<key> \
 *     node scripts/deepSearchEval/score.mjs <conversationId>
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const conversationId = process.argv[2];
const baseUrl = (process.env.SOURCEBOT_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const apiKey = process.env.SOURCEBOT_API_KEY;
if (!conversationId || !apiKey) {
    console.error('Usage: SOURCEBOT_API_KEY=<key> [SOURCEBOT_URL=<url>] node scripts/deepSearchEval/score.mjs <conversationId>');
    process.exit(1);
}

const expected = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'expected.json'), 'utf8'));
const metric = expected.metric.toLowerCase();

const get = async (path) => {
    const response = await fetch(`${baseUrl}${path}`, { headers: { 'X-Sourcebot-Api-Key': apiKey } });
    if (!response.ok) {
        throw new Error(`GET ${path}: HTTP ${response.status} ${await response.text()}`);
    }
    return response;
};

/** Parses CSV with quoted fields (RFC 4180). */
const parseCsv = (text) => {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted) {
            if (char === '"' && text[i + 1] === '"') {
                field += '"';
                i++;
            } else if (char === '"') {
                quoted = false;
            } else {
                field += char;
            }
        } else if (char === '"') {
            quoted = true;
        } else if (char === ',') {
            row.push(field);
            field = '';
        } else if (char === '\n' || char === '\r') {
            if (char === '\r' && text[i + 1] === '\n') {
                i++;
            }
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += char;
        }
    }
    if (field || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows.filter((cells) => cells.some((cell) => cell.trim()));
};

const conversation = await (await get(`/api/v1/deepsearch/conversations/${conversationId}`)).json();
const question = conversation.questions.at(-1);
const artifact = question.artifacts.find((file) => file.name.toLowerCase() === `${metric}-consistency.csv`)
    ?? question.artifacts.find((file) => file.name.toLowerCase().endsWith('-consistency.csv'));
if (!artifact) {
    console.error(`No ${metric}-consistency.csv in the answer (files: ${question.artifacts.map((file) => file.name).join(', ') || 'none'}).`);
    process.exit(2);
}

const [header, ...rows] = parseCsv(await (await get(`/api/v1/deepsearch/artifacts/${artifact.id}?download=1`)).text());
const column = (name) => header.findIndex((cell) => cell.trim().toLowerCase() === name);
const [repoColumn, verdictColumn, differenceColumn] = [column('repo'), column('verdict'), column('difference')];
if (repoColumn < 0 || verdictColumn < 0) {
    console.error(`${artifact.name} has no repo and verdict columns (header: ${header.join(', ')}).`);
    process.exit(2);
}

// Repositories are matched by their last path segment (e.g. ".../report-svc-03").
const predicted = new Map(rows.map((cells) => [
    cells[repoColumn].trim().split('/').at(-1),
    { verdict: cells[verdictColumn].trim().toLowerCase(), difference: differenceColumn >= 0 ? cells[differenceColumn]?.trim() : '' },
]));

const results = Object.entries(expected.repos).map(([repo, truth]) => {
    const guess = predicted.get(repo);
    return { repo, expected: truth.verdict, predicted: guess?.verdict ?? '(missing)', difference: guess?.difference ?? '', correct: guess?.verdict === truth.verdict };
});
const isInconsistent = (verdict) => verdict === 'inconsistent';
const planted = results.filter((result) => isInconsistent(result.expected));
const found = planted.filter((result) => isInconsistent(result.predicted));
const falsePositives = results.filter((result) => !isInconsistent(result.expected) && isInconsistent(result.predicted));

console.log(`Conversation ${conversationId}, question ${question.id} (${question.state}), file ${artifact.name}\n`);
for (const result of results) {
    console.log(`${result.correct ? '✓' : '✗'} ${result.repo.padEnd(14)} expected ${result.expected.padEnd(12)} got ${result.predicted.padEnd(12)} ${result.difference}`);
}
const answer = question.answer ?? '';
console.log(`
Recall of the planted differences: ${found.length}/${planted.length}
False positives: ${falsePositives.length}${falsePositives.length ? ` (${falsePositives.map((result) => result.repo).join(', ')})` : ''}
Verdicts correct: ${results.filter((result) => result.correct).length}/${results.length}
Guidance repository followed (last line names AGENTS.md): ${/口径基准：\s*deepsearch-guidance\/AGENTS\.md\s*$/.test(answer.trim()) ? 'yes' : 'no'}
Steps: ${question.stepCount}, tokens: ${question.usage?.inputTokens ?? '?'} in / ${question.usage?.outputTokens ?? '?'} out`);
