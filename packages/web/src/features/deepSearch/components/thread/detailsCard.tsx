'use client';

import { Card, CardContent } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Separator } from '@/components/ui/separator';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn, getShortenedNumberDisplayString } from '@/lib/utils';
import isEqual from "fast-deep-equal/react";
import { useStickToBottom } from 'use-stick-to-bottom';
import { Brain, ChevronDown, ChevronRight, Clock, InfoIcon, Loader2, ScanSearchIcon, Wrench, Zap } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { usePrevious } from '@uidotdev/usehooks';
import { SBChatMessageMetadata, SBChatMessagePart } from '@/features/deepSearch/message/types';
import { SearchScopeIcon } from '@/features/deepSearch/components/composer/searchScopeIcon';
import { MarkdownRenderer } from './markdownRenderer';
import { FindSymbolDefinitionsToolComponent } from './tools/findSymbolDefinitionsToolComponent';
import { FindSymbolReferencesToolComponent } from './tools/findSymbolReferencesToolComponent';
import { GlobToolComponent } from './tools/globToolComponent';
import { GrepToolComponent } from './tools/grepToolComponent';
import { GetDiffToolComponent } from './tools/getDiffToolComponent';
import { ListCommitsToolComponent } from './tools/listCommitsToolComponent';
import { ListReposToolComponent } from './tools/listReposToolComponent';
import { ListTreeToolComponent } from './tools/listTreeToolComponent';
import { SearchCommitsToolComponent } from './tools/searchCommitsToolComponent';
import { ListBranchesToolComponent } from './tools/listBranchesToolComponent';
import { ReadFileToolComponent } from './tools/readFileToolComponent';
import { LoadSkillToolComponent } from './tools/loadSkillToolComponent';
import { McpToolComponent } from './tools/mcpToolComponent';
import { CodeFinderToolComponent } from './tools/codeFinderToolComponent';
import { ReadConversationToolComponent } from './tools/readConversationToolComponent';
import { RunAnalysisToolComponent } from './tools/runAnalysisToolComponent';
import { ReadArtifactToolComponent } from './tools/readArtifactToolComponent';
import { FanOutToolComponent } from './tools/fanOutToolComponent';
import { ToolOutputGuard } from './tools/toolOutputGuard';
import { useLocale, useTranslations } from "next-intl";
import { formatCost, sumCostAmounts } from "@/features/deepSearch/cost";

/** The tooltip of the search scopes lists at most this many. */
const MAX_LISTED_SCOPES = 15;

interface DetailsCardProps {
    isExpanded: boolean;
    onExpandedChanged: (isExpanded: boolean) => void;
    isThinking: boolean;
    isStreaming: boolean;
    thinkingSteps: SBChatMessagePart[][];
    metadata?: SBChatMessageMetadata;
}

const DetailsCardComponent = ({
    isExpanded,
    onExpandedChanged,
    isThinking,
    isStreaming,
    metadata,
    thinkingSteps,
}: DetailsCardProps) => {
    const t = useTranslations('chatThread');
    const locale = useLocale();

    const toolCallCount = useMemo(() => thinkingSteps.flat().filter(part => part.type.startsWith('tool-') || part.type === 'dynamic-tool').length, [thinkingSteps]);

    const handleExpandedChanged = useCallback((next: boolean) => {
        onExpandedChanged(next);
    }, [onExpandedChanged]);

    return (
        <Card className="mb-4">
            <Collapsible open={isExpanded} onOpenChange={handleExpandedChanged}>
                <CollapsibleTrigger asChild>
                    <CardContent
                        className={cn("p-3 cursor-pointer hover:bg-muted", {
                            "rounded-lg": !isExpanded,
                            "rounded-t-lg": isExpanded,
                        })}
                    >
                        <div className="flex items-center justify-between w-full">
                            <div className="flex items-center space-x-4">

                                <p className="flex items-center font-semibold text-muted-foreground text-sm">
                                    {isThinking ? (
                                        <>
                                            <Loader2 className="w-4 h-4 animate-spin mr-1 flex-shrink-0" />
                                            {t('thinking')}
                                        </>
                                    ) : (
                                        <>
                                            <InfoIcon className="w-4 h-4 mr-1 flex-shrink-0" />
                                            {t('details')}
                                        </>
                                    )}
                                </p>
                                {!isStreaming && (
                                    <>
                                        <Separator orientation="vertical" className="h-4" />
                                        {(metadata?.selectedSearchScopes && metadata.selectedSearchScopes.length > 0) && (
                                            <Tooltip>
                                                <TooltipTrigger asChild>
                                                    <div className="flex items-center text-xs cursor-help">
                                                        <ScanSearchIcon className="w-3 h-3 mr-1 flex-shrink-0" />
                                                        {t('searchScopes', { count: metadata.selectedSearchScopes.length })}
                                                    </div>
                                                </TooltipTrigger>
                                                <TooltipContent side="bottom">
                                                    <div className="max-w-xs">
                                                        <div className="space-y-2">
                                                            {metadata.selectedSearchScopes.slice(0, MAX_LISTED_SCOPES).map((item) => (
                                                                <div key={item.value} className="flex items-center gap-2 text-xs">
                                                                    <SearchScopeIcon searchScope={item} className="h-3 w-3" />
                                                                    <span>{item.name}</span>
                                                                </div>
                                                            ))}
                                                            {metadata.selectedSearchScopes.length > MAX_LISTED_SCOPES && (
                                                                <p className="text-xs text-muted-foreground">
                                                                    {t('moreScopes', { count: metadata.selectedSearchScopes.length - MAX_LISTED_SCOPES })}
                                                                </p>
                                                            )}
                                                        </div>
                                                    </div>
                                                </TooltipContent>
                                            </Tooltip>
                                        )}
                                        {metadata?.modelName && (
                                            <div className="flex items-center text-xs">
                                                <Brain className="w-3 h-3 mr-1 flex-shrink-0" />
                                                {metadata?.modelName}
                                            </div>
                                        )}
                                        {metadata?.totalTokens && (
                                            <Tooltip>
                                                <TooltipTrigger asChild>
                                                    <div className="flex items-center text-xs cursor-help">
                                                        <Zap className="w-3 h-3 mr-1 flex-shrink-0" />
                                                        {t('tokens', { count: getShortenedNumberDisplayString(metadata.totalTokens + (metadata.subtaskTokens ?? 0), 0) })}
                                                    </div>
                                                </TooltipTrigger>
                                                <TooltipContent side="bottom">
                                                    <div className="space-y-1 text-xs">
                                                        <div className="flex justify-between gap-4">
                                                            <span className="text-muted-foreground">{t('tokensInput')}</span>
                                                            <span>{metadata.totalInputTokens?.toLocaleString() ?? '—'}</span>
                                                        </div>
                                                        {!!metadata.totalCacheReadTokens && (
                                                            <div className="flex justify-between gap-4 pl-2">
                                                                <span className="text-muted-foreground">{t('tokensCacheRead')}</span>
                                                                <span>
                                                                    {metadata.totalCacheReadTokens.toLocaleString()}
                                                                    {metadata.totalInputTokens ? ` (${Math.round(metadata.totalCacheReadTokens / metadata.totalInputTokens * 100)}%)` : ''}
                                                                </span>
                                                            </div>
                                                        )}
                                                        {!!metadata.totalCacheWriteTokens && (
                                                            <div className="flex justify-between gap-4 pl-2">
                                                                <span className="text-muted-foreground">{t('tokensCacheWrite')}</span>
                                                                <span>{metadata.totalCacheWriteTokens.toLocaleString()}</span>
                                                            </div>
                                                        )}
                                                        <div className="flex justify-between gap-4">
                                                            <span className="text-muted-foreground">{t('tokensOutput')}</span>
                                                            <span>{metadata.totalOutputTokens?.toLocaleString() ?? '—'}</span>
                                                        </div>
                                                        <div className="flex justify-between gap-4 border-t border-border pt-1">
                                                            <span className="text-muted-foreground">{t('tokensTotal')}</span>
                                                            <span>{metadata.totalTokens.toLocaleString()}</span>
                                                        </div>
                                                        {!!metadata.subtaskTokens && (
                                                            <>
                                                                <div className="flex justify-between gap-4">
                                                                    <span className="text-muted-foreground">{t('tokensSubtasks')}</span>
                                                                    <span>{metadata.subtaskTokens.toLocaleString()}</span>
                                                                </div>
                                                                <div className="flex justify-between gap-4 border-t border-border pt-1">
                                                                    <span className="text-muted-foreground">{t('tokensGrandTotal')}</span>
                                                                    <span>{(metadata.totalTokens + metadata.subtaskTokens).toLocaleString()}</span>
                                                                </div>
                                                            </>
                                                        )}
                                                        {sumCostAmounts(metadata.estimatedCost, metadata.subtaskEstimatedCost).length > 0 && (
                                                            <div className="flex justify-between gap-4">
                                                                <span className="text-muted-foreground">{t('estimatedCost')}</span>
                                                                <span>{formatCost(sumCostAmounts(metadata.estimatedCost, metadata.subtaskEstimatedCost), locale)}</span>
                                                            </div>
                                                        )}
                                                    </div>
                                                </TooltipContent>
                                            </Tooltip>
                                        )}
                                        {metadata?.totalResponseTimeMs && (
                                            <div className="flex items-center text-xs">
                                                <Clock className="w-3 h-3 mr-1 flex-shrink-0" />
                                                {t('seconds', { count: Math.round(metadata.totalResponseTimeMs / 1000) })}
                                            </div>
                                        )}
                                        {toolCallCount > 0 && (
                                            <div className="flex items-center text-xs">
                                                <Wrench className="w-3 h-3 mr-1 flex-shrink-0" />
                                                {t('toolCalls', { count: toolCallCount })}
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>

                            {isExpanded ? (
                                <ChevronDown className="w-4 h-4 text-muted-foreground" />
                            ) : (
                                <ChevronRight className="w-4 h-4 text-muted-foreground" />
                            )}
                        </div>
                    </CardContent>
                </CollapsibleTrigger>
                <CollapsibleContent>
                    <CardContent className="mt-2 p-0">
                        <ThinkingSteps
                            thinkingSteps={thinkingSteps}
                            isStreaming={isStreaming}
                            isThinking={isThinking}
                        />
                    </CardContent>
                </CollapsibleContent>
            </Collapsible>
        </Card>
    )
}

export const DetailsCard = memo(DetailsCardComponent, isEqual);


const ThinkingSteps = ({ thinkingSteps, isStreaming, isThinking }: { thinkingSteps: SBChatMessagePart[][], isStreaming: boolean, isThinking: boolean }) => {
    const t = useTranslations('chatThread');
    const { scrollRef, contentRef, scrollToBottom } = useStickToBottom();
    const [shouldStick, setShouldStick] = useState(isThinking);
    const prevIsThinking = usePrevious(isThinking);

    useEffect(() => {
        if (prevIsThinking && !isThinking) {
            scrollToBottom();
            setShouldStick(false);
        } else if (!prevIsThinking && isThinking) {
            setShouldStick(true);
        }
    }, [isThinking, prevIsThinking, scrollToBottom]);

    return (
        <div ref={scrollRef} className="max-h-[350px] overflow-y-auto px-6 py-2">
            <div ref={shouldStick ? contentRef : undefined}>
                {thinkingSteps.length === 0 ? (
                    isStreaming ? (
                        <Skeleton className="h-24 w-full" />
                    ) : (
                        <p className="text-sm text-muted-foreground">{t('noThinkingSteps')}</p>
                    )
                ) : thinkingSteps.map((step, index) => (
                    <div key={index}>
                        {step.map((part, index) => (
                            <div key={index} className="mb-2">
                                <StepPartRenderer part={part} />
                            </div>
                        ))}
                    </div>
                ))}
            </div>
        </div>
    );
}


export const StepPartRenderer = ({ part }: { part: SBChatMessagePart }) => {
    const tTools = useTranslations('chatTools');
    switch (part.type) {
        case 'reasoning':
        case 'text':
            return (
                <MarkdownRenderer
                    content={part.text}
                    className="text-sm prose-p:m-0 prose-code:text-xs"
                />
            )
        case 'tool-read_file':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.readFile')}
                >
                    {(output) => <ReadFileToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-grep':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.search')}
                >
                    {(output) => <GrepToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-glob':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.searchFiles')}
                >
                    {(output) => <GlobToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-find_symbol_definitions':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.definitions')}
                >
                    {(output) => <FindSymbolDefinitionsToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-find_symbol_references':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.references')}
                >
                    {(output) => <FindSymbolReferencesToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-list_repos':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.listRepos')}
                >
                    {(output) => <ListReposToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-list_commits':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.listCommits')}
                >
                    {(output) => <ListCommitsToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-get_diff':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.compare')}
                >
                    {(output) => <GetDiffToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-list_tree':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.listTree')}
                >
                    {(output) => <ListTreeToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-search_commits':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.searchCommits')}
                >
                    {(output) => <SearchCommitsToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-list_branches':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.listBranches')}
                >
                    {(output) => <ListBranchesToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-load_skill':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.loadSkill')}
                >
                    {(output) => <LoadSkillToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-code_finder':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.codeFinder')}
                >
                    {(output) => <CodeFinderToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-read_conversation':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.readConversation')}
                >
                    {(output) => <ReadConversationToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-run_analysis':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.runAnalysis')}
                >
                    {(output) => <RunAnalysisToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-read_artifact':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.readArtifact')}
                >
                    {(output) => <ReadArtifactToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'tool-fan_out':
            return (
                <ToolOutputGuard
                    part={part}
                    loadingText={tTools('loading.fanOut')}
                >
                    {(output) => <FanOutToolComponent {...output} />}
                </ToolOutputGuard>
            )
        case 'data-source':
        case 'data-skill':
            return null;
        case 'dynamic-tool':
            return <McpToolComponent part={part} />;
        case 'file':
        case 'source-document':
        case 'source-url':
        case 'step-start':
            return null;
        default:
            // Guarantees this switch-case to be exhaustive
            part satisfies never;
            return null;
    }
}