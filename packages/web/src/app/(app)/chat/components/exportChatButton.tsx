'use client';

import { useToast } from "@/components/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getChatInfo } from "@/features/chat/actions";
import { buildChatMarkdown, downloadTextFile, getQuestionAnswers, toExportFileName } from "@/features/chat/exportMarkdown";
import { useChatExportLabels } from "@/features/chat/useChatExportLabels";
import { isServiceError } from "@/lib/utils";
import { DownloadIcon, Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import { useCallback, useState } from "react";

/** Downloads the whole chat (as saved on the server) as a Markdown file. */
export const ExportChatButton = ({ chatId }: { chatId: string }) => {
    const t = useTranslations('chatExport');
    const labels = useChatExportLabels();
    const { toast } = useToast();
    const [isExporting, setIsExporting] = useState(false);

    const onExport = useCallback(async () => {
        setIsExporting(true);
        try {
            const chat = await getChatInfo({ chatId });
            if (isServiceError(chat)) {
                toast({ description: t('failed', { reason: chat.message }), variant: "destructive" });
                return;
            }
            const title = chat.name?.trim() || t('untitled');
            const markdown = buildChatMarkdown({
                title,
                items: getQuestionAnswers(chat.messages),
                baseUrl: window.location.origin,
                labels,
            });
            downloadTextFile(toExportFileName(title, t('chatFileName')), markdown);
        } catch (error) {
            toast({ description: t('failed', { reason: error instanceof Error ? error.message : String(error) }), variant: "destructive" });
        } finally {
            setIsExporting(false);
        }
    }, [chatId, labels, t, toast]);

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={onExport}
                    disabled={isExporting}
                    aria-label={t('exportChat')}
                >
                    {isExporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <DownloadIcon className="h-4 w-4" />}
                </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
                {t('exportChat')}
            </TooltipContent>
        </Tooltip>
    );
}
