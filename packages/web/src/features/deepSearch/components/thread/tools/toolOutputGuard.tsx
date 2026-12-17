'use client';

import { SBChatMessageToolTypes } from "@/features/deepSearch/message/types";
import { CopyIconButton } from "@/app/(app)/components/copyIconButton";
import { ToolUIPart } from "ai";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";
import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";

/**
 * Deep Search returns a failed tool call as an output whose metadata has
 * `error: true` (so that the agent can correct its input): its metadata has
 * none of the tool's fields. Returns the error, or undefined for other outputs.
 */
const getFailedOutputError = (output: unknown): string | undefined => {
    if (typeof output !== 'object' || output === null) {
        return undefined;
    }
    const { output: text, metadata } = output as { output?: unknown; metadata?: { error?: unknown; errorMessage?: unknown } };
    if (metadata?.error !== true) {
        return undefined;
    }
    if (typeof metadata.errorMessage === 'string') {
        return metadata.errorMessage;
    }
    return typeof text === 'string' ? text : '';
};

export const ToolOutputGuard = <T extends ToolUIPart<{ [K in keyof SBChatMessageToolTypes]: SBChatMessageToolTypes[K] }>>({
    part,
    loadingText,
    children,
}: {
    part: T,
    loadingText: string,
    children: (output: Extract<T, { state: 'output-available' }>['output']) => React.ReactNode,
}) => {
    const t = useTranslations('chatTools');
    const [isExpanded, setIsExpanded] = useState(false);

    const onToggle = useCallback(() => setIsExpanded(v => !v), []);

    const hasInput = part.state !== 'input-streaming';
    const failedOutputError = part.state === 'output-available' ? getFailedOutputError(part.output) : undefined;
    const isFailed = part.state === 'output-error' || failedOutputError !== undefined;

    const requestText = hasInput ? JSON.stringify(part.input, null, 2) : '';
    const responseText = part.state === 'output-available'
        ? (() => {
            const raw = (part.output as { output: string }).output;
            try {
                return JSON.stringify(JSON.parse(raw), null, 2);
            } catch {
                return raw;
            }
        })()
        : part.state === 'output-error'
        ? (part.errorText ?? '')
        : undefined;

    const onCopyRequest = useCallback(() => {
        navigator.clipboard.writeText(requestText);
        return true;
    }, [requestText]);

    const onCopyResponse = useCallback(() => {
        if (!responseText) {
            return false;
        }
        navigator.clipboard.writeText(responseText);
        return true;
    }, [responseText]);

    return (
        <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                    {isFailed ? (
                        <span className="text-sm flex-1 text-destructive">
                            {t('failedWithError', {
                                tool: part.title ?? part.type.replace(/^tool-/, ''),
                                error: failedOutputError ?? part.errorText ?? '',
                            })}
                        </span>
                    ) : part.state !== 'output-available' ? (
                        <span className="text-sm flex-1 text-muted-foreground animate-pulse">
                            {loadingText}
                        </span>
                    ) : (
                        children(part.output as Extract<T, { state: 'output-available' }>['output'])
                    )}
                </div>
                {hasInput && <ExpandButton isExpanded={isExpanded} onToggle={onToggle} />}
            </div>
            {hasInput && isExpanded && (
                <div className="rounded-lg border border-border text-xs overflow-y-auto max-h-72">
                    <ResultSection label={t('request', { type: part.type })} onCopy={onCopyRequest}>
                        <pre className="whitespace-pre-wrap break-all font-mono">
                            {requestText}
                        </pre>
                    </ResultSection>
                    {responseText !== undefined && (
                        <>
                            <div className="border-t border-border" />
                            <ResultSection label={t('response')} onCopy={onCopyResponse}>
                                <pre className={cn("whitespace-pre-wrap break-all font-mono", isFailed && "text-destructive")}>
                                    {responseText}
                                </pre>
                            </ResultSection>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}

const ExpandButton = ({ isExpanded, onToggle }: { isExpanded: boolean; onToggle: () => void }) => {
    const t = useTranslations('chatTools');
    return (
    <button onClick={onToggle} className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors flex-shrink-0">
        <span>{t('details')}</span>
        <ChevronDown className={cn("h-3 w-3 transition-transform -rotate-90", isExpanded && "rotate-0")} />
    </button>
    );
};

const ResultSection = ({ label, onCopy, children }: { label: string; onCopy: () => boolean; children: React.ReactNode }) => (
    <div className="flex flex-col gap-1.5">
        <div className="sticky top-0 flex items-center justify-between bg-muted px-3 py-1.5 border-b border-border">
            <span className="font-medium text-foreground">{label}</span>
            <CopyIconButton onCopy={onCopy} />
        </div>
        <div className="text-muted-foreground p-3">
            {children}
        </div>
    </div>
);
