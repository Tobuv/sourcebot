'use client';

import { useState } from "react";
import { useTranslations } from "next-intl";
import { ChevronDown, SquareFunctionIcon } from "lucide-react";
import { Separator } from "@/components/ui/separator";
import type { ToolResult } from "@/features/tools/types";
import type { RunAnalysisMetadata } from "@/features/deepSearch/analysis/types";
import { cn } from "@/lib/utils";
import { ArtifactList } from "../../artifactList";
import { MarkdownRenderer } from "../markdownRenderer";

const hasReport = (metadata: unknown): metadata is RunAnalysisMetadata =>
    !!metadata && typeof metadata === 'object' && typeof (metadata as RunAnalysisMetadata).code === 'string';

const Section = ({ label, children }: { label: string, children: React.ReactNode }) => (
    <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-muted-foreground">{label}</span>
        {children}
    </div>
);

export const RunAnalysisToolComponent = ({ metadata, output }: ToolResult<RunAnalysisMetadata>) => {
    const t = useTranslations('chatTools');
    const [showCode, setShowCode] = useState(false);

    if (!hasReport(metadata)) {
        return <span className="text-sm text-muted-foreground">{output}</span>;
    }

    return (
        <div className="flex flex-col gap-2 min-w-0">
            <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground min-w-0">
                <SquareFunctionIcon className="h-3.5 w-3.5 flex-shrink-0" />
                <span className="flex-shrink-0">{t('analysisRan')}</span>
                <span className="text-foreground truncate" title={metadata.description}>{metadata.description}</span>
                <span className={cn("flex-shrink-0 ml-auto text-xs", !metadata.ok && "text-destructive")}>
                    {metadata.ok
                        ? t('analysisStats', { seconds: (metadata.durationMs / 1000).toFixed(1), calls: metadata.hostCalls })
                        : t('analysisFailed')}
                </span>
                <Separator orientation="vertical" className="h-3 flex-shrink-0" />
            </div>
            <div className="flex flex-col gap-3 pl-5 min-w-0">
                <button
                    type="button"
                    onClick={() => setShowCode((value) => !value)}
                    className="flex items-center gap-1 self-start text-xs text-muted-foreground hover:text-foreground"
                    aria-expanded={showCode}
                >
                    <ChevronDown className={cn("h-3 w-3 transition-transform -rotate-90", showCode && "rotate-0")} />
                    {t(showCode ? 'analysisHideCode' : 'analysisShowCode')}
                </button>
                {showCode && (
                    <MarkdownRenderer content={`\`\`\`javascript\n${metadata.code}\n\`\`\``} className="text-xs prose-pre:my-0 max-w-none" />
                )}
                {metadata.error && (
                    <pre className="text-xs whitespace-pre-wrap break-words text-destructive font-mono">{metadata.error}</pre>
                )}
                {metadata.warnings && metadata.warnings.length > 0 && (
                    <Section label={t('analysisWarnings')}>
                        <ul className="text-xs list-disc pl-4 text-amber-600 dark:text-amber-400 space-y-0.5">
                            {metadata.warnings.map((warning) => <li key={warning} className="break-words">{warning}</li>)}
                        </ul>
                    </Section>
                )}
                {metadata.resultPreview !== undefined && (
                    <Section label={t('analysisResult')}>
                        <pre className="text-xs whitespace-pre-wrap break-all font-mono max-h-60 overflow-auto rounded-md border bg-muted/40 p-2">{metadata.resultPreview}</pre>
                    </Section>
                )}
                {metadata.logs.length > 0 && (
                    <Section label={t('analysisLogs')}>
                        <pre className="text-xs whitespace-pre-wrap break-all font-mono max-h-40 overflow-auto rounded-md border bg-muted/40 p-2">{metadata.logs.join('\n')}</pre>
                    </Section>
                )}
                {metadata.artifacts.length > 0 && (
                    <Section label={t('analysisFiles')}>
                        <ArtifactList artifacts={metadata.artifacts} preview={false} />
                    </Section>
                )}
            </div>
        </div>
    );
};
