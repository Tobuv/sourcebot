import type { Source } from "@/features/tools/types";
import type { LedgerEntry, LedgerFile, LedgerSearch } from "../types";

const fileKey = (file: { repo: string, path: string, revision: string }) => `${file.repo}::${file.path}@${file.revision}`;

/**
 * Returns the names of all repositories referenced by ledger entries: files
 * read, repositories searched, and repositories that appear in search results.
 */
export const getLedgerRepos = (entries: LedgerEntry[]): string[] => {
    const repos = new Set<string>();
    entries.forEach((entry) => {
        if (entry.type === 'file') {
            repos.add(entry.repo);
            return;
        }
        if (entry.repo) {
            repos.add(entry.repo);
        }
        entry.resultRepos?.forEach((repo) => repos.add(repo));
    });
    return [...repos];
};

/**
 * Records everything the agent looked at while researching a question: the
 * searches it ran and the files it read. The ledger backs the "sources" panel
 * and is used to validate the references in the final answer.
 */
export class SourceLedger {
    private readonly searches: LedgerSearch[] = [];
    private readonly files = new Map<string, LedgerFile>();

    constructor(initial: LedgerEntry[] = []) {
        initial.forEach((entry) => {
            if (entry.type === 'search') {
                this.searches.push(entry);
            } else {
                this.files.set(fileKey(entry), entry);
            }
        });
    }

    addSearch(search: Omit<LedgerSearch, 'type'>) {
        this.searches.push({ type: 'search', ...search });
    }

    addSource(source: Source) {
        if (source.type !== 'file') {
            return;
        }
        const entry: LedgerFile = {
            type: 'file',
            repo: source.repo,
            path: source.path,
            revision: source.revision,
            name: source.name,
        };
        this.files.set(fileKey(entry), entry);
    }

    merge(other: SourceLedger) {
        other.entries.forEach((entry) => {
            if (entry.type === 'search') {
                this.searches.push(entry);
            } else {
                this.files.set(fileKey(entry), entry);
            }
        });
    }

    get entries(): LedgerEntry[] {
        return [...this.searches, ...this.files.values()];
    }

    get fileEntries(): LedgerFile[] {
        return [...this.files.values()];
    }

    /** Whether the given file (any revision) has been seen by the agent. */
    hasFile(repo: string, path: string) {
        return this.fileEntries.some((file) =>
            (file.repo === repo || file.repo.endsWith(`/${repo}`) || repo.endsWith(`/${file.repo}`)) &&
            (file.path === path || file.path.endsWith(`/${path}`) || path.endsWith(`/${file.path}`))
        );
    }

    get repos(): string[] {
        return getLedgerRepos(this.entries);
    }
}
