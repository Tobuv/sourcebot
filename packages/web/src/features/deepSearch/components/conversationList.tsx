'use client';

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useDebounce } from "@uidotdev/usehooks";
import { Loader2, SearchIcon, Trash2Icon } from "lucide-react";
import { useTranslations } from "next-intl";
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/hooks/use-toast";
import { DisplayDate } from "@/app/(app)/components/DisplayDate";
import { isServiceError } from "@/lib/utils";
import type { ConversationSummary } from "../schemas";
import { deleteDeepSearchConversation, listDeepSearchConversations } from "../client";
import { QuestionStateBadge } from "./questionStateBadge";

const PAGE_SIZE = 20;
const MIN_QUERY_LENGTH = 3;

interface ConversationListProps {
    initialConversations: ConversationSummary[];
    initialNextCursor?: string;
}

export const ConversationList = ({ initialConversations, initialNextCursor }: ConversationListProps) => {
    const t = useTranslations('deepSearch');
    const { toast } = useToast();
    const [query, setQuery] = useState('');
    const debouncedQuery = useDebounce(query.trim(), 250);
    const [conversations, setConversations] = useState(initialConversations);
    const [nextCursor, setNextCursor] = useState(initialNextCursor);
    const [isLoading, setIsLoading] = useState(false);
    const [pendingDelete, setPendingDelete] = useState<ConversationSummary | undefined>(undefined);

    const activeQuery = debouncedQuery.length >= MIN_QUERY_LENGTH ? debouncedQuery : undefined;

    const load = useCallback(async ({ cursor, append }: { cursor?: string, append: boolean }) => {
        setIsLoading(true);
        const result = await listDeepSearchConversations({ query: activeQuery, limit: PAGE_SIZE, cursor });
        setIsLoading(false);
        if (isServiceError(result)) {
            toast({ description: result.message, variant: 'destructive' });
            return;
        }
        setConversations((previous) => append ? [...previous, ...result.conversations] : result.conversations);
        setNextCursor(result.nextCursor);
    }, [activeQuery, toast]);

    // Re-run the search when the query changes. The unfiltered first page comes from the server.
    const [hasSearched, setHasSearched] = useState(false);
    useEffect(() => {
        if (!activeQuery && !hasSearched) {
            return;
        }
        setHasSearched(true);
        void load({ append: false });
    }, [activeQuery, hasSearched, load]);

    const onConfirmDelete = useCallback(async () => {
        if (!pendingDelete) {
            return;
        }
        const result = await deleteDeepSearchConversation(pendingDelete.id);
        if (isServiceError(result)) {
            toast({ description: t('deleteFailed', { reason: result.message }), variant: 'destructive' });
        } else {
            setConversations((previous) => previous.filter((conversation) => conversation.id !== pendingDelete.id));
        }
        setPendingDelete(undefined);
    }, [pendingDelete, toast, t]);

    return (
        <div className="w-full flex flex-col gap-3">
            <div className="flex flex-row items-center justify-between gap-4">
                <h2 className="text-lg font-semibold">{t('historyTitle')}</h2>
                <div className="relative w-64">
                    <SearchIcon className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                    <Input
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={t('searchPlaceholder')}
                        className="pl-8 h-9"
                    />
                </div>
            </div>

            {conversations.length === 0 ? (
                <p className="text-sm text-muted-foreground py-8 text-center">
                    {isLoading ? t('loading') : activeQuery ? t('noResults') : t('emptyHistory')}
                </p>
            ) : (
                <ul className="flex flex-col divide-y border rounded-md">
                    {conversations.map((conversation) => (
                        <li key={conversation.id} className="group flex flex-row items-center gap-3 px-4 py-3 hover:bg-accent/50">
                            <Link href={`/deepsearch/${conversation.id}`} className="flex-1 min-w-0">
                                <p className="text-sm font-medium truncate">
                                    {conversation.title ?? conversation.latestQuestion ?? t('untitled')}
                                </p>
                                {conversation.latestQuestion && conversation.title && conversation.latestQuestion !== conversation.title && (
                                    <p className="text-xs text-muted-foreground truncate">{conversation.latestQuestion}</p>
                                )}
                            </Link>
                            {conversation.latestState && <QuestionStateBadge state={conversation.latestState} />}
                            <DisplayDate date={new Date(conversation.updatedAt)} className="text-xs text-muted-foreground whitespace-nowrap" />
                            <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                                onClick={() => setPendingDelete(conversation)}
                                aria-label={t('delete')}
                            >
                                <Trash2Icon className="h-4 w-4" />
                            </Button>
                        </li>
                    ))}
                </ul>
            )}

            {nextCursor && (
                <Button
                    variant="outline"
                    size="sm"
                    className="self-center"
                    disabled={isLoading}
                    onClick={() => load({ cursor: nextCursor, append: true })}
                >
                    {isLoading && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    {t('loadMore')}
                </Button>
            )}

            <AlertDialog open={pendingDelete !== undefined} onOpenChange={(open) => !open && setPendingDelete(undefined)}>
                <AlertDialogContent>
                    <AlertDialogHeader>
                        <AlertDialogTitle>{t('deleteTitle')}</AlertDialogTitle>
                        <AlertDialogDescription>{t('deleteDescription')}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
                        <AlertDialogAction onClick={onConfirmDelete}>{t('delete')}</AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
};
