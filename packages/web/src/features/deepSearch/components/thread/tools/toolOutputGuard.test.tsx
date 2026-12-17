import { cleanup, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, test, vi } from 'vitest';
import messages from '../../../../../../messages/en.json';
import { ToolOutputGuard } from './toolOutputGuard';

vi.mock('@/app/(app)/components/copyIconButton', () => ({ CopyIconButton: () => null }));

type Part = Parameters<typeof ToolOutputGuard>[0]['part'];

afterEach(cleanup);

const renderGuard = (part: unknown) => render(
    <NextIntlClientProvider locale="en" messages={messages}>
        <ToolOutputGuard part={part as Part} loadingText="Listing branches">
            {(output) => <span>{`Listed ${(output.metadata as { repoInfo: { name: string } }).repoInfo.name}`}</span>}
        </ToolOutputGuard>
    </NextIntlClientProvider>
);

describe('ToolOutputGuard', () => {
    test('renders the tool output', () => {
        renderGuard({
            type: 'tool-list_branches',
            toolCallId: 'call-1',
            state: 'output-available',
            input: { repo: 'github.com/example/repo' },
            output: { output: '3 branches', metadata: { repoInfo: { name: 'github.com/example/repo' } } },
        });
        expect(screen.getByText('Listed github.com/example/repo')).toBeTruthy();
    });

    test('shows a failed tool call as an error instead of rendering its output', () => {
        renderGuard({
            type: 'tool-list_branches',
            toolCallId: 'call-2',
            state: 'output-available',
            input: { repo: 'repo' },
            output: {
                output: 'Tool "list_branches" failed: Repository "repo" not found. Adjust the input or try a different approach.',
                metadata: { error: true, errorMessage: 'Repository "repo" not found.' },
            },
        });
        expect(screen.getByText('list_branches failed with error: Repository "repo" not found.')).toBeTruthy();
        expect(screen.queryByText(/^Listed/)).toBeNull();
    });

    test('shows the output text of a failed tool call without an error message', () => {
        renderGuard({
            type: 'tool-grep',
            toolCallId: 'call-3',
            state: 'output-available',
            input: { pattern: 'x' },
            output: { output: 'Repository is outside the search scope.', metadata: { error: true } },
        });
        expect(screen.getByText('grep failed with error: Repository is outside the search scope.')).toBeTruthy();
    });
});
