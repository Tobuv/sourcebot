import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { useState } from "react";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { SearchScope } from "@/features/deepSearch/message/types";
import type { RepositoryQuery } from "@/lib/types";
import messages from "../../../../../messages/en.json";
import { SearchScopeSelector } from "./searchScopeSelector";

vi.mock("./useRecentlyCommittedRepos", () => {
    const value = { repos: [], ranks: new Map() };
    return { useRecentlyCommittedRepos: () => value };
});

const actions = vi.hoisted(() => ({
    getDeepSearchScopeGroups: vi.fn(),
    saveDeepSearchScopeGroup: vi.fn(),
    renameDeepSearchScopeGroup: vi.fn(),
    deleteDeepSearchScopeGroup: vi.fn(),
}));
vi.mock("@/features/deepSearch/preferences/scopeGroupActions", () => actions);

const scope = (name: string): SearchScope => ({ type: 'repo', value: `git.corp/${name}`, name, codeHostType: 'gitlab' });

beforeEach(() => {
    vi.clearAllMocks();
    actions.getDeepSearchScopeGroups.mockResolvedValue([]);
    actions.saveDeepSearchScopeGroup.mockResolvedValue({ id: 'new' });
    actions.renameDeepSearchScopeGroup.mockResolvedValue({ success: true });
    actions.deleteDeepSearchScopeGroup.mockResolvedValue({ success: true });
});

beforeAll(() => {
    vi.stubGlobal('ResizeObserver', class { observe() { } unobserve() { } disconnect() { } });
    Element.prototype.scrollTo = () => { };
});

afterEach(cleanup);

const repos = ['pay/api', 'pay/web', 'pay/api-test', 'fin/billing'].map((name) => ({
    repoName: `git.corp/${name}`,
    repoDisplayName: name,
    codeHostType: 'gitlab',
})) as RepositoryQuery[];

const searchContexts = [{ id: 1, name: 'pay-team', description: '', repoNames: ['git.corp/pay/api', 'git.corp/fin/billing'] }];

const onChange = vi.fn();
const getSelection = () => (onChange.mock.lastCall?.[0] as SearchScope[]).map((scope) => scope.value);

const Selector = () => {
    const [scopes, setScopes] = useState<SearchScope[]>([]);
    const [isOpen, setIsOpen] = useState(false);
    return (
        <NextIntlClientProvider locale="en" messages={messages}>
            <TooltipProvider>
                <SearchScopeSelector
                    repos={repos}
                    searchContexts={searchContexts}
                    selectedSearchScopes={scopes}
                    onSelectedSearchScopesChange={(items) => { onChange(items); setScopes(items); }}
                    isOpen={isOpen}
                    onOpenChanged={setIsOpen}
                />
            </TooltipProvider>
        </NextIntlClientProvider>
    );
};

const open = () => {
    render(<QueryClientProvider client={new QueryClient()}><Selector /></QueryClientProvider>);
    fireEvent.click(screen.getByRole('button'));
    return screen.getByRole('textbox') as HTMLInputElement;
};

const selectAll = () => screen.getByRole('checkbox');

test('selects and unselects every matching repository, keeping earlier selections', () => {
    const input = open();
    fireEvent.change(input, { target: { value: 'billing' } });
    fireEvent.click(selectAll());
    expect(getSelection()).toEqual(['git.corp/fin/billing']);

    fireEvent.change(input, { target: { value: 'pay -test' } });
    // The matching repository set is not counted or selected.
    expect(selectAll().textContent).toBe('Select all 2 matching repositories');
    fireEvent.click(selectAll());
    expect(getSelection()).toEqual(['git.corp/fin/billing', 'git.corp/pay/api', 'git.corp/pay/web']);
    expect(selectAll().getAttribute('aria-checked')).toBe('true');

    fireEvent.change(input, { target: { value: 'pay/' } });
    expect(selectAll().getAttribute('aria-checked')).toBe('mixed');

    fireEvent.change(input, { target: { value: 'pay -test' } });
    fireEvent.click(selectAll());
    expect(getSelection()).toEqual(['git.corp/fin/billing']);
});

test('turns a pasted list into a filter and reports the names without a match', () => {
    const input = open();
    fireEvent.paste(input, { clipboardData: { getData: () => 'pay/api\r\ngit.corp/fin/billing\nnope/nope\n' } });
    expect(input.value).toBe('pay/api, git.corp/fin/billing, nope/nope');
    expect(screen.getByText('No repository matches 1 entry: nope/nope')).toBeTruthy();
    fireEvent.click(selectAll());
    expect(getSelection()).toEqual(['git.corp/pay/api', 'git.corp/fin/billing']);
});

test('does not drop selected repositories when backspace is pressed in the empty filter', () => {
    const input = open();
    fireEvent.click(selectAll());
    expect(getSelection()).toHaveLength(4);
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(screen.getAllByText('4 selected').length).toBeGreaterThan(0);
    expect(getSelection()).toHaveLength(4);
    fireEvent.click(screen.getByText('Clear'));
    expect(getSelection()).toEqual([]);
});

test('selects a saved group, on top of the current selection', async () => {
    actions.getDeepSearchScopeGroups.mockResolvedValue([
        { id: '1', name: 'Payments', scopes: [scope('pay/api'), scope('pay/web')], missingCount: 1 },
        { id: '2', name: 'Gone', scopes: [], missingCount: 2 },
    ]);
    const input = open();
    const group = await screen.findByRole('checkbox', { name: 'Payments' });
    expect(group.textContent).toContain('2 repositories · 1 unavailable');
    expect((screen.getByRole('checkbox', { name: 'Gone' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(group);
    expect(getSelection()).toEqual(['git.corp/pay/api', 'git.corp/pay/web']);
    // The selection is that group: its name is shown and there is nothing to save.
    expect(screen.getByText('Payments (2)')).toBeTruthy();
    expect(screen.queryByText('Save as group')).toBeNull();

    fireEvent.change(input, { target: { value: 'billing' } });
    expect(screen.queryByRole('checkbox', { name: 'Payments' })).toBeNull();
    fireEvent.click(selectAll());
    expect(getSelection()).toHaveLength(3);

    // Saving the extended selection suggests replacing the group.
    fireEvent.click(screen.getByText('Save as group'));
    expect((screen.getByLabelText('Name of the group') as HTMLInputElement).value).toBe('Payments');
    fireEvent.click(screen.getByText('Replace group'));
    await waitFor(() => expect(actions.saveDeepSearchScopeGroup).toHaveBeenCalledWith({
        name: 'Payments',
        scopes: [scope('pay/api'), scope('pay/web'), scope('fin/billing')],
        overwrite: true,
    }));
});

test('saves the selection as a new group', async () => {
    const input = open();
    fireEvent.change(input, { target: { value: 'pay/' } });
    fireEvent.click(selectAll());
    fireEvent.click(await screen.findByText('Save as group'));
    const name = screen.getByLabelText('Name of the group');
    fireEvent.change(name, { target: { value: '  支付  ' } });
    fireEvent.submit(name);
    await waitFor(() => expect(actions.saveDeepSearchScopeGroup).toHaveBeenCalledWith(
        expect.objectContaining({ name: '支付', overwrite: false })));
    await waitFor(() => expect(screen.queryByLabelText('Name of the group')).toBeNull());
});

test('asks before deleting a group and refuses a taken name when renaming', async () => {
    actions.getDeepSearchScopeGroups.mockResolvedValue([
        { id: '1', name: 'A', scopes: [scope('pay/api')], missingCount: 0 },
        { id: '2', name: 'B', scopes: [scope('pay/web')], missingCount: 0 },
    ]);
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Rename "A"' }));
    const name = screen.getByLabelText('Name of the group');
    fireEvent.change(name, { target: { value: 'B' } });
    fireEvent.submit(name);
    expect(actions.renameDeepSearchScopeGroup).not.toHaveBeenCalled();
    // Escape leaves the name field, not the selector.
    fireEvent.keyDown(name, { key: 'Escape' });
    expect(screen.queryByLabelText('Name of the group')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Delete "B"?' }));
    expect(actions.deleteDeepSearchScopeGroup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(actions.deleteDeepSearchScopeGroup).toHaveBeenCalledWith('2'));
});

test('does not offer groups to anonymous viewers', async () => {
    actions.getDeepSearchScopeGroups.mockResolvedValue({ statusCode: 401, errorCode: 'NOT_AUTHENTICATED', message: 'Not authenticated' });
    open();
    fireEvent.click(selectAll());
    await waitFor(() => expect(actions.getDeepSearchScopeGroups).toHaveBeenCalled());
    expect(screen.getByText('Clear')).toBeTruthy();
    expect(screen.queryByText('Save as group')).toBeNull();
});
