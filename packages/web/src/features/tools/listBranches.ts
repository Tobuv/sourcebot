import { getRepoInfoByName } from "@/actions";
import { DEFAULT_LIST_BRANCHES_LIMIT, GitRefInfo, listBranches, MAX_LIST_BRANCHES_LIMIT } from "@/features/git/listBranchesApi";
import { isServiceError } from "@/lib/utils";
import { CodeHostType } from "@sourcebot/db";
import { z } from "zod";
import description from "./listBranches.txt";
import { logger } from "./logger";
import { ToolDefinition } from "./types";

const MAX_SUBJECT_LENGTH = 100;

const listBranchesShape = {
    repo: z.string().describe("The repository to list the branches and tags of"),
    query: z.string().describe("Only branches and tags whose name contains this text (case-insensitive), or matches this glob when it contains `*` (e.g. `release/*`)").optional(),
    tagsOnly: z.boolean().describe("Only list tags").optional(),
    headsOnly: z.boolean().describe("Only list branches").optional(),
    containsCommit: z.string().describe("Only list the branches and tags that contain this commit (a SHA, or any branch or tag name)").optional(),
    limit: z.number().int().positive().max(MAX_LIST_BRANCHES_LIMIT)
        .describe(`Maximum number of branches and tags to return (default ${DEFAULT_LIST_BRANCHES_LIMIT}, max ${MAX_LIST_BRANCHES_LIMIT})`).optional(),
};

export type ListBranchesRepoInfo = {
    name: string;
    displayName: string;
    codeHostType: CodeHostType;
};

export type ListBranchesMetadata = {
    repo: string;
    repoInfo: ListBranchesRepoInfo;
    refs: GitRefInfo[];
    totalCount: number;
    query?: string;
    tagsOnly?: boolean;
    headsOnly?: boolean;
    /** The commit `containsCommit` resolved to. */
    containsCommit?: string;
};

const describeRef = (ref: GitRefInfo): string => {
    const labels = [ref.type, ...(ref.isDefault ? ['default'] : []), ...(ref.isIndexed ? ['indexed'] : [])];
    const subject = ref.subject.length > MAX_SUBJECT_LENGTH ? `${ref.subject.slice(0, MAX_SUBJECT_LENGTH)}…` : ref.subject;
    return `- ${ref.name} (${labels.join(', ')}) ${ref.commit.slice(0, 12)} ${ref.date.slice(0, 10)} ${subject}`.trimEnd();
};

export const listBranchesDefinition: ToolDefinition<"list_branches", typeof listBranchesShape, ListBranchesMetadata> = {
    name: "list_branches",
    title: "List branches and tags",
    isReadOnly: true,
    isIdempotent: true,
    description,
    inputSchema: z.object(listBranchesShape),
    execute: async ({ repo, query, tagsOnly, headsOnly, containsCommit, limit }, _context) => {
        logger.debug('list_branches', { repo, query, tagsOnly, headsOnly, containsCommit, limit });
        if (tagsOnly && headsOnly) {
            throw new Error('Set at most one of `tagsOnly` and `headsOnly`.');
        }

        const response = await listBranches({ repo, query, tagsOnly, headsOnly, containsCommit, limit });
        if (isServiceError(response)) {
            throw new Error(response.message);
        }

        const repoInfoResult = await getRepoInfoByName(repo);
        if (isServiceError(repoInfoResult) || !repoInfoResult) {
            throw new Error(`Repository "${repo}" not found.`);
        }
        const repoInfo: ListBranchesRepoInfo = {
            name: repoInfoResult.name,
            displayName: repoInfoResult.displayName ?? repoInfoResult.name,
            codeHostType: repoInfoResult.codeHostType,
        };

        const count = response.totalCount;
        const kind = tagsOnly
            ? (count === 1 ? 'tag' : 'tags')
            : headsOnly
                ? (count === 1 ? 'branch' : 'branches')
                : (count === 1 ? 'branch or tag' : count === 0 ? 'branches or tags' : 'branches and tags');
        const filters = [
            ...(query ? [`matching "${query}"`] : []),
            ...(response.containsCommit ? [`containing commit ${response.containsCommit.slice(0, 12)}`] : []),
        ].join(' ');
        const lines: string[] = [];
        if (response.totalCount === 0) {
            lines.push(`No ${kind}${filters ? ` ${filters}` : ''} in ${repo}.`);
        } else {
            const shown = response.refs.length < response.totalCount
                ? `Showing ${response.refs.length} of ${response.totalCount}`
                : `${response.totalCount}`;
            lines.push(`${shown} ${kind}${filters ? ` ${filters}` : ''} in ${repo} (default branch first, then newest commit first):`);
            lines.push(...response.refs.map(describeRef));
            if (response.refs.length < response.totalCount) {
                lines.push('', 'Narrow the list with `query` or raise `limit` to see the others.');
            }
            lines.push('', 'Branches and tags marked "indexed" are searched through the index; the others are searched live with git (slower).');
        }

        return {
            output: lines.join('\n'),
            metadata: {
                repo,
                repoInfo,
                refs: response.refs,
                totalCount: response.totalCount,
                ...(query ? { query } : {}),
                ...(tagsOnly ? { tagsOnly } : {}),
                ...(headsOnly ? { headsOnly } : {}),
                ...(response.containsCommit ? { containsCommit: response.containsCommit } : {}),
            },
        };
    },
};
