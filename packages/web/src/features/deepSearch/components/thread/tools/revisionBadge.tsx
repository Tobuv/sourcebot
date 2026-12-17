'use client';

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { GitBranch } from "lucide-react";
import { useTranslations } from "next-intl";

/** The default branch: no badge. */
const isDefaultRevision = (revision: string | undefined): revision is undefined =>
    !revision || revision === 'HEAD';

/**
 * The branch, tag or commit a tool call searched or read, when it is not the
 * default branch; marked when it was searched live with git (not indexed).
 */
export const RevisionBadge = ({ revision, unindexedRepos, missingRepos, isUnindexed }: {
    revision?: string;
    /** Repositories searched live with git. */
    unindexedRepos?: string[];
    /** Repositories without this revision. */
    missingRepos?: string[];
    /** Searched live with git (when the repositories are not listed). */
    isUnindexed?: boolean;
}) => {
    const t = useTranslations('chatTools');
    if (isDefaultRevision(revision)) {
        return null;
    }
    const live = isUnindexed || (unindexedRepos?.length ?? 0) > 0;
    const details = [
        ...(live ? [t('searchedLiveTooltip')] : []),
        ...(unindexedRepos && unindexedRepos.length > 0 ? [t('searchedLiveRepos', { repos: unindexedRepos.join(', ') })] : []),
        ...(missingRepos && missingRepos.length > 0 ? [t('revisionMissingRepos', { repos: missingRepos.join(', ') })] : []),
    ];

    const badge = (
        <span className="inline-flex items-center gap-1 min-w-0 flex-shrink">
            <span className="inline-flex items-center gap-0.5 text-xs bg-muted px-1 py-0.5 rounded text-foreground min-w-0">
                <GitBranch className="h-3 w-3 flex-shrink-0" />
                <span className="truncate max-w-[160px]">{revision}</span>
            </span>
            {live && <span className="text-xs text-muted-foreground flex-shrink-0">{t('searchedLive')}</span>}
        </span>
    );

    if (details.length === 0) {
        return badge;
    }
    return (
        <Tooltip>
            <TooltipTrigger asChild>{badge}</TooltipTrigger>
            <TooltipContent className="max-w-sm">
                {details.map((line) => <p key={line}>{line}</p>)}
            </TooltipContent>
        </Tooltip>
    );
};
