'use client';

import Link from "next/link";
import { useTranslations } from "next-intl";
import { MessagesSquareIcon } from "lucide-react";
import { Separator } from "@/components/ui/separator";
import type { ToolResult } from "@/features/tools/types";
import type { ReadConversationMetadata } from "@/features/deepSearch/conversationReader/types";

export const ReadConversationToolComponent = ({ metadata, output }: ToolResult<ReadConversationMetadata>) => {
    const t = useTranslations('chatTools');

    if (!metadata?.path) {
        return <span className="text-sm text-muted-foreground">{output}</span>;
    }

    return (
        <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground min-w-0">
            <MessagesSquareIcon className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="flex-shrink-0">{t('readConversation')}</span>
            <Link
                href={metadata.path}
                className="text-foreground truncate hover:underline"
                title={metadata.title}
            >
                {metadata.title ?? t('readConversationUntitled')}
            </Link>
            <span className="flex-shrink-0 ml-auto text-xs">
                {t('readConversationStats', { questions: metadata.questionCount, repos: metadata.repos.length })}
            </span>
            <Separator orientation="vertical" className="h-3 flex-shrink-0" />
        </div>
    );
};
