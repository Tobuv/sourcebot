'use client';

import { SearchCommitsMetadata, ToolResult } from "@/features/tools";
import { Separator } from "@/components/ui/separator";
import { SearchQueryParams } from "@/lib/types";
import { createPathWithQueryParams } from "@/lib/utils";
import { GitCommitHorizontal } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";

export const SearchCommitsToolComponent = ({ metadata }: ToolResult<SearchCommitsMetadata>) => {
    const t = useTranslations('chatTools');
    const href = createPathWithQueryParams('/search',
        [SearchQueryParams.query, metadata.query],
        [SearchQueryParams.isRegexEnabled, metadata.isRegexEnabled ? 'true' : null],
        [SearchQueryParams.isCaseSensitivityEnabled, metadata.isCaseSensitivityEnabled ? 'true' : null],
    );

    return (
        <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground">
            <span className="flex-shrink-0">{t('searchedCommits')}</span>
            <Link
                href={href}
                onClick={(e) => e.stopPropagation()}
                className="inline-flex items-center gap-1 text-xs bg-muted hover:bg-accent px-1.5 py-0.5 rounded truncate text-foreground font-mono transition-colors min-w-0"
            >
                <GitCommitHorizontal className="h-3 w-3 flex-shrink-0" />
                {metadata.query}
            </Link>
            <span className="flex-1" />
            <span className="text-xs flex-shrink-0">
                {t('commits', { count: metadata.resultCount })}{metadata.isTruncated ? '+' : ''}
            </span>
            <Separator orientation="vertical" className="h-3 flex-shrink-0" />
        </div>
    );
};
