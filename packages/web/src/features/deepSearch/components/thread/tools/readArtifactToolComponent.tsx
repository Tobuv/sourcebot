'use client';

import { useTranslations } from "next-intl";
import { FileTextIcon } from "lucide-react";
import { Separator } from "@/components/ui/separator";
import type { ToolResult } from "@/features/tools/types";
import type { ReadArtifactMetadata } from "@/features/deepSearch/analysis/types";
import { useArtifactPath } from "../../artifactLinks";

export const ReadArtifactToolComponent = ({ metadata, output }: ToolResult<ReadArtifactMetadata>) => {
    const t = useTranslations('chatTools');
    const getPath = useArtifactPath();
    if (!metadata?.id) {
        return <span className="text-sm text-muted-foreground">{output}</span>;
    }
    return (
        <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground min-w-0">
            <FileTextIcon className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="flex-shrink-0">{t('readArtifact')}</span>
            <a href={getPath(metadata.id)} target="_blank" rel="noopener noreferrer" className="text-foreground truncate hover:underline">{metadata.name}</a>
            {metadata.truncated && <span className="flex-shrink-0 ml-auto text-xs">{t('readArtifactTruncated')}</span>}
            <Separator orientation="vertical" className="h-3 flex-shrink-0 ml-auto" />
        </div>
    );
};
