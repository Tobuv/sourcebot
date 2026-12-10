'use client';

import { useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown, ChevronRight, FileTextIcon, SearchIcon } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { FileRow } from "@/features/deepSearch/components/thread/tools/fileRow";
import { cn } from "@/lib/utils";
import type { LedgerEntry, LedgerFile, LedgerSearch } from "../types";

/**
 * Everything the agent looked at while researching a question: the searches
 * it ran and the files it examined.
 */
export const SourcesPanel = ({ sources, className }: { sources: LedgerEntry[], className?: string }) => {
    const t = useTranslations('deepSearch');
    const [isOpen, setIsOpen] = useState(false);
    const searches = sources.filter((entry): entry is LedgerSearch => entry.type === 'search');
    const files = sources.filter((entry): entry is LedgerFile => entry.type === 'file');

    if (searches.length === 0 && files.length === 0) {
        return null;
    }

    return (
        <Collapsible open={isOpen} onOpenChange={setIsOpen} className={cn("mt-4 border rounded-md", className)}>
            <CollapsibleTrigger className="flex flex-row items-center gap-2 w-full px-4 py-3 text-sm hover:bg-accent/50 rounded-md">
                {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                <span className="font-medium">{t('sourcesTitle')}</span>
                <span className="text-muted-foreground">
                    {t('sourcesSummary', { searches: searches.length, files: files.length })}
                </span>
            </CollapsibleTrigger>
            <CollapsibleContent className="px-4 pb-4 flex flex-col gap-4">
                {searches.length > 0 && (
                    <section className="flex flex-col gap-1">
                        <h4 className="flex flex-row items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase">
                            <SearchIcon className="h-3 w-3" />
                            {t('sourcesSearches')}
                        </h4>
                        <ul className="flex flex-col">
                            {searches.map((search, index) => (
                                <li key={index} className="flex flex-row items-center gap-2 py-1 text-sm min-w-0">
                                    <span className="text-xs text-muted-foreground flex-shrink-0 w-28 truncate">{search.tool}</span>
                                    <code className="px-1.5 py-0.5 rounded bg-muted text-xs truncate">{search.query || '—'}</code>
                                    {search.repo && (
                                        <span className="text-xs text-muted-foreground truncate" title={search.repo}>
                                            {search.repo.split('/').pop()}
                                        </span>
                                    )}
                                    {search.resultCount !== undefined && (
                                        <span className="ml-auto text-xs text-muted-foreground flex-shrink-0">
                                            {t('sourcesResultCount', { count: search.resultCount })}
                                        </span>
                                    )}
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                {files.length > 0 && (
                    <section className="flex flex-col gap-1">
                        <h4 className="flex flex-row items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase">
                            <FileTextIcon className="h-3 w-3" />
                            {t('sourcesFiles')}
                        </h4>
                        <div className="flex flex-col -mx-3">
                            {files.map((file) => (
                                <FileRow key={`${file.repo}:${file.revision}:${file.path}`} file={file} />
                            ))}
                        </div>
                    </section>
                )}
            </CollapsibleContent>
        </Collapsible>
    );
};
