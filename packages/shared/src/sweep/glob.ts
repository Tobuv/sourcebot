import micromatch from "micromatch";

/**
 * The single glob implementation used by sweeps. File lists, stage filters, known
 * exclusions and the UI all use it so that "which files are in scope" has one answer.
 *
 * Paths are repository-relative and use `/`. Dot files match.
 */
const OPTIONS: micromatch.Options = { dot: true };

export const createGlobMatcher = (patterns: string[]): ((path: string) => boolean) => {
    // @note: one matcher per pattern. Combining patterns into a single brace pattern
    // (`{a,b}`) breaks `**/` matching files at the repository root.
    const matchers = patterns.map((p) => micromatch.matcher(p, OPTIONS));
    return (path) => matchers.some((m) => m(path));
};

/** The first pattern matching `path`, if any. */
export const findMatchingGlob = (patterns: string[], path: string): string | undefined => {
    return patterns.find((p) => micromatch.isMatch(path, p, OPTIONS));
};

/** Creates a matcher for "included and not excluded". */
export const createScopeMatcher = (include: string[], exclude: string[]): ((path: string) => boolean) => {
    const isIncluded = createGlobMatcher(include);
    const isExcluded = createGlobMatcher(exclude);
    return (path) => isIncluded(path) && !isExcluded(path);
};
