/**
 * Exhaustive search across many repositories: `sb.searchAll` in the analysis
 * sandbox. A single code search returns at most a fixed number of matches, so
 * a broad query over hundreds of repositories is silently cut off. This runs
 * the query once and, when the result is incomplete, again per batch of
 * repositories (and per repository when a batch is still too large), reporting
 * exactly what could not be collected.
 */

export type SearchMatchFile = {
    repo: string;
    path: string;
    language: string;
    matches: { line: number, text: string }[];
};

export type SearchBatchResult = {
    files: SearchMatchFile[];
    /** Matches returned. */
    matchCount: number;
    /** Matches found (may be larger than `matchCount` when the result is incomplete). */
    totalMatchCount: number;
    /** Whether every match was returned. */
    complete: boolean;
};

/**
 * Runs the query restricted to `repos` (all repositories in scope when empty),
 * returning at most `limit` matches.
 */
export type SearchBatchFn = (repos: string[], limit: number) => Promise<SearchBatchResult>;

export type SearchAllResult = {
    files: SearchMatchFile[];
    /** Whether every match in every repository was collected. */
    complete: boolean;
    matchCount: number;
    /** Repositories that were searched (with or without matches). */
    searchedRepos: number;
    /** Repositories with more matches than one search can return: only the first ones were collected. */
    truncatedRepos: { repo: string, returned: number, total: number }[];
    /** Repositories whose search failed. */
    failedRepos: { repo: string, error: string }[];
    /** Repositories not searched because the match limit was reached. */
    notSearchedRepos: number;
    /** Why the search stopped before covering every repository. */
    stoppedEarly?: string;
};

/** Most entries listed in `truncatedRepos` / `failedRepos`. */
const MAX_LISTED_REPOS = 200;

type SearchAllOptions = {
    /** Repositories in scope; used to split the search when it is incomplete. */
    listRepos: () => Promise<string[]>;
    searchBatch: SearchBatchFn;
    /** Most matches one search returns. */
    perCallLimit: number;
    /** Most matches collected in total. */
    maxMatches: number;
    batchSize?: number;
    concurrency?: number;
    signal?: AbortSignal;
};

const chunk = <T>(items: T[], size: number): T[][] => {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
};

const countMatches = (files: SearchMatchFile[]) =>
    files.reduce((sum, file) => sum + Math.max(1, file.matches.length), 0);

export const searchAllRepos = async ({
    listRepos,
    searchBatch,
    perCallLimit,
    maxMatches,
    batchSize = 20,
    concurrency = 4,
    signal,
}: SearchAllOptions): Promise<SearchAllResult> => {
    // Most queries are complete in one search.
    const first = await searchBatch([], perCallLimit);
    if (first.complete) {
        const repos = new Set(first.files.map((file) => file.repo));
        return {
            files: first.files,
            complete: true,
            matchCount: first.matchCount,
            searchedRepos: repos.size,
            truncatedRepos: [],
            failedRepos: [],
            notSearchedRepos: 0,
        };
    }

    const repos = await listRepos();
    const files: SearchMatchFile[] = [];
    const truncatedRepos: SearchAllResult['truncatedRepos'] = [];
    const failedRepos: SearchAllResult['failedRepos'] = [];
    let matchCount = 0;
    let searchedRepos = 0;
    let stoppedEarly: string | undefined;

    const queue = chunk(repos, batchSize);

    /** Adds the files of a search, up to the match limit. Returns false once the limit is reached. */
    const add = (batchFiles: SearchMatchFile[]) => {
        for (const file of batchFiles) {
            const count = Math.max(1, file.matches.length);
            if (matchCount + count > maxMatches) {
                stoppedEarly = `Stopped after collecting ${matchCount} matches (the limit is ${maxMatches}). Narrow the query or pass a higher maxMatches.`;
                return false;
            }
            files.push(file);
            matchCount += count;
        }
        return true;
    };

    const processBatch = async (batch: string[]) => {
        let result: SearchBatchResult;
        try {
            result = await searchBatch(batch, perCallLimit);
        } catch (error) {
            if (batch.length > 1) {
                // Find out which repositories fail.
                queue.push(...batch.map((repo) => [repo]));
                return;
            }
            failedRepos.push({ repo: batch[0], error: error instanceof Error ? error.message : String(error) });
            searchedRepos += 1;
            return;
        }
        if (!result.complete && batch.length > 1) {
            // Too many matches for one search: search each repository separately.
            queue.push(...batch.map((repo) => [repo]));
            return;
        }
        if (!add(result.files)) {
            return;
        }
        searchedRepos += batch.length;
        if (!result.complete) {
            truncatedRepos.push({ repo: batch[0], returned: countMatches(result.files), total: result.totalMatchCount });
        }
    };

    await new Promise<void>((resolve, reject) => {
        let active = 0;
        const next = () => {
            if (signal?.aborted) {
                reject(new Error('Canceled'));
                return;
            }
            while (!stoppedEarly && active < concurrency && queue.length > 0) {
                const batch = queue.shift()!;
                active += 1;
                processBatch(batch)
                    .then(() => {
                        active -= 1;
                        next();
                    })
                    .catch(reject);
            }
            if (active === 0 && (queue.length === 0 || stoppedEarly)) {
                resolve();
            }
        };
        next();
    });

    const notSearchedRepos = stoppedEarly ? Math.max(0, repos.length - searchedRepos) : 0;
    return {
        files,
        complete: !stoppedEarly && truncatedRepos.length === 0 && failedRepos.length === 0,
        matchCount,
        searchedRepos,
        truncatedRepos: truncatedRepos.slice(0, MAX_LISTED_REPOS),
        failedRepos: failedRepos.slice(0, MAX_LISTED_REPOS),
        notSearchedRepos,
        ...(stoppedEarly ? { stoppedEarly } : {}),
    };
};

/** A one-line description of what an incomplete search is missing. */
export const describeIncompleteSearch = (result: Pick<SearchAllResult, 'truncatedRepos' | 'failedRepos' | 'notSearchedRepos' | 'stoppedEarly'>) => {
    const parts: string[] = [];
    if (result.truncatedRepos.length > 0) {
        parts.push(`${result.truncatedRepos.length} repositories have more matches than one search returns (${result.truncatedRepos.slice(0, 5).map((repo) => `${repo.repo}: ${repo.returned} of ${repo.total}`).join(', ')}${result.truncatedRepos.length > 5 ? ', …' : ''})`);
    }
    if (result.failedRepos.length > 0) {
        parts.push(`${result.failedRepos.length} repositories could not be searched (${result.failedRepos.slice(0, 5).map((repo) => repo.repo).join(', ')}${result.failedRepos.length > 5 ? ', …' : ''})`);
    }
    if (result.stoppedEarly) {
        parts.push(`${result.stoppedEarly}${result.notSearchedRepos > 0 ? ` ${result.notSearchedRepos} repositories were not searched.` : ''}`);
    }
    return parts.join('; ');
};
