import { describe, expect, it, vi } from "vitest";
import { buildSystemPrompt } from "./promptBuilder";

vi.mock('@sourcebot/shared', () => ({
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    env: {},
}));

const build = (scopeRepos: string[]) => buildSystemPrompt({
    scopeRepos,
    mentionedFiles: [],
    skills: [],
    externalServers: [],
    guidance: [],
    maxSteps: 10,
});

describe('buildSystemPrompt', () => {
    it('lists a small scope in full', () => {
        const prompt = build(['github.com/acme/app', 'github.com/acme/lib']);
        expect(prompt).toContain('- github.com/acme/app');
        expect(prompt).toContain('- github.com/acme/lib');
    });

    it('only gives the size and a few examples of a large scope', () => {
        const repos = Array.from({ length: 200 }, (_, index) => `github.com/acme/repo-${index}`);
        const prompt = build(repos);
        expect(prompt).toContain('limited to 200 selected repositories');
        expect(prompt).toContain('github.com/acme/repo-0');
        expect(prompt).not.toContain('github.com/acme/repo-150');
        expect(prompt).toContain('sb.searchAll');
    });

    it('has no scope section without a scope', () => {
        expect(build([])).not.toContain('<selected_repositories>');
    });
});
