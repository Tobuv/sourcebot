/**
 * Collects the names of the repositories whose content appears in a tool
 * result, from the metadata the code tools return (matched files, repository
 * info, listed repositories, commits). Viewers of a shared conversation must
 * have access to all of them, since tool results are shown in the thread.
 */
export const collectResultRepos = (metadata: unknown): string[] => {
    const repos = new Set<string>();
    const add = (value: unknown) => {
        if (typeof value === 'string' && value.length > 0) {
            repos.add(value);
        }
    };
    if (!metadata || typeof metadata !== 'object') {
        return [];
    }
    const record = metadata as Record<string, unknown>;

    add(record.repo);
    for (const key of ['inputRepo', 'repoInfo']) {
        const info = record[key];
        if (info && typeof info === 'object') {
            add((info as Record<string, unknown>).name);
        }
    }
    if (record.repoInfoMap && typeof record.repoInfoMap === 'object') {
        Object.keys(record.repoInfoMap).forEach(add);
    }
    if (Array.isArray(record.files)) {
        record.files.forEach((file) => {
            if (file && typeof file === 'object') {
                add((file as Record<string, unknown>).repo);
            }
        });
    }
    if (Array.isArray(record.repos)) {
        record.repos.forEach((repo) => {
            add(typeof repo === 'string' ? repo : (repo as Record<string, unknown> | null)?.name);
        });
    }
    return [...repos];
};
