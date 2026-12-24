// Adapted from: web/src/components/ui/multi-select.tsx

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@/components/ui/popover";
import { RepositoryQuery, SearchContextQuery } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
    ChevronDown,
    ScanSearchIcon,
} from "lucide-react";
import { ButtonHTMLAttributes, ClipboardEvent, forwardRef, KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { RepoSearchScope, RepoSetSearchScope, SearchScope } from "@/features/deepSearch/message/types";
import { SearchScopeIcon } from "./searchScopeIcon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { SearchScopeInfoCard } from "./searchScopeInfoCard";
import { useFormatter, useTranslations } from "next-intl";
import { useRecentlyCommittedRepos } from "./useRecentlyCommittedRepos";
import { filterSearchScopes, getSearchScopeKeys, isScopeIn, toggleSearchScopes } from "./searchScopeFilter";
import { type EditingScopeGroup, ScopeGroupList, ScopeGroupNameForm } from "./scopeGroupList";
import { SelectionBox, type SelectionState, toAriaChecked } from "./selectionBox";
import { useScopeGroups } from "./useScopeGroups";

interface SearchScopeSelectorProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    repos: RepositoryQuery[];
    searchContexts: SearchContextQuery[];
    selectedSearchScopes: SearchScope[];
    onSelectedSearchScopesChange: (items: SearchScope[]) => void;
    className?: string;
    isOpen: boolean;
    onOpenChanged: (isOpen: boolean) => void;
}

export const SearchScopeSelector = forwardRef<
    HTMLButtonElement,
    SearchScopeSelectorProps
>(
    (
        {
            repos,
            searchContexts,
            className,
            selectedSearchScopes,
            onSelectedSearchScopesChange,
            isOpen,
            onOpenChanged,
            ...props
        },
        ref
    ) => {
        const t = useTranslations('chatBox');
        const format = useFormatter();
        const { repos: recentRepos, ranks: recentRepoRanks } = useRecentlyCommittedRepos();
        const scrollContainerRef = useRef<HTMLDivElement>(null);
        const [searchQuery, setSearchQuery] = useState("");
        const [isMounted, setIsMounted] = useState(false);
        const [highlightedIndex, setHighlightedIndex] = useState<number>(0);
        const [isShowingSelected, setIsShowingSelected] = useState(false);
        const selectedKeys = useMemo(() => getSearchScopeKeys(selectedSearchScopes), [selectedSearchScopes]);
        // The items listed first: those selected when the list was last opened or filtered. It does
        // not follow every click, so that items don't move away while the user is selecting.
        const [pinnedKeys, setPinnedKeys] = useState(selectedKeys);
        const { groups, isAvailable: canSaveGroups, isPending: isSavingGroup, save: saveGroup, rename: renameGroup, remove: removeGroup } = useScopeGroups();
        const [editingGroup, setEditingGroup] = useState<EditingScopeGroup>();
        const [isNamingGroup, setIsNamingGroup] = useState(false);

        const updateView = useCallback((query: string, showSelected: boolean) => {
            setSearchQuery(query);
            setIsShowingSelected(showSelected);
            setPinnedKeys(selectedKeys);
            setHighlightedIndex(0);
            if (scrollContainerRef.current) {
                scrollContainerRef.current.scrollTop = 0;
            }
        }, [selectedKeys]);

        const toggleItem = useCallback((item: SearchScope) => {
            onSelectedSearchScopesChange(toggleSearchScopes(selectedSearchScopes, [item]));
        }, [selectedSearchScopes, onSelectedSearchScopesChange]);

        const allSearchScopeItems = useMemo(() => {
            const repoSetSearchScopeItems: RepoSetSearchScope[] = searchContexts.map(context => ({
                type: 'reposet' as const,
                value: context.name,
                name: context.name,
                repoCount: context.repoNames.length
            }));

            const repoSearchScopeItems: RepoSearchScope[] = repos.map(repo => ({
                type: 'repo' as const,
                value: repo.repoName,
                name: repo.repoDisplayName || repo.repoName.split('/').pop() || repo.repoName,
                codeHostType: repo.codeHostType,
            }));

            return [...repoSetSearchScopeItems, ...repoSearchScopeItems];
        }, [repos, searchContexts]);

        const handleClear = useCallback(() => {
            onSelectedSearchScopesChange([]);
            setIsShowingSelected(false);
            setIsNamingGroup(false);
        }, [onSelectedSearchScopesChange]);

        const handleOpenChange = useCallback((open: boolean) => {
            if (open) {
                updateView("", false);
                setEditingGroup(undefined);
                setIsNamingGroup(false);
            }
            onOpenChanged(open);
        }, [onOpenChanged, updateView]);

        const { items: matchingItems, unmatched } = useMemo(
            () => filterSearchScopes(allSearchScopeItems, searchQuery),
            [allSearchScopeItems, searchQuery],
        );

        const sortedSearchScopeItems = useMemo(() => {
            const getRank = (item: SearchScope) => recentRepoRanks.get(item.value) ?? Infinity;

            return matchingItems
                .filter((item) => !isShowingSelected || isScopeIn(pinnedKeys, item))
                .map((item) => ({ item, isPinned: isScopeIn(pinnedKeys, item) }))
                .sort((a, b) => {
                    // Selected items first
                    if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
                    // Then reposets before repos
                    if (a.item.type !== b.item.type) return a.item.type === 'reposet' ? -1 : 1;
                    // Then the repositories the viewer recently committed to, most recent first
                    const aRank = getRank(a.item);
                    const bRank = getRank(b.item);
                    return aRank === bRank ? 0 : aRank < bRank ? -1 : 1;
                })
                .map(({ item }) => item);
        }, [matchingItems, isShowingSelected, pinnedKeys, recentRepoRanks]);

        // "Select all" covers the repositories in the list. Repository sets are left out: they
        // can contain repositories that don't match the filter.
        const listedRepos = useMemo(() => sortedSearchScopeItems.filter((item) => item.type === 'repo'), [sortedSearchScopeItems]);
        const selectedListedCount = useMemo(
            () => listedRepos.filter((item) => isScopeIn(selectedKeys, item)).length,
            [listedRepos, selectedKeys],
        );
        const listedState: SelectionState = selectedListedCount === 0 ? 'none' : selectedListedCount === listedRepos.length ? 'all' : 'some';
        const isFiltered = searchQuery.trim().length > 0 || isShowingSelected;

        const listedGroups = useMemo(() => {
            const matchingNames = new Set(filterSearchScopes(
                groups.map(({ name }): SearchScope => ({ type: 'reposet', value: name, name, repoCount: 0 })),
                searchQuery,
            ).items.map((item) => item.name));
            return groups.filter((group) => matchingNames.has(group.name));
        }, [groups, searchQuery]);
        const groupNames = useMemo(() => groups.map((group) => group.name), [groups]);
        const fullySelectedGroups = useMemo(
            () => groups.filter((group) => group.scopes.length > 0 && group.scopes.every((scope) => isScopeIn(selectedKeys, scope))),
            [groups, selectedKeys],
        );
        /** The group that is exactly what is selected. */
        const selectedGroup = fullySelectedGroups.find((group) => group.scopes.length === selectedKeys.size);

        // A text input drops the line breaks of pasted text, which would join the names of a list.
        const handlePaste = useCallback((event: ClipboardEvent<HTMLInputElement>) => {
            const text = event.clipboardData.getData('text').trim();
            if (!/[\r\n]/.test(text)) {
                return;
            }
            event.preventDefault();
            const { value, selectionStart, selectionEnd } = event.currentTarget;
            const list = text.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean).join(', ');
            updateView(value.slice(0, selectionStart ?? value.length) + list + value.slice(selectionEnd ?? value.length), false);
        }, [updateView]);

        const handleInputKeyDown = useCallback(
            (event: KeyboardEvent<HTMLInputElement>) => {
                // Enter and the arrows belong to the input method while it is composing.
                if (event.nativeEvent.isComposing) {
                    return;
                }
                if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setHighlightedIndex((prev) =>
                        prev < sortedSearchScopeItems.length - 1 ? prev + 1 : prev
                    );
                } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setHighlightedIndex((prev) => prev > 0 ? prev - 1 : 0);
                } else if (event.key === "Enter") {
                    event.preventDefault();
                    if (sortedSearchScopeItems[highlightedIndex]) {
                        toggleItem(sortedSearchScopeItems[highlightedIndex]);
                    }
                }
            }, [highlightedIndex, sortedSearchScopeItems, toggleItem]);

        const virtualizer = useVirtualizer({
            count: sortedSearchScopeItems.length,
            getScrollElement: () => scrollContainerRef.current,
            estimateSize: () => 36,
            overscan: 5,
        });

        // Reset highlighted index when items change (but don't scroll)
        useEffect(() => {
            setHighlightedIndex(0);
        }, [sortedSearchScopeItems.length]);

        // Measure virtualizer when popover opens and container is mounted
        useEffect(() => {
            if (isOpen) {
                setIsMounted(true);
                setHighlightedIndex(0);
                // Give the DOM a tick to render before measuring
                requestAnimationFrame(() => {
                    if (scrollContainerRef.current) {
                        virtualizer.measure();
                    }
                });
            } else {
                setIsMounted(false);
            }
        }, [isOpen, virtualizer]);

        // Scroll highlighted item into view
        useEffect(() => {
            if (isMounted && highlightedIndex >= 0) {
                virtualizer.scrollToIndex(highlightedIndex, {
                    align: 'auto',
                });
            }
        }, [highlightedIndex, isMounted, virtualizer]);

        return (
            <Popover
                open={isOpen}
                onOpenChange={handleOpenChange}
            >
                <Tooltip>
                    <PopoverTrigger asChild>
                        <TooltipTrigger asChild>
                            <Button
                                ref={ref}
                                {...props}
                                className={cn(
                                    "flex p-1 rounded-md items-center justify-between bg-inherit h-6",
                                    className
                                )}
                            >
                                <div className="flex items-center justify-between w-full mx-auto">
                                    <ScanSearchIcon className="h-4 w-4 text-muted-foreground mr-1" />
                                    <span
                                        className="mx-1 max-w-[140px] truncate text-sm font-medium text-muted-foreground sm:max-w-[240px]"
                                    >
                                        {
                                            selectedSearchScopes.length === 0 ? t('allRepositories') :
                                                selectedSearchScopes.length === 1 ? selectedSearchScopes[0].name :
                                                    selectedGroup ? t('scopeGroupSelected', { name: selectedGroup.name, count: selectedSearchScopes.length }) :
                                                    t('scopesSelected', { count: selectedSearchScopes.length })
                                        }
                                    </span>
                                    <ChevronDown className="h-4 cursor-pointer text-muted-foreground" />
                                </div>
                            </Button>
                        </TooltipTrigger>
                    </PopoverTrigger>
                    <TooltipContent side="bottom" className="p-0 border-0 bg-transparent shadow-none">
                        <SearchScopeInfoCard />
                    </TooltipContent>
                    <PopoverContent
                        className="w-[440px] max-w-[calc(100vw-1rem)] p-0"
                        align="start"
                        onEscapeKeyDown={(event) => {
                            // Escape then only leaves the name field or the confirmation.
                            if (isNamingGroup || editingGroup) {
                                event.preventDefault();
                                setIsNamingGroup(false);
                                setEditingGroup(undefined);
                            }
                        }}
                    >
                        {/* The list shrinks to keep the footer on small screens. */}
                        <div className="flex max-h-[var(--radix-popover-content-available-height)] flex-col">
                            <div className="flex items-center border-b px-3">
                                <Input
                                    placeholder={t('searchScopes')}
                                    value={searchQuery}
                                    onChange={(e) => updateView(e.target.value, isShowingSelected)}
                                    onPaste={handlePaste}
                                    onKeyDown={handleInputKeyDown}
                                    className="border-0 focus-visible:ring-0 focus-visible:ring-offset-0 h-11"
                                />
                            </div>
                            {!isFiltered && (
                                <p className="px-3 py-1.5 border-b text-xs text-muted-foreground">{t('scopeFilterHint')}</p>
                            )}
                            {unmatched.length > 0 && (
                                <p className="px-3 py-1.5 border-b text-xs text-warning line-clamp-2" title={unmatched.join('\n')}>
                                    {t('scopeFilterUnmatched', { count: unmatched.length, names: unmatched.join(', ') })}
                                </p>
                            )}
                            {listedGroups.length > 0 && !isShowingSelected && (
                                <ScopeGroupList
                                    groups={listedGroups}
                                    groupNames={groupNames}
                                    selectedKeys={selectedKeys}
                                    isPending={isSavingGroup}
                                    editing={editingGroup}
                                    onEditingChange={setEditingGroup}
                                    onToggle={(group) => onSelectedSearchScopesChange(toggleSearchScopes(selectedSearchScopes, group.scopes))}
                                    onRename={renameGroup}
                                    onRemove={removeGroup}
                                />
                            )}
                            {listedRepos.length > 0 && (
                                <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={toAriaChecked(listedState)}
                                    onClick={() => onSelectedSearchScopesChange(toggleSearchScopes(selectedSearchScopes, listedRepos))}
                                    className="flex items-center border-b px-3 py-2 text-sm text-left hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:bg-accent"
                                >
                                    <SelectionBox state={listedState} />
                                    <span className="font-medium">
                                        {t(searchQuery.trim() ? 'selectAllMatching' : 'selectAllRepositories', { count: listedRepos.length })}
                                    </span>
                                    {listedState === 'some' && (
                                        <span className="ml-auto pl-2 text-xs text-muted-foreground">
                                            {t('scopesSelected', { count: selectedListedCount })}
                                        </span>
                                    )}
                                </button>
                            )}
                            <div
                                ref={scrollContainerRef}
                                className="min-h-[108px] max-h-[300px] overflow-auto"
                            >
                                {sortedSearchScopeItems.length === 0 ? (
                                    <div className="py-6 text-center text-sm text-muted-foreground">
                                        {t('noScopesFound')}
                                    </div>
                                ) : (
                                    <div className="p-1">
                                        <div
                                            style={{
                                                height: `${virtualizer.getTotalSize()}px`,
                                                width: '100%',
                                                position: 'relative',
                                            }}
                                        >
                                            {isMounted && virtualizer.getVirtualItems().map((virtualItem) => {
                                                const item = sortedSearchScopeItems[virtualItem.index];
                                                const isSelected = isScopeIn(selectedKeys, item);
                                                const isHighlighted = virtualItem.index === highlightedIndex;
                                                return (
                                                    <div
                                                        key={`${item.type}-${item.value}`}
                                                        onClick={() => toggleItem(item)}
                                                        onMouseEnter={() => setHighlightedIndex(virtualItem.index)}
                                                        className={cn(
                                                            "cursor-pointer absolute top-0 left-0 w-full flex items-center px-2 py-1.5 text-sm rounded-sm",
                                                            isHighlighted ? "bg-accent text-accent-foreground" : "hover:bg-accent hover:text-accent-foreground"
                                                        )}
                                                        style={{
                                                            transform: `translateY(${virtualItem.start}px)`,
                                                        }}
                                                    >
                                                        <SelectionBox state={isSelected ? 'all' : 'none'} />
                                                        <div className="flex flex-row items-center gap-2 w-full overflow-hidden">
                                                            <SearchScopeIcon searchScope={item} />
                                                            <p className="font-medium truncate-start" title={item.value}>{item.name}</p>
                                                            {item.type === 'reposet' && (
                                                                <Badge
                                                                    variant="default"
                                                                    className="text-[10px] px-1.5 py-0 h-4 bg-primary text-primary-foreground"
                                                                >
                                                                    {item.repoCount} repo{item.repoCount === 1 ? '' : 's'}
                                                                </Badge>
                                                            )}
                                                            {item.type === 'repo' && recentRepoRanks.has(item.value) && (
                                                                <Badge
                                                                    variant="outline"
                                                                    className="ml-auto flex-shrink-0 text-[10px] px-1.5 py-0 h-4 font-normal text-muted-foreground"
                                                                    title={t('recentlyCommittedAt', {
                                                                        date: format.dateTime(new Date(recentRepos[recentRepoRanks.get(item.value)!].lastCommitAt), { dateStyle: 'medium' }),
                                                                    })}
                                                                >
                                                                    {t('recentlyCommitted')}
                                                                </Badge>
                                                            )}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>
                                )}
                            </div>
                            {selectedSearchScopes.length > 0 && (
                                <>
                                    <Separator />
                                    <div className="flex items-center gap-1 px-2 py-1.5">
                                        {isNamingGroup ? (
                                            <ScopeGroupNameForm
                                                // A selection that contains one group is most likely that group, extended.
                                                initialName={fullySelectedGroups.length === 1 ? fullySelectedGroups[0].name : ''}
                                                takenNames={groupNames}
                                                canReplace
                                                isPending={isSavingGroup}
                                                onSubmit={async (name) => {
                                                    if (await saveGroup(name, selectedSearchScopes, groupNames.includes(name))) {
                                                        setIsNamingGroup(false);
                                                    }
                                                }}
                                                onCancel={() => setIsNamingGroup(false)}
                                            />
                                        ) : (
                                            <>
                                                <span className="px-1 text-sm text-muted-foreground">
                                                    {t('scopesSelected', { count: selectedSearchScopes.length })}
                                                </span>
                                                <Button
                                                    variant="ghost"
                                                    size="sm"
                                                    className="ml-auto h-7 px-2"
                                                    onClick={() => updateView("", !isShowingSelected)}
                                                >
                                                    {t(isShowingSelected ? 'showAllScopes' : 'showSelectedScopes')}
                                                </Button>
                                                {canSaveGroups && !selectedGroup && (
                                                    <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => setIsNamingGroup(true)}>
                                                        {t('saveAsScopeGroup')}
                                                    </Button>
                                                )}
                                                <Button variant="ghost" size="sm" className="h-7 px-2" onClick={handleClear}>
                                                    {t('clear')}
                                                </Button>
                                            </>
                                        )}
                                    </div>
                                </>
                            )}
                        </div>
                    </PopoverContent>
                </Tooltip>
            </Popover>
        );
    }
);

SearchScopeSelector.displayName = "SearchScopeSelector";