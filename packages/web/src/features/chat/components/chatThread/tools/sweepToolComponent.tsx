'use client';

import { Separator } from "@/components/ui/separator";
import { ClipboardCheckIcon, Loader2Icon } from "lucide-react";
import { useTranslations } from "next-intl";

type SweepToolPart = {
    type: 'tool-sweep_plan_submit' | 'tool-sweep_status' | 'tool-sweep_sample' | 'tool-sweep_query';
    state: string;
    output?: unknown;
};

/** A compact line for sweep tool calls. The sweep itself is shown in the sweep panel. */
export const SweepToolComponent = ({ part }: { part: SweepToolPart }) => {
    const t = useTranslations('sweep');
    const name = part.type.replace('tool-', '') as 'sweep_plan_submit' | 'sweep_status' | 'sweep_sample' | 'sweep_query';
    const isLoading = part.state === 'input-streaming' || part.state === 'input-available';
    const output = part.output as { output?: string } | undefined;
    const firstLine = output?.output?.split('\n')[0];

    return (
        <div className="flex items-center gap-2 select-none cursor-default text-sm text-muted-foreground min-w-0">
            {isLoading ? <Loader2Icon className="w-3.5 h-3.5 animate-spin flex-shrink-0" /> : <ClipboardCheckIcon className="w-3.5 h-3.5 flex-shrink-0" />}
            <span className="flex-shrink-0">{t(`tools.${name}`)}</span>
            {firstLine && <span className="text-xs truncate">{firstLine}</span>}
            <span className="flex-1" />
            <Separator orientation="vertical" className="h-3 flex-shrink-0" />
        </div>
    );
};
