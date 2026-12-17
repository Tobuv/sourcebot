'use client';

import Link from "next/link";
import { useTranslations } from "next-intl";
import { ScanSearchIcon } from "lucide-react";
import { getBrowsePath } from "@/app/(app)/browse/hooks/utils";
import { VscodeFileIcon } from "@/app/components/vscodeFileIcon";
import { Separator } from "@/components/ui/separator";
import type { ToolResult } from "@/features/tools/types";
import type { CodeFinderMetadata } from "@/features/deepSearch/codeFinder/types";
import { MarkdownRenderer } from "../markdownRenderer";
import { RevisionBadge } from "./revisionBadge";

/** Whether a code_finder result carries the sub-agent's report (failed calls only carry an error message). */
const hasReport = (metadata: unknown): metadata is CodeFinderMetadata =>
    !!metadata && typeof metadata === 'object' && Array.isArray((metadata as CodeFinderMetadata).locations);

export const CodeFinderToolComponent = ({ metadata, output }: ToolResult<CodeFinderMetadata>) => {
    const t = useTranslations('chatTools');

    if (!hasReport(metadata)) {
        return <span className="text-sm text-muted-foreground">{output}</span>;
    }

    const repoName = metadata.repo.split('/').pop() ?? metadata.repo;
    return (
        <div className="flex flex-col gap-2 min-w-0">
            <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground min-w-0">
                <ScanSearchIcon className="h-3.5 w-3.5 flex-shrink-0" />
                <span className="flex-shrink-0">{t('codeFinderLocated')}</span>
                <span className="text-foreground truncate" title={metadata.query}>{metadata.query}</span>
                <span className="flex-shrink-0">{t('in')}</span>
                <span className="text-xs bg-muted px-1.5 py-0.5 rounded font-medium text-foreground flex-shrink-0" title={metadata.repo}>{repoName}</span>
                <RevisionBadge revision={metadata.revision} />
                <span className="flex-shrink-0 ml-auto text-xs">
                    {t('codeFinderStats', { locations: metadata.locations.length, steps: metadata.steps })}
                </span>
                <Separator orientation="vertical" className="h-3 flex-shrink-0" />
            </div>
            <div className="flex flex-col gap-2 pl-5">
                {metadata.summary.trim() && (
                    <MarkdownRenderer content={metadata.summary} className="text-sm prose-p:m-0 prose-code:text-xs" />
                )}
                {metadata.incomplete && (
                    <span className="text-xs text-muted-foreground">{t('codeFinderIncomplete')}</span>
                )}
                {metadata.locations.length > 0 && (
                    <div className="flex flex-col rounded-md border divide-y">
                        {metadata.locations.map((location, index) => {
                            const name = location.path.split('/').pop() ?? location.path;
                            const range = location.startLine
                                ? `L${location.startLine}${location.endLine && location.endLine !== location.startLine ? `-${location.endLine}` : ''}`
                                : undefined;
                            return (
                                <Link
                                    key={`${location.path}-${index}`}
                                    href={getBrowsePath({
                                        repoName: metadata.repo,
                                        revisionName: metadata.revision,
                                        path: location.path,
                                        pathType: 'blob',
                                        highlightRange: location.startLine ? {
                                            start: { lineNumber: location.startLine },
                                            end: { lineNumber: location.endLine ?? location.startLine },
                                        } : undefined,
                                    })}
                                    onClick={(event) => event.stopPropagation()}
                                    className="flex flex-col gap-0.5 px-3 py-1.5 hover:bg-accent transition-colors min-w-0"
                                >
                                    <span className="flex items-center gap-2 min-w-0">
                                        <VscodeFileIcon fileName={name} className="flex-shrink-0" />
                                        <span className="text-sm font-medium truncate" title={location.path}>{location.path}</span>
                                        {range && <span className="text-xs text-muted-foreground flex-shrink-0">{range}</span>}
                                        {!location.verified && (
                                            <span className="text-xs text-muted-foreground flex-shrink-0" title={t('codeFinderUnverifiedHint')}>{t('codeFinderUnverified')}</span>
                                        )}
                                    </span>
                                    <span className="text-xs text-muted-foreground pl-6">{location.reason}</span>
                                </Link>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
};
