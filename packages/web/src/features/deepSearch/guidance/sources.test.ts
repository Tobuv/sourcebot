import { describe, expect, test } from 'vitest';
import { findInvokedSkills, mergeSkills, type CatalogSkill } from '../skills/catalog';
import { BUILTIN_SKILLS } from '../skills/builtin';
import { parseSkillMarkdown } from '@/features/skills/skillUtils';
import {
    AGENTS_MD_MAX_CHARS,
    formatSource,
    isSourceRefValid,
    MAX_SOURCE_SKILLS,
    normalizeSourcePath,
    parseSourceFiles,
    selectSkillFiles,
} from './sources';

const skillMarkdown = (name: string, description = `Does ${name}.`, body = `Steps for ${name}.`) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

describe('normalizeSourcePath', () => {
    test('strips slashes and dots, and rejects paths that leave the repository', () => {
        expect(normalizeSourcePath(undefined)).toBe('');
        expect(normalizeSourcePath('/')).toBe('');
        expect(normalizeSourcePath(' /deepsearch/guidance/ ')).toBe('deepsearch/guidance');
        expect(normalizeSourcePath('./a//b')).toBe('a/b');
        expect(normalizeSourcePath('a/../../etc')).toBeUndefined();
    });
});

describe('isSourceRefValid', () => {
    test('accepts branch, tag and commit names and rejects options and revision expressions', () => {
        expect(isSourceRefValid('main')).toBe(true);
        expect(isSourceRefValid('release/2026.12')).toBe(true);
        expect(isSourceRefValid('a1b2c3d')).toBe(true);
        expect(isSourceRefValid('--output=/tmp/x')).toBe(false);
        expect(isSourceRefValid('main~1')).toBe(false);
        expect(isSourceRefValid('main:secret')).toBe(false);
        expect(isSourceRefValid('has space')).toBe(false);
    });
});

describe('formatSource', () => {
    test('shows the repository, directory and ref', () => {
        expect(formatSource({ repo: 'github.com/acme/g' })).toBe('github.com/acme/g');
        expect(formatSource({ repo: 'github.com/acme/g', path: '/ds/', ref: 'main' })).toBe('github.com/acme/g/ds@main');
    });
});

describe('selectSkillFiles', () => {
    test('picks one SKILL.md per folder under skills/ and .agents/skills/ of the directory', () => {
        const paths = [
            'ds/AGENTS.md',
            'ds/skills/check-gmv/SKILL.md',
            'ds/skills/check-gmv/reference.md',
            'ds/skills/nested/deeper/SKILL.md',
            'ds/skills/SKILL.md',
            'ds/.agents/skills/review/SKILL.md',
            'other/skills/x/SKILL.md',
        ];
        expect(selectSkillFiles('ds', paths)).toEqual([
            { path: 'ds/.agents/skills/review/SKILL.md', folder: 'review' },
            { path: 'ds/skills/check-gmv/SKILL.md', folder: 'check-gmv' },
        ]);
        expect(selectSkillFiles('', ['skills/a/SKILL.md', 'ds/skills/b/SKILL.md'])).toEqual([{ path: 'skills/a/SKILL.md', folder: 'a' }]);
    });
});

describe('parseSourceFiles', () => {
    test('reads AGENTS.md and the skills, reporting the files that cannot be used', () => {
        const parsed = parseSourceFiles({
            agentsMd: { path: 'AGENTS.md', content: '\n# Conventions\nUse UTC.\n' },
            skillFiles: [
                { path: 'skills/check-gmv/SKILL.md', folder: 'check-gmv', content: skillMarkdown('check-gmv') },
                // The folder name is used without a name in the frontmatter.
                { path: 'skills/Review PR/SKILL.md', folder: 'Review PR', content: '---\ndescription: Reviews.\n---\nSteps.' },
                { path: 'skills/broken/SKILL.md', folder: 'broken', content: 'No frontmatter.' },
                { path: 'skills/empty/SKILL.md', folder: 'empty', content: '---\nname: empty\ndescription: Nothing.\n---\n' },
                { path: '.agents/skills/check-gmv/SKILL.md', folder: 'check-gmv', content: skillMarkdown('check-gmv') },
            ],
        });
        expect(parsed.agentsMd).toEqual({ path: 'AGENTS.md', content: '# Conventions\nUse UTC.', truncated: false });
        expect(parsed.skills.map((skill) => [skill.name, skill.path])).toEqual([
            ['check-gmv', 'skills/check-gmv/SKILL.md'],
            ['review-pr', 'skills/Review PR/SKILL.md'],
        ]);
        expect(parsed.problems.map((problem) => problem.path)).toEqual([
            'skills/broken/SKILL.md',
            'skills/empty/SKILL.md',
            '.agents/skills/check-gmv/SKILL.md',
        ]);
        expect(parsed.problems[2].message).toContain('already defines the skill "check-gmv"');
    });

    test('cuts long AGENTS.md files and limits the skills of a source', () => {
        const parsed = parseSourceFiles({
            agentsMd: { path: 'AGENTS.md', content: 'x'.repeat(AGENTS_MD_MAX_CHARS + 10) },
            skillFiles: Array.from({ length: MAX_SOURCE_SKILLS + 2 }, (_, index) => ({
                path: `skills/s${index}/SKILL.md`,
                folder: `s${index}`,
                content: skillMarkdown(`s${index}`),
            })),
        });
        expect(parsed.agentsMd?.content).toHaveLength(AGENTS_MD_MAX_CHARS);
        expect(parsed.agentsMd?.truncated).toBe(true);
        expect(parsed.skills).toHaveLength(MAX_SOURCE_SKILLS);
        expect(parsed.problems).toHaveLength(3);
    });

    test('ignores an empty AGENTS.md', () => {
        expect(parseSourceFiles({ agentsMd: { path: 'AGENTS.md', content: '  \n' }, skillFiles: [] })).toEqual({ skills: [], problems: [] });
    });
});

describe('mergeSkills', () => {
    const skill = (name: string, id: string): CatalogSkill => ({ id, name, description: id, instructions: id, autoInvoke: true, origin: 'stored' });

    test('later layers replace skills with the same name', () => {
        const { skills, shadowed } = mergeSkills([[skill('a', 'low-a'), skill('b', 'low-b')], [skill('a', 'high-a')], [skill('c', 'top-c')]]);
        expect(skills.map((s) => s.id)).toEqual(['high-a', 'low-b', 'top-c']);
        expect(shadowed.map((s) => s.id)).toEqual(['low-a']);
    });
});

describe('findInvokedSkills', () => {
    const skills = [{ name: 'check-gmv' }, { name: 'review' }];

    test('finds /name tokens of known skills in order, once each', () => {
        expect(findInvokedSkills('/review 帮我看看，然后 /check-gmv。再 /review', skills).map((s) => s.name)).toEqual(['review', 'check-gmv']);
        expect(findInvokedSkills('（/check-gmv）对比报表仓库', skills).map((s) => s.name)).toEqual(['check-gmv']);
    });

    test('ignores paths, URLs and unknown names', () => {
        expect(findInvokedSkills('look at /usr/bin/review and https://x.com/review', skills)).toEqual([]);
        expect(findInvokedSkills('/unknown please', skills)).toEqual([]);
        expect(findInvokedSkills('a/review b', skills)).toEqual([]);
    });
});

describe('BUILTIN_SKILLS', () => {
    test('are valid skills that survive a SKILL.md round trip', () => {
        for (const skill of BUILTIN_SKILLS) {
            expect(skill.id).toBe(`builtin:${skill.name}`);
            const parsed = parseSkillMarkdown(skillMarkdown(skill.name, JSON.stringify(skill.description), skill.instructions));
            expect(parsed).toMatchObject({ name: skill.name, description: skill.description });
        }
    });
});
