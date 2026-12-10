'use client';

import { useCallback, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useToast } from "@/components/hooks/use-toast";
import type { ServiceError } from "@/lib/serviceError";
import { isServiceError } from "@/lib/utils";

/**
 * Runs an admin server action: shows an error toast when it fails and
 * refreshes the page data when it succeeds. Resolves to whether it succeeded.
 */
export const useAdminAction = () => {
    const t = useTranslations('deepSearchSettings');
    const { toast } = useToast();
    const router = useRouter();
    const [isRunning, setIsRunning] = useState(false);
    const [isRefreshing, startTransition] = useTransition();

    const run = useCallback(async <T,>(action: () => Promise<T | ServiceError>, successMessage?: string): Promise<boolean> => {
        setIsRunning(true);
        try {
            const result = await action();
            if (isServiceError(result)) {
                toast({ description: t('saveFailed', { reason: result.message }), variant: 'destructive' });
                return false;
            }
            if (successMessage) {
                toast({ description: successMessage });
            }
            startTransition(() => router.refresh());
            return true;
        } catch (error) {
            toast({ description: t('saveFailed', { reason: error instanceof Error ? error.message : String(error) }), variant: 'destructive' });
            return false;
        } finally {
            setIsRunning(false);
        }
    }, [router, t, toast]);

    return { run, isPending: isRunning || isRefreshing };
};
