'use client';

import { Fragment, useCallback, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useStickToBottom } from "use-stick-to-bottom";
import { useLocale, useTranslations } from "next-intl";
import { getStartErrorReason } from "./startErrorMessage";
import { getIntlLocale } from "@/i18n/dateLocale";
import { AlertCircleIcon, ArrowDownIcon, BanIcon, Loader2, PauseCircleIcon, TelescopeIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useToast } from "@/components/hooks/use-toast";
import { ChatThreadListItem } from "@/features/deepSearch/components/thread";
import type { LanguageModelInfo, SBChatMessage, Source } from "@/features/deepSearch/message/types";
import { RepositoryQuery, SearchContextQuery } from "@/lib/types";
import { isServiceError } from "@/lib/utils";
import type { ConversationResponse, QuestionResponse } from "../schemas";
import type { LedgerEntry, QuestionSnapshot } from "../types";
import { getLedgerRepos } from "../runtime/ledger";
import { addDeepSearchQuestion, cancelDeepSearchConversation } from "../client";
import { ComposerSubmission, DeepSearchComposer } from "./deepSearchComposer";
import { SourcesPanel } from "./sourcesPanel";
import { ArtifactLinkProvider } from "./artifactLinks";
import { ArtifactsPanel } from "./artifactList";
import { isActiveQuestionState, useQuestionSnapshot } from "./useQuestionSnapshot";
import { FanoutPanel } from "./fanoutPanel";
import type { FanoutBatchSummary } from "../fanout/types";

interface DeepSearchThreadProps {
    conversation: ConversationResponse;
    languageModels: LanguageModelInfo[];
    repos: RepositoryQuery[];
    searchContexts: SearchContextQuery[];
    /** Whether the viewer can ask follow-up questions. */
    canAskFollowUp: boolean;
    /** Whether the viewer may ask follow-up questions in deep mode. */
    canUseDeepMode?: boolean;
    /** Set when the conversation is viewed through a share link. */
    shareToken?: string;
}

type QuestionView = {
    question: QuestionResponse;
    userMessage: SBChatMessage;
    assistantMessage?: SBChatMessage;
    state: QuestionSnapshot['state'];
    stepCount: number;
    errorMessage?: string;
    sources: LedgerEntry[];
    /** Batches of sub-tasks that run or await approval. */
    fanout?: FanoutBatchSummary[];
};

const toQuestionView = (question: QuestionResponse, snapshot: QuestionSnapshot | undefined): QuestionView => {
    // While a question is being researched, the live snapshot is ahead of the
    // data the page was rendered with.
    const live = snapshot && snapshot.questionId === question.id && isActiveQuestionState(question.state)
        ? snapshot
        : undefined;
    const storedMessages = (question.messages ?? []) as SBChatMessage[];
    return {
        question,
        userMessage: {
            id: `${question.id}-question`,
            role: 'user',
            parts: [{ type: 'text', text: question.question }],
        },
        assistantMessage: live ? live.message : storedMessages[storedMessages.length - 1],
        state: live?.state ?? question.state,
        stepCount: live?.stepCount ?? question.stepCount,
        errorMessage: live?.errorMessage ?? question.error?.message,
        sources: (live?.sources ?? question.sources) as LedgerEntry[],
        fanout: isActiveQuestionState(question.state) ? (live ? live.fanout : question.fanout) : undefined,
    };
};

export const DeepSearchThread = ({
    conversation,
    languageModels,
    repos,
    searchContexts,
    canAskFollowUp,
    canUseDeepMode = false,
    shareToken,
}: DeepSearchThreadProps) => {
    const t = useTranslations('deepSearch');
    const intlLocale = getIntlLocale(useLocale());
    const router = useRouter();
    const { toast } = useToast();
    const [isRefreshing, startRefresh] = useTransition();
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isCanceling, setIsCanceling] = useState(false);
    const { scrollRef, contentRef, scrollToBottom, isAtBottom } = useStickToBottom({ initial: false });

    const refresh = useCallback(() => startRefresh(() => router.refresh()), [router]);

    const activeQuestion = useMemo(
        () => conversation.questions.findLast((question) => isActiveQuestionState(question.state)),
        [conversation.questions],
    );

    const snapshot = useQuestionSnapshot({
        conversationId: conversation.id,
        questionId: activeQuestion?.id,
        shareToken,
        onFinished: refresh,
        // The page re-checks access and shows why the conversation can no longer be viewed.
        onDenied: refresh,
    });

    const views = useMemo(
        () => conversation.questions.map((question) => toQuestionView(question, snapshot)),
        [conversation.questions, snapshot],
    );

    const isResearching = views.some((view) => isActiveQuestionState(view.state));

    // References in an answer can point at any file read in the conversation.
    const sources = useMemo<Source[]>(() => views.flatMap((view) =>
        (view.assistantMessage?.parts ?? [])
            .filter((part) => part.type === 'data-source')
            .map((part) => part.data)), [views]);

    // The repositories of the conversation first: a shortened name most likely means one of them.
    const knownRepos = useMemo(() => [...new Set([
        ...getLedgerRepos(views.flatMap((view) => view.sources ?? [])),
        ...repos.map((repo) => repo.repoName),
    ])], [views, repos]);

    const onFollowUp = useCallback(async ({ question, mentions, mode }: ComposerSubmission) => {
        setIsSubmitting(true);
        const result = await addDeepSearchQuestion(conversation.id, { question, mentions, mode });
        setIsSubmitting(false);
        if (isServiceError(result)) {
            toast({ description: t('followUpFailed', { reason: getStartErrorReason(t, result, intlLocale) }), variant: 'destructive' });
            return false;
        }
        refresh();
        scrollToBottom();
        return true;
    }, [conversation.id, refresh, scrollToBottom, toast, t, intlLocale]);

    const onCancel = useCallback(async () => {
        setIsCanceling(true);
        const result = await cancelDeepSearchConversation(conversation.id);
        setIsCanceling(false);
        if (isServiceError(result)) {
            toast({ description: t('cancelFailed', { reason: result.message }), variant: 'destructive' });
            return;
        }
        // The snapshot stream reports the cancellation and triggers a refresh.
    }, [conversation.id, toast, t]);

    return (
        <>
            <div className="relative h-full w-full p-4 overflow-hidden min-h-0">
                <div ref={scrollRef} className="h-full w-full overflow-y-auto overflow-x-hidden">
                    <div ref={contentRef}>
                        <ArtifactLinkProvider shareToken={shareToken}>
                            {views.map((view, index) => {
                                const isLive = isActiveQuestionState(view.state);
                                return (
                                    <Fragment key={view.question.id}>
                                        <ChatThreadListItem
                                            index={index}
                                            userMessage={view.userMessage}
                                            assistantMessage={view.assistantMessage}
                                            isStreaming={isLive}
                                            sources={sources}
                                            knownRepos={knownRepos}
                                            showNoAnswerMessage={false}
                                            outcome={view.state === 'ERROR' ? 'failed' : view.state === 'CANCELED' ? 'canceled' : 'completed'}
                                            afterDetails={
                                                <>
                                                    {view.question.mode === 'deep' && (
                                                        <Badge variant="outline" className="gap-1 mt-4 font-normal text-muted-foreground">
                                                            <TelescopeIcon className="h-3 w-3" />
                                                            {t('deepModeBadge')}
                                                        </Badge>
                                                    )}
                                                    <QuestionStatus
                                                        view={view}
                                                        onCancel={canAskFollowUp ? onCancel : undefined}
                                                        isCanceling={isCanceling}
                                                    />
                                                    {isLive && view.fanout && view.fanout.length > 0 && (
                                                        <FanoutPanel
                                                            batches={view.fanout}
                                                            conversationId={conversation.id}
                                                            canDecide={conversation.isOwner && !shareToken}
                                                        />
                                                    )}
                                                </>
                                            }
                                            afterAnswer={
                                                <>
                                                    <ArtifactsPanel artifacts={view.question.artifacts} />
                                                    <SourcesPanel sources={view.sources} />
                                                </>
                                            }
                                        />
                                        {index !== views.length - 1 && <Separator className="my-12" />}
                                    </Fragment>
                                );
                            })}
                        </ArtifactLinkProvider>
                    </div>
                </div>
                {(!isAtBottom && isResearching) && (
                    <div className="absolute bottom-5 left-0 right-0 h-10 flex flex-row items-center justify-center">
                        <Button
                            variant="outline"
                            size="icon"
                            className="rounded-full animate-bounce-slow h-8 w-8"
                            onClick={() => scrollToBottom('instant')}
                        >
                            <ArrowDownIcon className="w-4 h-4" />
                        </Button>
                    </div>
                )}
            </div>
            <div className="w-full max-w-3xl mx-auto mb-8 px-4">
                {canAskFollowUp ? (
                    <DeepSearchComposer
                        languageModels={languageModels}
                        repos={repos}
                        searchContexts={searchContexts}
                        selectedSearchScopes={conversation.searchScopes}
                        onSubmit={onFollowUp}
                        isSubmitting={isSubmitting || isRefreshing}
                        isResearching={isResearching}
                        onCancel={onCancel}
                        suggestionsPlacement="top-start"
                        canUseDeepMode={canUseDeepMode}
                        initialMode={conversation.questions[conversation.questions.length - 1]?.mode}
                    />
                ) : (
                    <div className="flex items-center justify-center p-4 border rounded-md bg-muted/50">
                        <p className="text-sm text-muted-foreground">{t('readOnlyConversation')}</p>
                    </div>
                )}
            </div>
        </>
    );
};

const QuestionStatus = ({
    view,
    onCancel,
    isCanceling,
}: {
    view: QuestionView;
    onCancel?: () => void;
    isCanceling: boolean;
}) => {
    const t = useTranslations('deepSearch');

    if (isActiveQuestionState(view.state)) {
        return (
            <div className="flex flex-row items-center gap-3 my-4 text-sm text-muted-foreground">
                {view.state === 'AWAITING_APPROVAL'
                    ? <PauseCircleIcon className="h-4 w-4" />
                    : <Loader2 className="h-4 w-4 animate-spin" />}
                <span>
                    {view.state === 'QUEUED'
                        ? t('statusQueued')
                        : view.state === 'WAITING'
                            ? t('statusWaiting')
                            : view.state === 'AWAITING_APPROVAL'
                                ? t('statusAwaitingApproval')
                                : t('statusResearching', { steps: view.stepCount })}
                </span>
                {onCancel && (
                    <Button variant="outline" size="sm" className="h-7 ml-auto" onClick={onCancel} disabled={isCanceling}>
                        {isCanceling ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <BanIcon className="h-3 w-3 mr-1" />}
                        {t('cancelResearch')}
                    </Button>
                )}
            </div>
        );
    }

    if (view.state === 'ERROR') {
        return (
            <Alert variant="destructive" className="my-4">
                <AlertCircleIcon className="h-4 w-4" />
                <AlertTitle>{t('statusError')}</AlertTitle>
                <AlertDescription className="break-words">
                    {view.errorMessage ?? t('unknownError')}
                    {view.assistantMessage && view.assistantMessage.parts.length > 0 && (
                        <span className="block mt-1 text-xs">{t('partialResultsKept')}</span>
                    )}
                </AlertDescription>
            </Alert>
        );
    }

    if (view.state === 'CANCELED') {
        return (
            <div className="flex flex-row items-center gap-2 my-4 text-sm text-muted-foreground">
                <BanIcon className="h-4 w-4" />
                <span>{t('statusCanceled')}</span>
            </div>
        );
    }

    return null;
};
