'use client';

import { searchCommits } from "@/app/api/(client)/client";
import { getBrowsePath } from "@/app/(app)/browse/hooks/utils";
import { Button } from "@/components/ui/button";
import type { CommitSearchResponse, CommitSearchResult } from "@/features/commitSearch/types";
import { MAX_COMMIT_SEARCH_RESULTS } from "@/features/commitSearch/types";
import type { CommitSearchType } from "@/features/commitSearch/query";
import { useNonEmptyQueryParam } from "@/hooks/useNonEmptyQueryParam";
import { useSearchHistory } from "@/hooks/useSearchHistory";
import { useDateFnsLocale } from "@/i18n/dateLocale";
import { SearchQueryParams } from "@/lib/types";
import { cn, createPathWithQueryParams, isServiceError } from "@/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { AlertTriangleIcon, GitCommitHorizontal, Loader2 } from "lucide-react";
import { Session } from "next-auth";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { SearchBar } from "../../components/searchBar";
import { TopBar } from "../../components/topBar";

const DEFAULT_LIMIT = 50;

interface CommitSearchResultsPageProps {
    type: CommitSearchType;
    searchQuery: string;
    isRegexEnabled: boolean;
    isCaseSensitivityEnabled: boolean;
    session: Session | null;
    isSearchAssistSupported: boolean;
}

/** Search results for `type:commit` and `type:diff` queries. */
export const CommitSearchResultsPage = ({
    type,
    searchQuery,
    isRegexEnabled,
    isCaseSensitivityEnabled,
    session,
    isSearchAssistSupported,
}: CommitSearchResultsPageProps) => {
    const t = useTranslations('commitSearch');
    const router = useRouter();
    const { setSearchHistory } = useSearchHistory();

    const requestedLimit = parseInt(useNonEmptyQueryParam(SearchQueryParams.matches) ?? `${DEFAULT_LIMIT}`);
    const limit = Math.min(isNaN(requestedLimit) ? DEFAULT_LIMIT : requestedLimit, MAX_COMMIT_SEARCH_RESULTS);

    const { data, error, isFetching } = useQuery({
        queryKey: ['commit-search', searchQuery, isRegexEnabled, isCaseSensitivityEnabled, limit],
        queryFn: async (): Promise<CommitSearchResponse> => {
            const response = await searchCommits({ query: searchQuery, isRegexEnabled, isCaseSensitivityEnabled, limit });
            if (isServiceError(response)) {
                throw new Error(response.message);
            }
            return response;
        },
        retry: false,
        refetchOnWindowFocus: false,
        staleTime: 60 * 1000,
    });

    // Write the query to the search history, like code search does.
    useEffect(() => {
        const now = new Date().toUTCString();
        setSearchHistory((searchHistory) => [
            { query: searchQuery, date: now },
            ...searchHistory.filter((search) => search.query !== searchQuery),
        ]);
    }, [searchQuery, setSearchHistory]);

    const onLoadMore = () => {
        router.push(createPathWithQueryParams('/search',
            [SearchQueryParams.query, searchQuery],
            [SearchQueryParams.matches, `${Math.min(limit * 2, MAX_COMMIT_SEARCH_RESULTS)}`],
            [SearchQueryParams.isRegexEnabled, isRegexEnabled ? 'true' : null],
            [SearchQueryParams.isCaseSensitivityEnabled, isCaseSensitivityEnabled ? 'true' : null],
        ));
    };

    return (
        <div className="flex flex-col h-screen overflow-clip">
            <TopBar session={session}>
                <SearchBar
                    size="sm"
                    defaults={{ isRegexEnabled, isCaseSensitivityEnabled, query: searchQuery }}
                    className="w-full"
                    isSearchAssistSupported={isSearchAssistSupported}
                />
            </TopBar>

            {error ? (
                <div className="flex flex-col items-center justify-center h-full gap-2 px-4">
                    <AlertTriangleIcon className="h-6 w-6" />
                    <p className="font-semibold text-center">{t('failed')}</p>
                    <p className="text-sm text-center">{error.message}</p>
                </div>
            ) : (
                <div className="flex-1 overflow-y-auto">
                    <div className="w-full max-w-5xl mx-auto px-4 py-4 flex flex-col gap-3">
                        {!data ? (
                            <div className="flex items-center gap-2 text-sm text-muted-foreground py-8 justify-center">
                                <Loader2 className="h-4 w-4 animate-spin" />
                                {t('searching')}
                            </div>
                        ) : (
                            <>
                                <div className="text-sm text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1">
                                    <span>{t(type === 'diff' ? 'summaryDiff' : 'summaryCommit', { count: data.results.length, repos: data.searchedRepoCount })}</span>
                                    {isFetching && <Loader2 className="h-3 w-3 animate-spin" />}
                                    {data.timedOutRepos.length > 0 && (
                                        <span className="text-amber-600">{t('timedOut', { repos: data.timedOutRepos.join(', ') })}</span>
                                    )}
                                    {data.skippedRepos.length > 0 && (
                                        <span>{t('skipped', { count: data.skippedRepos.length })}</span>
                                    )}
                                </div>
                                {data.results.length === 0 ? (
                                    <p className="text-sm text-muted-foreground py-8 text-center">{t('noResults')}</p>
                                ) : (
                                    data.results.map((result) => (
                                        <CommitResultCard key={`${result.repo}@${result.hash}`} result={result} type={type} />
                                    ))
                                )}
                                {data.isTruncated && (
                                    limit < MAX_COMMIT_SEARCH_RESULTS ? (
                                        <Button variant="outline" className="self-center" onClick={onLoadMore} disabled={isFetching}>
                                            {t('loadMore')}
                                        </Button>
                                    ) : (
                                        <p className="text-xs text-muted-foreground text-center">{t('truncated')}</p>
                                    )
                                )}
                            </>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}

const CommitResultCard = ({ result, type }: { result: CommitSearchResult; type: CommitSearchType }) => {
    const t = useTranslations('commitSearch');
    const dateLocale = useDateFnsLocale();
    const commitPath = getBrowsePath({ repoName: result.repo, path: '', pathType: 'commit', commitSha: result.hash });
    const relativeDate = formatDistanceToNow(new Date(result.date), { addSuffix: true, locale: dateLocale });
    const bodyPreview = result.body.split('\n').filter((line) => line.trim()).slice(0, 3).join('\n');

    return (
        <div className="rounded-md border p-3 flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <span className="text-xs bg-muted px-1.5 py-0.5 rounded font-medium">{result.repoDisplayName}</span>
                <Link href={commitPath} className="font-medium hover:underline min-w-0 break-words">
                    {result.subject || t('noSubject')}
                </Link>
            </div>
            {type === 'commit' && bodyPreview && (
                <p className="text-xs text-muted-foreground whitespace-pre-line line-clamp-3">{bodyPreview}</p>
            )}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <Link href={commitPath} className="inline-flex items-center gap-1 font-mono hover:underline">
                    <GitCommitHorizontal className="h-3 w-3" />
                    {result.hash.slice(0, 8)}
                </Link>
                <span>{result.authorName}</span>
                <span title={new Date(result.date).toLocaleString()}>{relativeDate}</span>
                {result.parents.length > 1 && <span>{t('merge')}</span>}
                {result.matchedFiles.length > result.matches.length && (
                    <span>{t('matchedFiles', { count: result.matchedFiles.length })}</span>
                )}
            </div>
            {result.matches.length > 0 && (
                <div className="flex flex-col rounded bg-muted/50 font-mono text-xs overflow-hidden">
                    {result.matches.map((match, index) => {
                        // Removed lines exist in the parent commit; added lines in this one.
                        const revision = match.type === 'added' ? result.hash : (result.parents[0] ?? result.hash);
                        return (
                            <Link
                                key={index}
                                href={getBrowsePath({
                                    repoName: result.repo,
                                    revisionName: revision,
                                    path: match.file,
                                    pathType: 'blob',
                                    ...(match.line ? { highlightRange: { start: { lineNumber: match.line }, end: { lineNumber: match.line } } } : {}),
                                })}
                                className={cn(
                                    "flex gap-2 px-2 py-0.5 hover:bg-accent min-w-0",
                                    match.type === 'added' ? "text-green-700 dark:text-green-400" : "text-red-700 dark:text-red-400",
                                )}
                            >
                                <span className="shrink-0">{match.type === 'added' ? '+' : '-'}</span>
                                <span className="shrink-0 text-muted-foreground">{match.file}{match.line ? `:${match.line}` : ''}</span>
                                <span className="truncate whitespace-pre">{match.text}</span>
                            </Link>
                        );
                    })}
                </div>
            )}
            {type === 'commit' && result.matchedFiles.length > 0 && (
                <div className="text-xs text-muted-foreground font-mono truncate">
                    {result.matchedFiles.slice(0, 5).join('  ')}{result.matchedFiles.length > 5 ? '  …' : ''}
                </div>
            )}
        </div>
    );
}
