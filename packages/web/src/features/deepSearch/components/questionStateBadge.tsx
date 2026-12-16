'use client';

import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";
import type { QuestionSnapshot } from "../types";

type QuestionState = QuestionSnapshot['state'];

const STATE_KEYS = {
    QUEUED: 'stateQueued',
    PROCESSING: 'stateProcessing',
    WAITING: 'stateWaiting',
    AWAITING_APPROVAL: 'stateAwaitingApproval',
    COMPLETED: 'stateCompleted',
    ERROR: 'stateError',
    CANCELED: 'stateCanceled',
} as const satisfies Record<QuestionState, string>;

export const QuestionStateBadge = ({ state, className }: { state: QuestionState, className?: string }) => {
    const t = useTranslations('deepSearch');
    // Waiting for the user is not progress: no spinner.
    const isActive = state === 'QUEUED' || state === 'PROCESSING' || state === 'WAITING';
    return (
        <Badge
            variant={state === 'ERROR' ? 'destructive' : state === 'COMPLETED' ? 'secondary' : 'outline'}
            className={cn("gap-1 font-normal whitespace-nowrap", className)}
        >
            {isActive && <Loader2 className="h-3 w-3 animate-spin" />}
            {t(STATE_KEYS[state])}
        </Badge>
    );
};
