'use client';

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { ChatExportLabels } from "./exportMarkdown";

export const useChatExportLabels = (): ChatExportLabels => {
    const t = useTranslations('chatExport');
    return useMemo(() => ({
        question: t('question'),
        answer: t('answer'),
        referencedFiles: t('referencedFiles'),
        attachments: t('attachments'),
        images: (count: number) => t('images', { count }),
        noAnswer: t('noAnswer'),
    }), [t]);
}
