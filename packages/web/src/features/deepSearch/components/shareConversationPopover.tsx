'use client';

import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { CheckIcon, CopyIcon, Link2Icon, Loader2, RefreshCwIcon, Share2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/hooks/use-toast";
import { isServiceError } from "@/lib/utils";
import { disableDeepSearchSharing, enableDeepSearchSharing, resetDeepSearchSharing, ShareResponse } from "../client";
import type { ServiceError } from "@/lib/serviceError";

interface ShareConversationPopoverProps {
    conversationId: string;
    /** The current share link, when link sharing is on. */
    initialShareUrl?: string;
    /** Whether an owner allows link sharing on this instance. */
    sharingEnabled: boolean;
}

type PendingAction = 'toggle' | 'reset' | undefined;

export const ShareConversationPopover = ({ conversationId, initialShareUrl, sharingEnabled }: ShareConversationPopoverProps) => {
    const t = useTranslations('deepSearch');
    const { toast } = useToast();
    const [shareUrl, setShareUrl] = useState(initialShareUrl);
    const [pending, setPending] = useState<PendingAction>(undefined);
    const [isConfirmingReset, setIsConfirmingReset] = useState(false);
    const [isCopied, setIsCopied] = useState(false);

    const run = useCallback(async (action: Exclude<PendingAction, undefined>, call: () => Promise<ShareResponse | ServiceError>) => {
        setPending(action);
        const result = await call();
        setPending(undefined);
        if (isServiceError(result)) {
            toast({ description: t('shareFailed', { reason: result.message }), variant: 'destructive' });
            return;
        }
        setShareUrl(result.shareUrl);
        setIsCopied(false);
    }, [toast, t]);

    const onToggle = useCallback((enabled: boolean) => {
        setIsConfirmingReset(false);
        void run('toggle', () => enabled ? enableDeepSearchSharing(conversationId) : disableDeepSearchSharing(conversationId));
    }, [conversationId, run]);

    const onReset = useCallback(() => {
        if (!isConfirmingReset) {
            setIsConfirmingReset(true);
            return;
        }
        setIsConfirmingReset(false);
        void run('reset', () => resetDeepSearchSharing(conversationId));
    }, [conversationId, isConfirmingReset, run]);

    const onCopy = useCallback(async () => {
        if (!shareUrl) {
            return;
        }
        await navigator.clipboard.writeText(shareUrl);
        setIsCopied(true);
        toast({ description: t('linkCopied') });
    }, [shareUrl, toast, t]);

    const isShared = !!shareUrl;

    return (
        <Popover onOpenChange={(open) => !open && setIsConfirmingReset(false)}>
            <PopoverTrigger asChild>
                <Button variant="outline" size="sm" className="gap-2">
                    {isShared ? <Link2Icon className="h-4 w-4" /> : <Share2Icon className="h-4 w-4" />}
                    {t('share')}
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[420px] flex flex-col gap-4">
                <div className="flex flex-col gap-1">
                    <h3 className="text-sm font-semibold">{t('shareTitle')}</h3>
                    <p className="text-xs text-muted-foreground">{t('shareDescription')}</p>
                </div>

                {!sharingEnabled && !isShared ? (
                    <p className="text-sm text-muted-foreground border rounded-md p-3 bg-muted/50">{t('shareDisabledByAdmin')}</p>
                ) : (
                    <>
                        <div className="flex flex-row items-center justify-between gap-4">
                            <Label htmlFor="deepsearch-share-toggle" className="text-sm font-normal">
                                {t('shareLinkToggle')}
                            </Label>
                            <div className="flex flex-row items-center gap-2">
                                {pending === 'toggle' && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
                                <Switch
                                    id="deepsearch-share-toggle"
                                    checked={isShared}
                                    onCheckedChange={onToggle}
                                    // Turning sharing off is always allowed; turning it on requires the instance setting.
                                    disabled={pending !== undefined || (!isShared && !sharingEnabled)}
                                />
                            </div>
                        </div>

                        {isShared && (
                            <div className="flex flex-col gap-2">
                                <div className="flex flex-row gap-2">
                                    <Input readOnly value={shareUrl} className="h-9 text-xs" onFocus={(event) => event.target.select()} />
                                    <Button variant="outline" size="icon" className="h-9 w-9 flex-shrink-0" onClick={onCopy} aria-label={t('copyLink')}>
                                        {isCopied ? <CheckIcon className="h-4 w-4" /> : <CopyIcon className="h-4 w-4" />}
                                    </Button>
                                </div>
                                {!sharingEnabled && (
                                    <p className="text-xs text-muted-foreground">{t('shareDisabledByAdminActiveLink')}</p>
                                )}
                                {sharingEnabled && (
                                    <div className="flex flex-row items-center justify-between gap-2">
                                        <p className="text-xs text-muted-foreground">
                                            {isConfirmingReset ? t('resetLinkConfirm') : t('resetLinkHint')}
                                        </p>
                                        <Button
                                            variant={isConfirmingReset ? "destructive" : "ghost"}
                                            size="sm"
                                            className="h-7 gap-1 flex-shrink-0"
                                            onClick={onReset}
                                            disabled={pending !== undefined}
                                        >
                                            {pending === 'reset'
                                                ? <Loader2 className="h-3 w-3 animate-spin" />
                                                : <RefreshCwIcon className="h-3 w-3" />}
                                            {isConfirmingReset ? t('resetLinkConfirmButton') : t('resetLink')}
                                        </Button>
                                    </div>
                                )}
                            </div>
                        )}
                    </>
                )}
            </PopoverContent>
        </Popover>
    );
};
