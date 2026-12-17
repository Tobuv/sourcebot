'use client';

import { ListBranchesMetadata, ToolResult } from "@/features/tools";
import { RepoBadge } from "./repoBadge";
import { Separator } from "@/components/ui/separator";
import { useTranslations } from "next-intl";

export const ListBranchesToolComponent = ({ metadata }: ToolResult<ListBranchesMetadata>) => {
    const t = useTranslations('chatTools');
    const label = t('refs', { count: metadata.totalCount });
    const filter = metadata.containsCommit
        ? t('containingCommit', { commit: metadata.containsCommit.slice(0, 12) })
        : metadata.query;

    return (
        <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground">
            <span className="flex-shrink-0">{t('listedBranchesBefore')}</span>
            <RepoBadge repo={metadata.repoInfo} />
            {t('listedBranchesAfter').trim() && <span className="flex-shrink-0">{t('listedBranchesAfter')}</span>}
            {filter && <code className="text-xs truncate min-w-0">{filter}</code>}
            <span className="flex-1" />
            <span className="text-xs flex-shrink-0">{label}</span>
            <Separator orientation="vertical" className="h-3 flex-shrink-0" />
        </div>
    );
};
