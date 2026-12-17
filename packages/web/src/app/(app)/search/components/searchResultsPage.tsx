'use client';

import { CodeSnippet } from "@/app/components/codeSnippet";
import { KeyboardShortcutHint } from "@/app/components/keyboardShortcutHint";
import { useToast } from "@/components/hooks/use-toast";
import { AnimatedResizableHandle } from "@/components/ui/animatedResizableHandle";
import { Button } from "@/components/ui/button";
import {
    ResizablePanel,
    ResizablePanelGroup,
} from "@/components/ui/resizable";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { RepositoryInfo, SearchResultFile, SearchStats } from "@/features/search";
import { useNonEmptyQueryParam } from "@/hooks/useNonEmptyQueryParam";
import { useSearchHistory } from "@/hooks/useSearchHistory";
import { SearchQueryParams } from "@/lib/types";
import { createPathWithQueryParams, isServiceError } from "@/lib/utils";
import { getUnindexedRevisionNotice, type UnindexedRevisionNotice } from "@/features/search/revisionNotice";
import { useQuery } from "@tanstack/react-query";
import { InfoCircledIcon } from "@radix-ui/react-icons";
import { AlertTriangleIcon, BugIcon, FilterIcon, RefreshCwIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { ImperativePanelHandle } from "react-resizable-panels";
import { CopyIconButton } from "../../components/copyIconButton";
import { SearchBar } from "../../components/searchBar";
import { TopBar } from "../../components/topBar";
import { useStreamedSearch } from "../useStreamedSearch";
import { CodePreviewPanel } from "./codePreviewPanel";
import { FilterPanel } from "./filterPanel";
import { useFilteredMatches } from "./filterPanel/useFilterMatches";
import { SearchResultsPanel, SearchResultsPanelHandle } from "./searchResultsPanel";
import { ServiceErrorException } from "@/lib/serviceError";
import { Session } from "next-auth";

import { useTranslations } from "next-intl";
import { getCommitSearchType } from "@/features/commitSearch/query";
import { CommitSearchResultsPage } from "./commitSearchResults";

interface SearchResultsPageProps {
    searchQuery: string;
    defaultMaxMatchCount: number;
    isRegexEnabled: boolean;
    isCaseSensitivityEnabled: boolean;
    session: Session | null;
    isSearchAssistSupported: boolean;
}

/**
 * `type:commit` and `type:diff` queries search git history (commit search);
 * everything else is code search.
 */
export const SearchResultsPage = (props: SearchResultsPageProps) => {
    const commitSearchType = useMemo(
        () => getCommitSearchType(props.searchQuery, { isRegexEnabled: props.isRegexEnabled }),
        [props.searchQuery, props.isRegexEnabled],
    );

    if (commitSearchType) {
        return (
            <CommitSearchResultsPage
                type={commitSearchType}
                searchQuery={props.searchQuery}
                isRegexEnabled={props.isRegexEnabled}
                isCaseSensitivityEnabled={props.isCaseSensitivityEnabled}
                session={props.session}
                isSearchAssistSupported={props.isSearchAssistSupported}
            />
        );
    }
    return <CodeSearchResultsPage {...props} />;
}

const CodeSearchResultsPage = ({
    searchQuery,
    defaultMaxMatchCount,
    isRegexEnabled,
    isCaseSensitivityEnabled,
    session,
    isSearchAssistSupported,
}: SearchResultsPageProps) => {
    const t = useTranslations('search');
    const router = useRouter();
    const { setSearchHistory } = useSearchHistory();
    const { toast } = useToast();

    // Encodes the number of matches to return in the search response.
    const _maxMatchCount = parseInt(useNonEmptyQueryParam(SearchQueryParams.matches) ?? `${defaultMaxMatchCount}`);
    const maxMatchCount = isNaN(_maxMatchCount) ? defaultMaxMatchCount : _maxMatchCount;

    const {
        error,
        files,
        repoInfo,
        timeToSearchCompletionMs,
        timeToFirstSearchResultMs,
        isStreaming,
        numMatches,
        isExhaustive,
        stats,
    } = useStreamedSearch({
        query: searchQuery,
        matches: maxMatchCount,
        contextLines: 3,
        whole: false,
        isRegexEnabled,
        isCaseSensitivityEnabled,
    });

    useEffect(() => {
        if (error) {
            toast({
                description: t('failedToastDescription', { reason: error instanceof ServiceErrorException ? error.serviceError.message : error.message }),
            });
        }
    }, [error, toast, t]);


    // Write the query to the search history
    useEffect(() => {
        if (searchQuery.length === 0) {
            return;
        }

        const now = new Date().toUTCString();
        setSearchHistory((searchHistory) => [
            {
                query: searchQuery,
                date: now,
            },
            ...searchHistory.filter(search => search.query !== searchQuery),
        ])
    }, [searchQuery, setSearchHistory]);

    // Look for any files that are not on the default branch.
    const isBranchFilteringEnabled = useMemo(() => {
        return searchQuery.includes('rev:');
    }, [searchQuery]);

    // Repositories the query targets where its rev: branch is not indexed (not covered by the search).
    const { data: revisionNotice } = useQuery({
        queryKey: ['unindexedRevisionNotice', searchQuery, isRegexEnabled, isCaseSensitivityEnabled],
        queryFn: async () => {
            const notice = await getUnindexedRevisionNotice({ query: searchQuery, isRegexEnabled, isCaseSensitivityEnabled });
            return isServiceError(notice) ? null : notice;
        },
        enabled: isBranchFilteringEnabled,
        staleTime: 60_000,
    });

    useEffect(() => {
        if (isStreaming || !stats) {
            return;
        }

        console.debug('timeToFirstSearchResultMs:', timeToFirstSearchResultMs);
        console.debug('timeToSearchCompletionMs:', timeToSearchCompletionMs);

    }, [
        files,
        isStreaming,
        isExhaustive,
        stats,
        timeToSearchCompletionMs,
        timeToFirstSearchResultMs,
        isBranchFilteringEnabled,
    ]);

    const onLoadMoreResults = useCallback(() => {
        const url = createPathWithQueryParams(`/search`,
            [SearchQueryParams.query, searchQuery],
            [SearchQueryParams.matches, `${maxMatchCount * 2}`],
            [SearchQueryParams.isRegexEnabled, isRegexEnabled ? "true" : null],
            [SearchQueryParams.isCaseSensitivityEnabled, isCaseSensitivityEnabled ? "true" : null],
        )
        router.push(url);
    }, [maxMatchCount, router, searchQuery, isRegexEnabled, isCaseSensitivityEnabled]);

    
    return (
        <div className="flex flex-col h-screen overflow-clip">
            {/* TopBar */}
            <TopBar
                session={session}
            >
                <SearchBar
                    size="sm"
                    defaults={{
                        isRegexEnabled,
                        isCaseSensitivityEnabled,
                        query: searchQuery,
                    }}
                    className="w-full"
                    isSearchAssistSupported={isSearchAssistSupported}
                />
            </TopBar>

            {error ? (
                <div className="flex flex-col items-center justify-center h-full gap-2">
                    <AlertTriangleIcon className="h-6 w-6" />
                    <p className="font-semibold text-center">{t('failed')}</p>
                    <p className="text-sm text-center">{error instanceof ServiceErrorException ? error.serviceError.message : error.message}</p>
                </div>
            ) : (
                <PanelGroup
                    fileMatches={files}
                    onLoadMoreResults={onLoadMoreResults}
                    numMatches={numMatches}
                    repoInfo={repoInfo}
                    searchDurationMs={timeToSearchCompletionMs}
                    isStreaming={isStreaming}
                    searchStats={stats}
                    isMoreResultsButtonVisible={!isExhaustive}
                    isBranchFilteringEnabled={isBranchFilteringEnabled}
                    revisionNotice={isBranchFilteringEnabled ? revisionNotice : undefined}
                />
            )}
        </div>
    );
}

interface PanelGroupProps {
    fileMatches: SearchResultFile[];
    onLoadMoreResults: () => void;
    isStreaming: boolean;
    isMoreResultsButtonVisible?: boolean;
    isBranchFilteringEnabled: boolean;
    revisionNotice?: UnindexedRevisionNotice | null;
    repoInfo: Record<number, RepositoryInfo>;
    searchDurationMs: number;
    numMatches: number;
    searchStats?: SearchStats;
}

const FILTER_PANEL_COLLAPSED_STORAGE_KEY = 'isFilterPanelCollapsed';

// Stored as JSON, compatible with the value written by earlier versions.
const readFilterPanelCollapsed = (): boolean => {
    try {
        return JSON.parse(window.localStorage.getItem(FILTER_PANEL_COLLAPSED_STORAGE_KEY) ?? 'false') === true;
    } catch {
        return false;
    }
}

const writeFilterPanelCollapsed = (isCollapsed: boolean) => {
    try {
        window.localStorage.setItem(FILTER_PANEL_COLLAPSED_STORAGE_KEY, JSON.stringify(isCollapsed));
    } catch {
        // Storage may be unavailable (e.g. private mode); the state just isn't remembered.
    }
}

const PanelGroup = ({
    fileMatches,
    isMoreResultsButtonVisible,
    isStreaming,
    onLoadMoreResults,
    isBranchFilteringEnabled,
    revisionNotice,
    repoInfo,
    searchDurationMs: _searchDurationMs,
    numMatches,
    searchStats,
}: PanelGroupProps) => {
    const t = useTranslations('search');
    const [previewedFile, setPreviewedFile] = useState<SearchResultFile | undefined>(undefined);
    const filteredFileMatches = useFilteredMatches(fileMatches);
    const filterPanelRef = useRef<ImperativePanelHandle>(null);
    const searchResultsPanelRef = useRef<SearchResultsPanelHandle>(null);
    const [selectedMatchIndex, setSelectedMatchIndex] = useState(0);

    // The panel always mounts expanded: the page is also rendered on the server,
    // where localStorage isn't available. The stored state is applied after mounting.
    const [isFilterPanelCollapsed, _setIsFilterPanelCollapsed] = useState(false);
    // The panel calls onExpand while mounting, before the stored state is read;
    // only persist changes after that so the stored state isn't overwritten.
    const hasRestoredFilterPanelState = useRef(false);

    // A plain state setter rather than usehooks-ts' useLocalStorage: the panel's
    // callbacks run in a layout effect while mounting, when useLocalStorage's
    // setter throws "Cannot call an event handler while rendering".
    const setIsFilterPanelCollapsed = useCallback((isCollapsed: boolean) => {
        _setIsFilterPanelCollapsed(isCollapsed);
        if (hasRestoredFilterPanelState.current) {
            writeFilterPanelCollapsed(isCollapsed);
        }
    }, []);

    useEffect(() => {
        hasRestoredFilterPanelState.current = true;
        if (readFilterPanelCollapsed()) {
            _setIsFilterPanelCollapsed(true);
            const panel = filterPanelRef.current;
            if (panel && !panel.isCollapsed()) {
                panel.collapse();
            }
        }
    }, []);

    useHotkeys("mod+b", () => {
        if (isFilterPanelCollapsed) {
            filterPanelRef.current?.expand();
        } else {
            filterPanelRef.current?.collapse();
        }
    }, {
        enableOnFormTags: true,
        enableOnContentEditable: true,
        description: t('toggleFilterPanel'),
    });

    const searchDurationMs = useMemo(() => {
        return Math.round(_searchDurationMs);
    }, [_searchDurationMs]);

    return (
        <ResizablePanelGroup
            direction="horizontal"
            className="h-full"
        >
            {/* ~~ Filter panel ~~ */}
            <ResizablePanel
                ref={filterPanelRef}
                minSize={20}
                maxSize={30}
                defaultSize={isFilterPanelCollapsed ? 0 : 20}
                collapsible={true}
                id={'filter-panel'}
                order={1}
                onCollapse={() => setIsFilterPanelCollapsed(true)}
                onExpand={() => setIsFilterPanelCollapsed(false)}
            >
                <FilterPanel
                    matches={fileMatches}
                    repoInfo={repoInfo}
                    isStreaming={isStreaming}
                    onFilterChange={() => {
                        searchResultsPanelRef.current?.resetScroll();
                    }}
                />
            </ResizablePanel>
            {isFilterPanelCollapsed && (
                <div className="flex flex-col items-center h-full p-2">
                    <Tooltip
                        delayDuration={100}
                    >
                        <TooltipTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                                onClick={() => {
                                    filterPanelRef.current?.expand();
                                }}
                            >
                                <FilterIcon className="w-4 h-4" />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="right" className="flex flex-row items-center gap-2">
                            <KeyboardShortcutHint shortcut="mod+b" />
                            <Separator orientation="vertical" className="h-4" />
                            <span>{t('openFilterPanel')}</span>
                        </TooltipContent>
                    </Tooltip>
                </div>
            )}
            <AnimatedResizableHandle />

            {/* ~~ Search results ~~ */}
            <ResizablePanel
                minSize={10}
                id={'search-results-panel'}
                order={2}
            >
                <div className="flex h-full flex-col">
                    <div className="py-1 px-2 flex flex-row items-center">
                        {isStreaming ? (
                            <>
                                <RefreshCwIcon className="h-4 w-4 animate-spin mr-2" />
                                <p className="text-sm font-medium mr-1">{t('searching')}</p>
                                {numMatches > 0 && (
                                    <p className="text-sm font-medium">{t('foundMatches', { matches: numMatches, files: fileMatches.length })}</p>
                                )}
                            </>
                        ) : (
                            <>
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <InfoCircledIcon className="w-4 h-4 mr-2" />
                                    </TooltipTrigger>
                                    <TooltipContent side="right" className="flex flex-col items-start gap-2 p-4">
                                        <div className="flex flex-row items-center w-full">
                                            <BugIcon className="w-4 h-4 mr-1.5" />
                                            <p className="text-md font-medium">{t('statsForNerds')}</p>
                                            <CopyIconButton
                                                onCopy={() => {
                                                    navigator.clipboard.writeText(JSON.stringify(searchStats, null, 2));
                                                    return true;
                                                }}
                                                className="ml-auto"
                                            />
                                        </div>
                                        <CodeSnippet renderNewlines>
                                            {JSON.stringify(searchStats, null, 2)}
                                        </CodeSnippet>
                                    </TooltipContent>
                                </Tooltip>
                                {
                                    fileMatches.length > 0 ? (
                                        <p className="text-sm font-medium">{t('foundMatchesWithDuration', { duration: searchDurationMs, matches: numMatches, files: fileMatches.length })}</p>
                                    ) : (
                                        <p className="text-sm font-medium">{t('noResults')}</p>
                                    )
                                }
                                {isMoreResultsButtonVisible && (
                                    <div
                                        className="cursor-pointer text-blue-500 text-sm hover:underline ml-4"
                                        onClick={onLoadMoreResults}
                                    >
                                        {t('loadMoreInline')}
                                    </div>
                                )}
                            </>
                        )}
                    </div>
                    {revisionNotice && (
                        <div className="px-3 py-1.5 text-xs text-muted-foreground border-b bg-muted/40">
                            {t('unindexedRevisionNotice', { ref: revisionNotice.ref, repos: revisionNotice.repos.join(', ') })}
                        </div>
                    )}
                    <div className="flex-1 min-h-0">
                        {filteredFileMatches.length > 0 ? (
                            <SearchResultsPanel
                                ref={searchResultsPanelRef}
                                fileMatches={filteredFileMatches}
                                onOpenFilePreview={(fileMatch, matchIndex) => {
                                    setSelectedMatchIndex(matchIndex ?? 0);
                                    setPreviewedFile(fileMatch);
                                }}
                                isLoadMoreButtonVisible={!!isMoreResultsButtonVisible}
                                onLoadMoreButtonClicked={onLoadMoreResults}
                                isBranchFilteringEnabled={isBranchFilteringEnabled}
                                repoInfo={repoInfo}
                            />
                        ) : isStreaming ? (
                            <div className="flex flex-col items-center justify-center h-full gap-2">
                                <RefreshCwIcon className="h-6 w-6 animate-spin" />
                                <p className="font-semibold text-center">{t('searching')}</p>
                            </div>
                        ) : (
                            <div className="flex flex-col items-center justify-center h-full">
                                <p className="text-sm text-muted-foreground">{t('noResultsFoundShort')}</p>
                            </div>
                        )}
                    </div>
                </div>
            </ResizablePanel>

            {previewedFile && (
                <>
                    <AnimatedResizableHandle />
                    {/* ~~ Code preview ~~ */}
                    <ResizablePanel
                        minSize={10}
                        collapsible={true}
                        id={'code-preview-panel'}
                        order={3}
                        onCollapse={() => setPreviewedFile(undefined)}
                    >
                        <CodePreviewPanel
                            previewedFile={previewedFile}
                            onClose={() => setPreviewedFile(undefined)}
                            selectedMatchIndex={selectedMatchIndex}
                            onSelectedMatchIndexChange={setSelectedMatchIndex}
                        />
                    </ResizablePanel>
                </>
            )}
        </ResizablePanelGroup>
    )
}
